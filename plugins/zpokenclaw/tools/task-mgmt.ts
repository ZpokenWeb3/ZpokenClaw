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

export function registerTaskMgmtTools(api: OpenClawPluginApi, maxIterations: number) {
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
