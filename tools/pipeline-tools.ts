/**
 * Pipeline tools — pipeline_define, pipeline_status, pipeline_abort.
 *
 * These tools allow the agent to declare execution pipelines, monitor their
 * progress, and abort if needed. The actual execution is driven by the
 * pipeline executor in before_prompt_build and subagent_ended hooks.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, writeState, isOwnerSession } from "../state.js";
import {
  createPipelineState,
  readPipelineState,
  writePipelineState,
} from "../pipeline/pipeline-state.js";
import {
  resolveStartOrder,
  DependencyCycleError,
} from "../pipeline/pipeline-executor.js";
import type { PipelineStep, OutputField } from "../pipeline/pipeline-types.js";

const MAX_STEPS = 12;
const DEFAULT_TIMEOUT = 300;
const DEFAULT_RETRIES = 1;
const DEFAULT_MAX_DURATION = 1800;
const VALID_OUTPUT_TYPES = new Set(["string", "number", "boolean", "array", "object"]);

export function registerPipelineTools(api: OpenClawPluginApi) {
  // ═══════════════════════════════════════════════════════════════
  // pipeline_define — declare an execution pipeline
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_define",
    label: "Define Pipeline",
    description: `Define an execution pipeline with steps, dependencies, and output schemas. Steps run as sub-agents (parallel when deps allow) or in the parent context (self). The system handles spawning, data collection, retry, and advancement. Call task_eval(phase=1) first to establish criteria.`,
    parameters: Type.Object({
      steps: Type.Array(Type.Object({
        id: Type.String({ description: "Unique step ID within this pipeline" }),
        task: Type.String({ description: "Full task prompt for the step" }),
        dependsOn: Type.Array(Type.String(), { description: "Step IDs that must complete first" }),
        mode: Type.Union([Type.Literal("subagent"), Type.Literal("self")], {
          description: "subagent = spawn child, self = execute in parent context",
        }),
        output: Type.Array(Type.Object({
          name: Type.String(),
          type: Type.Union([
            Type.Literal("string"), Type.Literal("number"), Type.Literal("boolean"),
            Type.Literal("array"), Type.Literal("object"),
          ]),
          required: Type.Boolean(),
        }), { description: "Expected output fields with types" }),
        timeout: Type.Optional(Type.Number({ description: "Step timeout in seconds (default: 300)" })),
        retries: Type.Optional(Type.Number({ description: "Max retries on failure (default: 1)" })),
      })),
      maxDurationSeconds: Type.Optional(Type.Number({
        description: "Pipeline-level timeout in seconds (default: 1800 = 30 min)",
      })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";

      // Check ownership
      if (!isOwnerSession(workspaceDir, sessionKey)) {
        return {
          content: [{ type: "text" as const, text: "Pipeline can only be defined by the task owner session." }],
          details: { ok: false, error: "not_owner" },
        };
      }

      // Check active task state exists
      const state = readState(workspaceDir, sessionKey);
      if (!state?.active) {
        return {
          content: [{ type: "text" as const, text: "No active task. Call task_eval(phase=1) first to establish criteria." }],
          details: { ok: false, error: "no_active_task" },
        };
      }

      // Check no existing pipeline
      if (state.pipelineId) {
        return {
          content: [{ type: "text" as const, text: `Pipeline "${state.pipelineId}" already active. Abort it first with pipeline_abort.` }],
          details: { ok: false, error: "pipeline_exists" },
        };
      }

      // Validate steps
      const steps = params.steps;
      if (steps.length === 0) {
        return {
          content: [{ type: "text" as const, text: "Pipeline must have at least 1 step." }],
          details: { ok: false, error: "empty_pipeline" },
        };
      }
      if (steps.length > MAX_STEPS) {
        return {
          content: [{ type: "text" as const, text: `Pipeline cannot exceed ${MAX_STEPS} steps.` }],
          details: { ok: false, error: "too_many_steps" },
        };
      }

      // Check for duplicate IDs
      const ids = new Set<string>();
      for (const s of steps) {
        if (ids.has(s.id)) {
          return {
            content: [{ type: "text" as const, text: `Duplicate step ID: "${s.id}"` }],
            details: { ok: false, error: "duplicate_id" },
          };
        }
        ids.add(s.id);
      }

      // Check self-dependencies
      for (const s of steps) {
        if (s.dependsOn.includes(s.id)) {
          return {
            content: [{ type: "text" as const, text: `Step "${s.id}" cannot depend on itself.` }],
            details: { ok: false, error: "self_dependency" },
          };
        }
      }

      // Normalize step fields
      const normalizedSteps: PipelineStep[] = steps.map(s => ({
        id: s.id,
        task: s.task,
        dependsOn: s.dependsOn,
        mode: s.mode,
        output: s.output as OutputField[],
        timeout: s.timeout ?? DEFAULT_TIMEOUT,
        retries: s.retries ?? DEFAULT_RETRIES,
      }));

      // Cycle detection + execution order
      let executionOrder: string[];
      try {
        executionOrder = resolveStartOrder(normalizedSteps);
      } catch (e) {
        if (e instanceof DependencyCycleError) {
          return {
            content: [{ type: "text" as const, text: `Dependency cycle detected: ${e.cycle.join(" -> ")}` }],
            details: { ok: false, error: "cycle", cycle: e.cycle },
          };
        }
        return {
          content: [{ type: "text" as const, text: `Dependency error: ${(e as Error).message}` }],
          details: { ok: false, error: "dependency_error" },
        };
      }

      // Create pipeline
      const pipeline = createPipelineState(
        { steps: normalizedSteps, maxDurationSeconds: params.maxDurationSeconds ?? DEFAULT_MAX_DURATION },
        state.ownerSessionKey,
      );
      writePipelineState(workspaceDir, pipeline);

      // Link to task state
      state.pipelineId = pipeline.id;
      writeState(workspaceDir, state, sessionKey);

      const rootSteps = normalizedSteps.filter(s => s.dependsOn.length === 0);
      return {
        content: [{ type: "text" as const, text:
          `Pipeline "${pipeline.id}" created with ${normalizedSteps.length} steps.\n` +
          `Execution order: ${executionOrder.join(" -> ")}\n` +
          `Root steps (no dependencies): ${rootSteps.map(s => s.id).join(", ")}\n` +
          `Max duration: ${pipeline.definition.maxDurationSeconds}s\n\n` +
          `The pipeline executor will inject spawn instructions on your next turn.`
        }],
        details: { ok: true, pipelineId: pipeline.id, executionOrder },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // pipeline_status — show current pipeline state
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_status",
    label: "Pipeline Status",
    description: "Show the current pipeline execution status with step-by-step details.",
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";
      const state = readState(workspaceDir, sessionKey);

      if (!state?.pipelineId) {
        return {
          content: [{ type: "text" as const, text: "No active pipeline." }],
          details: { ok: true, active: false },
        };
      }

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (!pipeline) {
        return {
          content: [{ type: "text" as const, text: `Pipeline "${state.pipelineId}" state file not found.` }],
          details: { ok: false, error: "state_missing" },
        };
      }

      const elapsed = Math.round((Date.now() - new Date(pipeline.startedAt).getTime()) / 1000);
      const lines: string[] = [
        `Pipeline: ${pipeline.id} (${pipeline.status})`,
        `Elapsed: ${elapsed}s / ${pipeline.definition.maxDurationSeconds}s`,
        "",
        "Steps:",
      ];

      for (const step of pipeline.definition.steps) {
        const exec = pipeline.steps[step.id];
        const icon = { pending: "  ", spawning: "->", running: ">>", collecting: "..", complete: "OK", failed: "XX", skipped: "--" }[exec.status] ?? "??";
        let detail = `mode=${step.mode}`;
        if (exec.retryCount > 0) detail += `, retries=${exec.retryCount}/${step.retries}`;
        if (exec.lastError) detail += `, error="${exec.lastError.slice(0, 60)}"`;
        if (exec.childSessionKey) detail += `, child=${exec.childSessionKey.slice(-8)}`;
        lines.push(`  [${icon}] ${step.id}: ${exec.status} (${detail})`);
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { ok: true, pipelineId: pipeline.id, status: pipeline.status },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // pipeline_abort — cancel running pipeline
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_abort",
    label: "Abort Pipeline",
    description: "Abort the current pipeline. Running sub-agents will finish on their own but results won't be collected.",
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "Reason for aborting" })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";
      const state = readState(workspaceDir, sessionKey);

      if (!state?.pipelineId) {
        return {
          content: [{ type: "text" as const, text: "No active pipeline to abort." }],
          details: { ok: false, error: "no_pipeline" },
        };
      }

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (pipeline) {
        pipeline.status = "aborted";
        pipeline.completedAt = new Date().toISOString();
        for (const [, exec] of Object.entries(pipeline.steps)) {
          if (exec.status === "pending" || exec.status === "spawning" || exec.status === "running" || exec.status === "collecting") {
            exec.status = "skipped";
            exec.lastError = params.reason ?? "Pipeline aborted";
          }
        }
        writePipelineState(workspaceDir, pipeline);
      }

      const pipelineId = state.pipelineId;
      state.pipelineId = undefined;
      writeState(workspaceDir, state, sessionKey);

      return {
        content: [{ type: "text" as const, text: `Pipeline "${pipelineId}" aborted.${params.reason ? ` Reason: ${params.reason}` : ""}` }],
        details: { ok: true, pipelineId },
      };
    },
  });
}
