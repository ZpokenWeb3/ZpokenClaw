/**
 * Multi-task management tools — task_create, task_list, task_switch.
 *
 * Only active when task-registry.json exists or when first called
 * (creating the registry on demand).
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  createTask,
  listTasks,
  switchTask,
  registryExists,
  readRegistry,
} from "../task-registry.js";
import type { Criterion } from "../state.js";
import { listAgentTypes } from "../agent-types.js";
import { searchTools, getToolEntry, listCategories, getAllTools } from "../tool-registry.js";

export function registerTaskMgmtTools(api: OpenClawPluginApi, maxIterations: number) {

  // ═══════════════════════════════════════════════════════════════
  // agent_types — list available agent types for sub-agent spawning
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "agent_types",
    label: "List Agent Types",
    description: `List available agent types for typed sub-agent spawning.

When spawning a sub-agent with sessions_spawn, prefix the task with [type:ID] to assign a role.
Example: sessions_spawn(task="[type:coder] Write unit tests for auth module")

Typed agents get role-specific tool restrictions, behavior rules, and eval criteria.`,
    parameters: Type.Object({}),

    async execute() {
      const types = listAgentTypes();
      const lines = types.map(t =>
        `**${t.id}** — ${t.name}\n  Tools: ${t.tools.join(", ")}\n  Focus: ${t.evalHints}`
      );
      return {
        content: [{ type: "text" as const, text: lines.join("\n\n") }],
        details: { ok: true, count: types.length },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // tool_search — discover platform tools by keyword or category
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "tool_search",
    label: "Search Tools",
    description: `Search for available tools by keyword or category.

Categories: quality, orchestration, pipeline, infrastructure, execution, files, docker, git, search, meta.

Use this to discover tools before using them. Returns full documentation including parameters.`,
    parameters: Type.Object({
      query: Type.String({ description: 'Search keyword or category name (e.g. "docker", "files", "git", "execution")' }),
    }),

    async execute(_id, params) {
      const results = searchTools(params.query);

      if (results.length === 0) {
        const cats = listCategories();
        const catList = Object.entries(cats).map(([k, v]) => `  ${k} — ${v}`).join("\n");
        return {
          content: [{ type: "text" as const, text: `No tools found for "${params.query}".\n\nAvailable categories:\n${catList}` }],
          details: { ok: true, count: 0 },
        };
      }

      const lines = results.map(t =>
        `**${t.name}** (${t.plugin})\n  ${t.fullDescription}\n  Parameters: ${t.parameters}`
      );
      return {
        content: [{ type: "text" as const, text: lines.join("\n\n") }],
        details: { ok: true, count: results.length },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // task_create — create a new concurrent task
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "task_create",
    label: "Create Task",
    description: `Create a new task in the multi-task registry. Use when you need to work on a separate task without losing the current one. Each task has its own eval-loop state, criteria, and phase tracking.`,
    parameters: Type.Object({
      task_id: Type.String({ description: "Unique task identifier (e.g. 'research-react')" }),
      original_request: Type.String({ description: "The task description" }),
      criteria: Type.Array(Type.Object({
        id: Type.String(),
        text: Type.String(),
        pattern: Type.Optional(Type.String()),
        keywords: Type.Optional(Type.Array(Type.String())),
        required: Type.Optional(Type.Boolean()),
        semantic: Type.Optional(Type.Boolean()),
      }), { description: "Success criteria for this task" }),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";

      const criteria: Criterion[] = params.criteria.map(c => ({
        id: c.id,
        text: c.text,
        pattern: c.pattern,
        keywords: c.keywords,
        required: c.required ?? true,
        semantic: c.semantic ?? false,
        status: "pending" as const,
      }));

      const result = createTask(
        workspaceDir,
        params.task_id,
        params.original_request,
        criteria,
        maxIterations,
        sessionKey,
      );

      if (result.ok) {
        return {
          content: [{ type: "text" as const, text: `✅ Task "${params.task_id}" created and set as active for this session.` }],
          details: { ok: true, taskId: params.task_id },
        };
      }

      return {
        content: [{ type: "text" as const, text: `❌ Failed to create task: ${result.error}` }],
        details: { ok: false, error: result.error },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // task_list — show all tasks in the registry
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "task_list",
    label: "List Tasks",
    description: "Show all tasks in the multi-task registry with their status.",
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";

      const tasks = listTasks(workspaceDir);

      if (tasks.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No tasks in registry. Use task_create or task_eval(phase=1) to create one." }],
          details: { ok: true, count: 0 },
        };
      }

      // Find active task for this session
      const registry = readRegistry(workspaceDir);
      const activeTaskId = registry?.activeTaskBySession[sessionKey];

      const lines = tasks.map(t => {
        const active = t.taskId === activeTaskId ? " ← ACTIVE" : "";
        const status = t.state.active ? `phase ${t.state.phase}` : (t.completedAt ? "completed" : "inactive");
        const unmet = t.state.criteria.filter(c => c.status !== "pass").length;
        return `${t.state.active ? "🔄" : "✅"} [${t.taskId}] ${t.state.originalRequest.slice(0, 60)} — ${status}, ${unmet} criteria unmet${active}`;
      });

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { ok: true, count: tasks.length, activeTaskId },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // task_switch — switch active task for this session
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "task_switch",
    label: "Switch Task",
    description: "Switch the active task for this session. Your eval-loop context, criteria, and phase will change to the selected task.",
    parameters: Type.Object({
      task_id: Type.String({ description: "Task ID to switch to" }),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";

      const result = switchTask(workspaceDir, sessionKey, params.task_id);

      if (result.ok) {
        return {
          content: [{ type: "text" as const, text: `✅ Switched to task "${params.task_id}". Eval-loop context updated.` }],
          details: { ok: true, taskId: params.task_id },
        };
      }

      return {
        content: [{ type: "text" as const, text: `❌ Cannot switch: ${result.error}` }],
        details: { ok: false, error: result.error },
      };
    },
  });
}
