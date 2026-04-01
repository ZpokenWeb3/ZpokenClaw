/**
 * Plugin commands — /loop, /stop, /retry, /skip
 *
 * Registered via api.registerCommand(). Invokable from Telegram.
 * These bypass the LLM entirely and execute instantly.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, writeState, clearState } from "../state.js";
import { readPipelineState } from "../pipeline/pipeline-state.js";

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
}
