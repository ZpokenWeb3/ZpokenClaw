/**
 * Plugin commands — /loop, /stop, /retry, /skip, /pipeline,
 *                   /tasks, /status, /memory, /queue
 *
 * Registered via api.registerCommand(). Invokable from Telegram.
 * These bypass the LLM entirely and execute instantly.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readState, writeState, clearState } from "../state.js";
import { readPipelineState } from "../pipeline/pipeline-state.js";
import { listTasks } from "../task-registry.js";
import { formatDaemonStatus } from "../services/daemon-bridge.js";
import { readServiceAlerts } from "../services/health-monitor.js";
import { formatQueue, drainAll } from "../services/message-queue.js";

/** Resolve workspace from command context config, with fallbacks. */
function resolveWorkspace(ctx: any, api: OpenClawPluginApi): string {
  // Try to get workspace from agent config (same as gateway does)
  const cfg = ctx?.config;
  if (cfg?.agents?.defaults?.workspace) {
    const ws = cfg.agents.defaults.workspace.trim();
    if (ws) return ws.startsWith("~") ? ws.replace("~", process.env.HOME ?? "/home/ubuntu") : ws;
  }
  return api.resolvePath?.(".") ?? process.cwd();
}

export function registerLoopCommands(api: OpenClawPluginApi) {

  // =========================================================================
  // /loop — show current eval loop status
  // =========================================================================
  api.registerCommand({
    name: "loop",
    description: "Show current eval loop status, phase, and criteria",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const state = readState(workspaceDir);

      if (!state?.active) {
        return { text: "No active eval loop." };
      }

      const phaseNames: Record<number, string> = {
        0: "CONTEXT SYNC", 1: "PLAN", 2: "RESEARCH",
        3: "EXECUTE", 4: "VALIDATE", 5: "ITERATE", 6: "COMMIT",
      };
      const phaseName = phaseNames[state.phase] ?? `Phase ${state.phase}`;
      const phaseKey = `phase${state.phase}`;
      const iteration = state.iterations[phaseKey] ?? 0;

      const criteriaLines = state.criteria.map(c => {
        const icon = c.status === "pass" ? "✅" : c.status === "fail" ? "❌" : "☐";
        return `${icon} ${c.text}`;
      }).join("\n");

      const unmet = state.criteria.filter(c => c.status !== "pass").length;
      const total = state.criteria.length;

      const subagentCount = Object.keys(state.subagentResults).length;
      const subagentFailed = Object.values(state.subagentResults)
        .filter(r => r.outcome !== "ok").length;

      let status = [
        `🔄 **Eval Loop Active**`,
        ``,
        `**Task:** ${state.originalRequest}`,
        `**Phase:** ${state.phase} (${phaseName})`,
        `**Iteration:** ${iteration}/${state.maxIterations}`,
        `**Criteria:** ${total - unmet}/${total} met`,
        ``,
        criteriaLines,
      ];

      if (state.lastEvalFailed) {
        status.push(``, `**Last eval:** ❌ FAILED`);
        if (state.lastEvalFailureReasons?.length) {
          status.push(state.lastEvalFailureReasons.map(r => `  → ${r}`).join("\n"));
        }
      }

      if (state.lastBlocked) {
        status.push(``, `**Last blocked:** ${state.lastBlocked.gate} at ${state.lastBlocked.timestamp}`);
      }

      if (subagentCount > 0) {
        status.push(``, `**Sub-agents:** ${subagentCount} spawned, ${subagentFailed} failed`);
      }

      if (state.lastJudgeVerdict) {
        const jv = state.lastJudgeVerdict;
        const jIcon = jv.pass ? "✅" : "❌";
        const met = jv.results.filter(r => r.met).length;
        status.push(``, `**Judge:** ${jIcon} ${met}/${jv.results.length} semantic criteria met`);
        for (const r of jv.results) {
          status.push(`  ${r.met ? "✅" : "❌"} [${r.id}] ${r.reason} (${r.confidence.toFixed(2)})`);
        }
        if (jv.error) {
          status.push(`  ⚠️ ${jv.error}`);
        }
      }

      status.push(``, `_Commands: /stop /retry /skip_`);

      return { text: status.join("\n") };
    },
  });

  // =========================================================================
  // /stop — abort the active loop
  // =========================================================================
  api.registerCommand({
    name: "stop",
    description: "Abort the active eval loop and clear task state",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const state = readState(workspaceDir);

      if (!state?.active) {
        return { text: "No active eval loop to stop." };
      }

      const task = state.originalRequest;
      clearState(workspaceDir);

      return {
        text: `🛑 Eval loop stopped.\n**Task was:** ${task}\n\nTask state cleared. The agent will respond normally on next message.`,
      };
    },
  });

  // =========================================================================
  // /retry — reset iteration count, allow more attempts
  // =========================================================================
  api.registerCommand({
    name: "retry",
    description: "Reset iteration count for the current phase, allowing more retry attempts",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const state = readState(workspaceDir);

      if (!state?.active) {
        return { text: "No active eval loop to retry." };
      }

      const phaseKey = `phase${state.phase}`;
      const oldCount = state.iterations[phaseKey] ?? 0;
      state.iterations[phaseKey] = 0;
      state.lastEvalFailed = false;
      state.lastEvalFailureReasons = [];
      state.lastBlocked = undefined;
      writeState(workspaceDir, state);

      return {
        text: `♻️ Retry granted.\n**Phase ${state.phase}** iteration reset (was ${oldCount}/${state.maxIterations}).\nWill retry on next agent turn.`,
      };
    },
  });

  // =========================================================================
  // /skip — override the gate for the next delivery
  // =========================================================================
  api.registerCommand({
    name: "skip",
    description: "Override eval gate — allow the next message through without criteria check",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const state = readState(workspaceDir);

      if (!state?.active) {
        return { text: "No active eval loop. Gate override not needed." };
      }

      state.skipGate = true;
      state.lastBlocked = undefined;
      writeState(workspaceDir, state);

      return {
        text: `⏭ Gate override active.\nThe next outbound message will bypass criteria checks.\nOverride is single-use — it resets after one delivery.`,
      };
    },
  });

  // =========================================================================
  // /pipeline — show pipeline execution status
  // =========================================================================
  api.registerCommand({
    name: "pipeline",
    description: "Show current pipeline execution status with step-by-step details",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const state = readState(workspaceDir);

      if (!state?.pipelineId) {
        return { text: "No active pipeline." };
      }

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (!pipeline) {
        return { text: `Pipeline "${state.pipelineId}" state not found.` };
      }

      const elapsed = Math.round((Date.now() - new Date(pipeline.startedAt).getTime()) / 1000);
      const lines: string[] = [
        `**Pipeline:** ${pipeline.id} (${pipeline.status})`,
        `**Elapsed:** ${elapsed}s / ${pipeline.definition.maxDurationSeconds}s`,
        "",
      ];

      for (const step of pipeline.definition.steps) {
        const exec = pipeline.steps[step.id];
        const icon = { pending: "⬜", spawning: "🔄", running: "▶️", collecting: "📥", complete: "✅", failed: "❌", skipped: "⏭", checkpoint_waiting: "🔀" }[exec.status] ?? "❓";
        let info = `${step.mode}`;
        if (exec.retryCount > 0) info += `, retry ${exec.retryCount}/${step.retries}`;
        if (exec.lastError) info += ` — ${exec.lastError.slice(0, 50)}`;
        lines.push(`${icon} **${step.id}** (${exec.status}) — ${info}`);
      }

      return { text: lines.join("\n") };
    },
  });

  // =========================================================================
  // /tasks — list active and recent tasks
  // =========================================================================
  api.registerCommand({
    name: "tasks",
    description: "List active and recent tasks from the task registry",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const tasks = listTasks(workspaceDir);

      if (tasks.length === 0) {
        return { text: "No tasks in registry." };
      }

      const state = readState(workspaceDir);
      const activeId = state?.active ? (state as any).taskId : null;

      const lines: string[] = [`**Tasks** (${tasks.length} total)\n`];

      // Sort: active first, then by creation date (newest first)
      const sorted = [...tasks].sort((a, b) => {
        if (a.taskId === activeId) return -1;
        if (b.taskId === activeId) return 1;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });

      for (const task of sorted.slice(0, 10)) {
        const isActive = task.taskId === activeId;
        const icon = isActive ? "▶️" : task.completedAt ? "✅" : "⬜";
        const req = task.state?.originalRequest ?? "(no description)";
        const short = req.length > 60 ? req.slice(0, 57) + "..." : req;
        const age = Math.round((Date.now() - new Date(task.createdAt).getTime()) / 60000);
        const ageStr = age < 60 ? `${age}m ago` : `${Math.round(age / 60)}h ago`;
        lines.push(`${icon} \`${task.taskId}\` — ${short} (${ageStr})`);
      }

      if (tasks.length > 10) {
        lines.push(`\n_...and ${tasks.length - 10} more_`);
      }

      return { text: lines.join("\n") };
    },
  });

  // =========================================================================
  // /status — combined system health (daemon + services + tasks)
  // =========================================================================
  api.registerCommand({
    name: "status",
    description: "Show combined system health: daemon, services, and active tasks",
    acceptsArgs: false,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const lines: string[] = ["**System Status**\n"];

      // Daemon status
      try {
        lines.push(formatDaemonStatus());
      } catch {
        lines.push("OC12 Daemon: unavailable");
      }

      // Service health
      lines.push("");
      try {
        const stateDir = workspaceDir;
        const alerts = readServiceAlerts(stateDir);
        lines.push(alerts ? `Services: ⚠️\n${alerts}` : "Services: ✅ all OK");
      } catch {
        lines.push("Services: unknown (monitor not initialized)");
      }

      // Active task
      lines.push("");
      const state = readState(workspaceDir);
      if (state?.active) {
        const req = state.originalRequest ?? "(unknown)";
        const short = req.length > 60 ? req.slice(0, 57) + "..." : req;
        const unmet = state.criteria?.filter((c: any) => c.status !== "pass").length ?? 0;
        const total = state.criteria?.length ?? 0;
        lines.push(`Active task: ${short}`);
        lines.push(`Phase: ${state.phase} | Criteria: ${total - unmet}/${total} met`);
      } else {
        lines.push("Active task: none");
      }

      // Taskman tasks
      try {
        const tasks = listTasks(workspaceDir);
        const active = tasks.filter(t => !t.completedAt).length;
        if (active > 0) {
          lines.push(`Taskman: ${active} running`);
        }
      } catch {}

      return { text: lines.join("\n") };
    },
  });

  // =========================================================================
  // /memory — list and search workspace memory files
  // =========================================================================
  api.registerCommand({
    name: "memory",
    description: "List workspace memory files, or search with /memory <query>",
    acceptsArgs: true,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const memoryDir = join(workspaceDir, "memory");
      const args = ((ctx as any).args ?? "").trim();

      if (!existsSync(memoryDir)) {
        return { text: "No memory directory found." };
      }

      const files = readdirSync(memoryDir)
        .filter((f: string) => f.endsWith(".md"))
        .sort()
        .reverse();

      if (files.length === 0) {
        return { text: "No memory files found." };
      }

      // If args provided, search within files
      if (args) {
        const query = args.toLowerCase();
        const matches: string[] = [];
        for (const file of files.slice(0, 20)) {
          try {
            const content = readFileSync(join(memoryDir, file), "utf-8");
            if (content.toLowerCase().includes(query)) {
              const lineMatch = content.split("\n").find(
                (l: string) => l.toLowerCase().includes(query)
              );
              matches.push(`📄 **${file}**: ${lineMatch?.trim().slice(0, 80) ?? "(match in body)"}`);
            }
          } catch {}
        }
        if (matches.length === 0) {
          return { text: `No matches for "${args}" in memory files.` };
        }
        return { text: `**Memory search:** "${args}"\n\n${matches.join("\n")}` };
      }

      // No args — list files
      const lines = [`**Memory files** (${files.length})\n`];
      for (const file of files.slice(0, 15)) {
        try {
          const content = readFileSync(join(memoryDir, file), "utf-8");
          const firstLine = content.split("\n").find((l: string) => l.trim() && !l.startsWith("---")) ?? "";
          lines.push(`📄 ${file} — ${firstLine.trim().slice(0, 60)}`);
        } catch {
          lines.push(`📄 ${file}`);
        }
      }
      if (files.length > 15) {
        lines.push(`\n_...and ${files.length - 15} more_`);
      }
      return { text: lines.join("\n") };
    },
  });

  // =========================================================================
  // /queue — show and manage the message queue
  // =========================================================================
  api.registerCommand({
    name: "queue",
    description: "Show queued messages waiting for processing, or /queue clear to drain",
    acceptsArgs: true,
    requireAuth: true,
    handler(ctx) {
      const workspaceDir = resolveWorkspace(ctx, api);
      const args = ((ctx as any).args ?? "").trim();

      if (args === "clear") {
        const items = drainAll(workspaceDir);
        if (items.length === 0) {
          return { text: "Queue was already empty." };
        }
        return { text: `Cleared ${items.length} queued message(s).` };
      }

      return { text: formatQueue(workspaceDir) };
    },
  });
}
