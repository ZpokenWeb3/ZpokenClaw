/**
 * Pipeline tools — pipeline_define, pipeline_extend, pipeline_status,
 *                  pipeline_abort, pipeline_checkpoint_resolve.
 *
 * Phase E: define, status, abort.
 * Phase F: extend, checkpoint_resolve, configurable limits, conditional steps.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, writeState, isOwnerSession } from "../state.js";
import {
  createPipelineState,
  readPipelineState,
  writePipelineState,
  outputFilePath,
  cleanupPipelineFiles,
} from "../pipeline/pipeline-state.js";
import {
  resolveStartOrder,
  DependencyCycleError,
} from "../pipeline/pipeline-executor.js";
import type { PipelineStep, OutputField, StepCondition } from "../pipeline/pipeline-types.js";
import { listTemplates, getTemplate, instantiateTemplate } from "../pipeline/pipeline-templates.js";

import { writeFileSync, renameSync } from "node:fs";

// ── Limits ────────────────────────────────────────────────────────────

const MAX_STEPS_CEILING = 30;
const DEFAULT_MAX_STEPS = 12;
const DEFAULT_TIMEOUT = 300;
const DEFAULT_RETRIES = 1;
const DEFAULT_MAX_DURATION = 3600;     // 1 hour (was 1800 in Phase E)
const MAX_DURATION_CEILING = 7200;     // 2 hours
const DEFAULT_MAX_CONCURRENT = 4;
const MAX_CONCURRENT_CEILING = 8;      // gateway limit

// ── Shared schemas ────────────────────────────────────────────────────

const OutputFieldSchema = Type.Object({
  name: Type.String(),
  type: Type.Union([
    Type.Literal("string"), Type.Literal("number"), Type.Literal("boolean"),
    Type.Literal("array"), Type.Literal("object"),
  ]),
  required: Type.Boolean(),
});

const ConditionSchema = Type.Optional(Type.Object({
  stepId: Type.String({ description: "Step whose output to check" }),
  field: Type.String({ description: "Output field name" }),
  operator: Type.Union([
    Type.Literal("exists"), Type.Literal("eq"), Type.Literal("neq"),
    Type.Literal("gt"), Type.Literal("lt"), Type.Literal("gte"), Type.Literal("lte"),
    Type.Literal("length_gt"), Type.Literal("length_lt"), Type.Literal("contains"),
  ], { description: "Comparison operator" }),
  value: Type.Union([Type.String(), Type.Number(), Type.Boolean()], { description: "Comparison value" }),
}));

const StepSchema = Type.Object({
  id: Type.String({ description: "Unique step ID within this pipeline" }),
  task: Type.String({ description: "Full task prompt (empty for checkpoints)" }),
  dependsOn: Type.Array(Type.String(), { description: "Step IDs that must complete first" }),
  mode: Type.Union([Type.Literal("subagent"), Type.Literal("self"), Type.Literal("checkpoint")], {
    description: "subagent = spawn child, self = parent context, checkpoint = LLM decision point",
  }),
  output: Type.Array(OutputFieldSchema, { description: "Expected output fields" }),
  timeout: Type.Optional(Type.Number({ description: "Step timeout in seconds (default: 300)" })),
  retries: Type.Optional(Type.Number({ description: "Max retries on failure (default: 1)" })),
  condition: ConditionSchema,
  routes: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()), {
    description: "Checkpoint routes: route name → step IDs to activate",
  })),
});

// ── Helpers ────────────────────────────────────────────────────────────

function normalizeStep(s: any): PipelineStep {
  return {
    id: s.id,
    task: s.task ?? "",
    dependsOn: s.dependsOn,
    mode: s.mode,
    output: (s.output ?? []) as OutputField[],
    timeout: s.timeout ?? DEFAULT_TIMEOUT,
    retries: s.retries ?? DEFAULT_RETRIES,
    condition: s.condition as StepCondition | undefined,
    routes: s.routes as Record<string, string[]> | undefined,
  };
}

function validateSteps(steps: any[], existingIds?: Set<string>): string | null {
  const ids = new Set<string>(existingIds ?? []);
  for (const s of steps) {
    if (ids.has(s.id)) return `Duplicate step ID: "${s.id}"`;
    ids.add(s.id);
  }
  for (const s of steps) {
    if (s.dependsOn?.includes(s.id)) return `Step "${s.id}" cannot depend on itself.`;
  }
  return null;
}

function textResult(text: string, ok: boolean, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ok, ...details },
  };
}

// ── Registration ──────────────────────────────────────────────────────

export function registerPipelineTools(api: OpenClawPluginApi) {

  // ═══════════════════════════════════════════════════════════════
  // pipeline_define — declare an execution pipeline
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_define",
    label: "Define Pipeline",
    description: `Define an execution pipeline with steps, dependencies, and output schemas. Steps run as sub-agents (parallel when deps allow), in parent context (self), or as checkpoints (LLM decision points with routes). Supports conditional steps. Call task_eval(phase=1) first.`,
    parameters: Type.Object({
      steps: Type.Array(StepSchema),
      maxDurationSeconds: Type.Optional(Type.Number({
        description: `Pipeline-level timeout (default: ${DEFAULT_MAX_DURATION}, max: ${MAX_DURATION_CEILING})`,
      })),
      maxSteps: Type.Optional(Type.Number({
        description: `Max steps including future extends (default: ${DEFAULT_MAX_STEPS}, max: ${MAX_STEPS_CEILING})`,
      })),
      maxConcurrent: Type.Optional(Type.Number({
        description: `Max parallel sub-agents (default: ${DEFAULT_MAX_CONCURRENT}, max: ${MAX_CONCURRENT_CEILING})`,
      })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";

      if (!isOwnerSession(workspaceDir, sessionKey)) {
        return textResult("Pipeline can only be defined by the task owner session.", false, { error: "not_owner" });
      }

      const state = readState(workspaceDir, sessionKey);
      if (!state?.active) {
        return textResult("No active task. Call task_eval(phase=1) first to establish criteria.", false, { error: "no_active_task" });
      }
      if (state.pipelineId) {
        return textResult(`Pipeline "${state.pipelineId}" already active. Abort it first with pipeline_abort.`, false, { error: "pipeline_exists" });
      }

      const maxSteps = Math.min(params.maxSteps ?? DEFAULT_MAX_STEPS, MAX_STEPS_CEILING);
      const maxConcurrent = Math.min(params.maxConcurrent ?? DEFAULT_MAX_CONCURRENT, MAX_CONCURRENT_CEILING);
      const maxDuration = Math.min(params.maxDurationSeconds ?? DEFAULT_MAX_DURATION, MAX_DURATION_CEILING);

      const steps = params.steps;
      if (steps.length === 0) return textResult("Pipeline must have at least 1 step.", false, { error: "empty" });
      if (steps.length > maxSteps) return textResult(`Pipeline cannot exceed ${maxSteps} steps.`, false, { error: "too_many" });

      const valErr = validateSteps(steps);
      if (valErr) return textResult(valErr, false, { error: "validation" });

      const normalizedSteps = steps.map(normalizeStep);

      let executionOrder: string[];
      try {
        executionOrder = resolveStartOrder(normalizedSteps);
      } catch (e) {
        if (e instanceof DependencyCycleError) {
          return textResult(`Dependency cycle: ${e.cycle.join(" -> ")}`, false, { error: "cycle" });
        }
        return textResult(`Dependency error: ${(e as Error).message}`, false, { error: "dependency" });
      }

      const pipeline = createPipelineState(
        { steps: normalizedSteps, maxDurationSeconds: maxDuration, maxSteps, maxConcurrent },
        state.ownerSessionKey,
      );
      writePipelineState(workspaceDir, pipeline);

      state.pipelineId = pipeline.id;
      writeState(workspaceDir, state, sessionKey);

      const rootSteps = normalizedSteps.filter(s => s.dependsOn.length === 0);
      const checkpoints = normalizedSteps.filter(s => s.mode === "checkpoint");
      const conditionals = normalizedSteps.filter(s => s.condition);
      return textResult(
        `Pipeline "${pipeline.id}" created with ${normalizedSteps.length} steps.\n` +
        `Execution order: ${executionOrder.join(" -> ")}\n` +
        `Root steps: ${rootSteps.map(s => s.id).join(", ")}\n` +
        (checkpoints.length > 0 ? `Checkpoints: ${checkpoints.map(s => s.id).join(", ")}\n` : "") +
        (conditionals.length > 0 ? `Conditional: ${conditionals.map(s => s.id).join(", ")}\n` : "") +
        `Limits: ${maxDuration}s timeout, ${maxSteps} max steps, ${maxConcurrent} concurrent\n\n` +
        `The executor will inject spawn instructions on your next turn.`,
        true, { pipelineId: pipeline.id, executionOrder },
      );
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // pipeline_extend — add steps to a running pipeline
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_extend",
    label: "Extend Pipeline",
    description: "Add steps to a running pipeline. New steps can depend on existing (any status) or other new steps. Re-validates the DAG.",
    parameters: Type.Object({
      steps: Type.Array(StepSchema),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";
      const state = readState(workspaceDir, sessionKey);

      if (!state?.pipelineId) return textResult("No active pipeline to extend.", false, { error: "no_pipeline" });

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (!pipeline || pipeline.status !== "running") {
        return textResult("Pipeline is not running.", false, { error: "not_running" });
      }

      const newSteps = params.steps;
      if (newSteps.length === 0) return textResult("No steps to add.", false, { error: "empty" });

      const existingIds = new Set(pipeline.definition.steps.map(s => s.id));
      const totalAfter = pipeline.definition.steps.length + newSteps.length;
      const maxSteps = pipeline.definition.maxSteps ?? DEFAULT_MAX_STEPS;

      if (totalAfter > maxSteps) {
        return textResult(`Cannot extend: would have ${totalAfter} steps (max ${maxSteps}).`, false, { error: "too_many" });
      }

      const valErr = validateSteps(newSteps, existingIds);
      if (valErr) return textResult(valErr, false, { error: "validation" });

      const normalizedNew = newSteps.map(normalizeStep);
      const mergedSteps = [...pipeline.definition.steps, ...normalizedNew];

      // Validate merged DAG
      try {
        resolveStartOrder(mergedSteps);
      } catch (e) {
        if (e instanceof DependencyCycleError) {
          return textResult(`Cycle with new steps: ${e.cycle.join(" -> ")}`, false, { error: "cycle" });
        }
        return textResult(`Dependency error: ${(e as Error).message}`, false, { error: "dependency" });
      }

      // Apply: append to definition and create exec state
      pipeline.definition.steps = mergedSteps;
      for (const step of normalizedNew) {
        pipeline.steps[step.id] = { status: "pending", retryCount: 0 };
      }
      pipeline.turnsWithoutSpawn = 0;  // new steps might need spawning
      writePipelineState(workspaceDir, pipeline);

      const checkpointWaiting = Object.values(pipeline.steps).some(s => s.status === "checkpoint_waiting");
      let note = "";
      if (checkpointWaiting) {
        note = "\nNote: Pipeline is paused at a checkpoint. New steps will execute after checkpoint resolves.";
      }

      return textResult(
        `Extended pipeline with ${normalizedNew.length} step(s). Total: ${mergedSteps.length}/${maxSteps}.${note}`,
        true, { added: normalizedNew.map(s => s.id), total: mergedSteps.length },
      );
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // pipeline_checkpoint_resolve — resolve a checkpoint decision
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_checkpoint_resolve",
    label: "Resolve Checkpoint",
    description: "Resolve a pipeline checkpoint by choosing a route. Activates chosen downstream steps, skips others.",
    parameters: Type.Object({
      stepId: Type.String({ description: "Checkpoint step ID" }),
      route: Type.String({ description: "Chosen route name from the checkpoint's routes map" }),
      reason: Type.Optional(Type.String({ description: "Why this route was chosen (logged)" })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";
      const state = readState(workspaceDir, sessionKey);

      if (!state?.pipelineId) return textResult("No active pipeline.", false, { error: "no_pipeline" });

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (!pipeline || pipeline.status !== "running") {
        return textResult("Pipeline is not running.", false, { error: "not_running" });
      }

      const stepDef = pipeline.definition.steps.find(s => s.id === params.stepId);
      if (!stepDef || stepDef.mode !== "checkpoint") {
        return textResult(`Step "${params.stepId}" is not a checkpoint.`, false, { error: "not_checkpoint" });
      }

      const exec = pipeline.steps[params.stepId];
      if (exec.status !== "checkpoint_waiting") {
        return textResult(`Checkpoint "${params.stepId}" is not waiting (status: ${exec.status}).`, false, { error: "not_waiting" });
      }

      if (!stepDef.routes || !(params.route in stepDef.routes)) {
        const available = stepDef.routes ? Object.keys(stepDef.routes).join(", ") : "(none)";
        return textResult(`Route "${params.route}" not found. Available: ${available}`, false, { error: "bad_route" });
      }

      const activatedIds = new Set(stepDef.routes[params.route]);

      // Route consistency validation: check activated steps can actually run
      for (const stepId of activatedIds) {
        const sd = pipeline.definition.steps.find(s => s.id === stepId);
        if (!sd) continue;
        for (const depId of sd.dependsOn) {
          if (depId === params.stepId) continue;  // checkpoint itself is fine
          const depStatus = pipeline.steps[depId]?.status;
          if ((depStatus === "skipped" || depStatus === "failed" || depStatus === "pending") && !activatedIds.has(depId)) {
            return textResult(
              `Route "${params.route}" invalid: step "${stepId}" depends on "${depId}" (status: ${depStatus}) which is not in this route. Include "${depId}" or remove "${stepId}".`,
              false, { error: "route_inconsistent" },
            );
          }
        }
      }

      // Collect all step IDs referenced in ANY route
      const allRouteStepIds = new Set<string>();
      for (const stepIds of Object.values(stepDef.routes)) {
        for (const id of stepIds) allRouteStepIds.add(id);
      }

      // Skip steps in other routes, activate chosen route steps
      const skippedIds: string[] = [];
      for (const id of allRouteStepIds) {
        const stepExec = pipeline.steps[id];
        if (!stepExec || stepExec.status !== "pending") continue;

        if (activatedIds.has(id)) {
          stepExec.resolvedByRoute = true;  // use depsResolved() for this step
        } else {
          stepExec.status = "skipped";
          stepExec.lastError = `Route "${params.route}" chosen — this step is in a different route`;
          skippedIds.push(id);
        }
      }

      // Mark checkpoint complete + write output
      exec.status = "complete";
      exec.completedAt = new Date().toISOString();
      exec.outputSummary = `  route: "${params.route}"\n  reason: "${params.reason ?? "not specified"}"`;

      const checkpointOutput = {
        status: "complete",
        data: { route: params.route, reason: params.reason ?? "", resolved_at: new Date().toISOString() },
        timestamp: new Date().toISOString(),
      };
      const outPath = outputFilePath(workspaceDir, pipeline.id, params.stepId);
      const tmpPath = outPath + ".tmp";
      writeFileSync(tmpPath, JSON.stringify(checkpointOutput, null, 2), "utf-8");
      renameSync(tmpPath, outPath);

      // Cascade skips to dependents of skipped steps
      let changed = true;
      while (changed) {
        changed = false;
        for (const s of pipeline.definition.steps) {
          const se = pipeline.steps[s.id];
          if (se.status !== "pending") continue;
          if (s.condition) continue;
          const depSkipped = s.dependsOn.some(d => pipeline.steps[d]?.status === "skipped");
          const depInRoute = s.dependsOn.some(d => activatedIds.has(d));
          if (depSkipped && !depInRoute && !se.resolvedByRoute) {
            se.status = "skipped";
            se.lastError = "Dependency skipped by route";
            skippedIds.push(s.id);
            changed = true;
          }
        }
      }

      writePipelineState(workspaceDir, pipeline);

      return textResult(
        `Checkpoint "${params.stepId}" resolved → route "${params.route}".\n` +
        `Activated: ${[...activatedIds].join(", ")}\n` +
        `Skipped: ${skippedIds.length > 0 ? skippedIds.join(", ") : "(none)"}\n` +
        `Pipeline will continue on next turn.`,
        true, { route: params.route, activated: [...activatedIds], skipped: skippedIds },
      );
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

      if (!state?.pipelineId) return textResult("No active pipeline.", true, { active: false });

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (!pipeline) return textResult(`Pipeline "${state.pipelineId}" state file not found.`, false, { error: "missing" });

      const elapsed = Math.round((Date.now() - new Date(pipeline.startedAt).getTime()) / 1000);
      const maxConc = pipeline.definition.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
      const lines: string[] = [
        `Pipeline: ${pipeline.id} (${pipeline.status})`,
        `Elapsed: ${elapsed}s / ${pipeline.definition.maxDurationSeconds}s | Steps: ${pipeline.definition.steps.length}/${pipeline.definition.maxSteps ?? DEFAULT_MAX_STEPS} | Concurrency: ${maxConc}`,
        "",
        "Steps:",
      ];

      const icons: Record<string, string> = {
        pending: "  ", spawning: "->", running: ">>", collecting: "..",
        complete: "OK", failed: "XX", skipped: "--", checkpoint_waiting: "??",
      };

      for (const step of pipeline.definition.steps) {
        const exec = pipeline.steps[step.id];
        const icon = icons[exec.status] ?? "??";
        let detail = `mode=${step.mode}`;
        if (exec.retryCount > 0) detail += `, retries=${exec.retryCount}/${step.retries}`;
        if (exec.lastError) detail += `, error="${exec.lastError.slice(0, 60)}"`;
        if (exec.childSessionKey) detail += `, child=${exec.childSessionKey.slice(-8)}`;
        if (step.condition) detail += `, conditional`;
        if (step.routes) detail += `, routes=${Object.keys(step.routes).join("/")}`;
        lines.push(`  [${icon}] ${step.id}: ${exec.status} (${detail})`);
      }

      return textResult(lines.join("\n"), true, { pipelineId: pipeline.id, status: pipeline.status });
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

      if (!state?.pipelineId) return textResult("No active pipeline to abort.", false, { error: "no_pipeline" });

      const pipeline = readPipelineState(workspaceDir, state.pipelineId);
      if (pipeline) {
        pipeline.status = "aborted";
        pipeline.completedAt = new Date().toISOString();
        for (const [, exec] of Object.entries(pipeline.steps)) {
          if (exec.status === "pending" || exec.status === "spawning" || exec.status === "running" ||
              exec.status === "collecting" || exec.status === "checkpoint_waiting") {
            exec.status = "skipped";
            exec.lastError = params.reason ?? "Pipeline aborted";
          }
        }
        writePipelineState(workspaceDir, pipeline);
      }

      const pipelineId = state.pipelineId;
      state.pipelineId = undefined;
      writeState(workspaceDir, state, sessionKey);

      cleanupPipelineFiles(workspaceDir, pipelineId);

      return textResult(
        `Pipeline "${pipelineId}" aborted.${params.reason ? ` Reason: ${params.reason}` : ""}`,
        true, { pipelineId },
      );
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // pipeline_templates — list available pipeline templates
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_templates",
    label: "Pipeline Templates",
    description: `List reusable pipeline templates. Templates define common multi-step workflows.
Use pipeline_from_template to instantiate one with your parameters.`,
    parameters: Type.Object({}),

    async execute() {
      const templates = listTemplates();
      if (templates.length === 0) {
        return textResult("No pipeline templates available.", true, { count: 0 });
      }
      const lines = templates.map(t =>
        `**${t.id}** — ${t.name}\n  ${t.description}\n  Parameters: ${t.parameters.map(p => `{{${p}}}`).join(", ")}\n  Steps: ${t.steps.length}`
      );
      return textResult(lines.join("\n\n"), true, { count: templates.length });
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // pipeline_from_template — instantiate a pipeline template
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "pipeline_from_template",
    label: "Pipeline From Template",
    description: `Create a pipeline from a template by filling in parameters. This calls pipeline_define internally with the template's steps.
First call pipeline_templates to see available templates and their parameters.`,
    parameters: Type.Object({
      template_id: Type.String({ description: "Template ID (e.g. 'research-compare')" }),
      params: Type.Record(Type.String(), Type.String(), {
        description: 'Template parameters (e.g. {"topic_a": "React", "topic_b": "Vue"})',
      }),
      maxDurationSeconds: Type.Optional(Type.Number({
        description: "Pipeline timeout override",
      })),
    }),

    async execute(_id, params, ctx) {
      const template = getTemplate(params.template_id);
      if (!template) {
        const available = listTemplates().map(t => t.id).join(", ");
        return textResult(`Template "${params.template_id}" not found. Available: ${available}`, false);
      }

      // Check all parameters are provided
      const missing = template.parameters.filter(p => !params.params[p]);
      if (missing.length > 0) {
        return textResult(`Missing parameters: ${missing.map(p => `{{${p}}}`).join(", ")}`, false);
      }

      // Instantiate template into steps
      const steps = instantiateTemplate(template, params.params);

      // Now delegate to the pipeline_define logic
      // We'll build the pipeline state directly here
      const workspaceDir = (ctx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (ctx as any).sessionKey;
      const state = readState(workspaceDir);

      if (!state?.active) {
        return textResult("No active task. Call task_eval(phase=1) first to start a task.", false);
      }
      if (!isOwnerSession(workspaceDir, sessionKey)) {
        return textResult("Not the task owner session.", false);
      }
      if (state.pipelineId) {
        return textResult(`Pipeline already active: ${state.pipelineId}`, false);
      }

      // Validate DAG
      try {
        resolveStartOrder(steps);
      } catch (err) {
        if (err instanceof DependencyCycleError) {
          return textResult(`Template has dependency cycle: ${err.message}`, false);
        }
        throw err;
      }

      // Create pipeline state
      const pipelineId = `tpl-${template.id}-${Date.now()}`;
      const definition = {
        steps,
        maxDurationSeconds: params.maxDurationSeconds ?? DEFAULT_MAX_DURATION,
        maxSteps: steps.length,
        maxConcurrent: DEFAULT_MAX_CONCURRENT,
      };

      const pipelineState = createPipelineState(pipelineId, state.ownerSessionKey, definition);
      writePipelineState(workspaceDir, pipelineState);

      state.pipelineId = pipelineId;
      writeState(workspaceDir, state, sessionKey);

      const stepList = steps.map(s => `  ${s.id} (${s.mode})`).join("\n");
      return textResult(
        `Pipeline created from template "${template.name}" (${pipelineId})\n\nSteps:\n${stepList}\n\nParams: ${JSON.stringify(params.params)}`,
        true, { pipelineId, template: template.id },
      );
    },
  });
}
