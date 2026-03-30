/**
 * Pipeline executor — mechanical scheduling engine.
 *
 * Phase E: Static DAG execution with parallel spawns, file-based IPC.
 * Phase F: Dynamic graphs — conditions, checkpoints, spawn compliance,
 *          configurable concurrency, pipeline_extend support.
 *
 * Hooks into before_prompt_build and subagent_ended to drive execution.
 * Controls: what to spawn, when, data routing, retry, validation, advancement.
 * The LLM mediates actual sessions_spawn calls (OpenClaw constraint).
 */

import { appendFileSync, existsSync as fsExistsSync, mkdirSync as fsMkdirSync } from "node:fs";
import { join } from "node:path";
import type { TaskState } from "../state.js";
import { addEscalation, touchActivity } from "../state.js";
import {
  readPipelineState,
  writePipelineState,
  outputFileExists,
} from "./pipeline-state.js";
import { readStepOutput, validateOutput, buildOutputSummary, buildOutputInstructions } from "./pipeline-data.js";
import { evaluateCondition } from "./pipeline-condition.js";
import type { PipelineState, PipelineStep, StepOutput } from "./pipeline-types.js";

// Re-export for integration hooks
export { outputFileExists } from "./pipeline-state.js";

// ── Topological sort (adapted from oc12-service-registry/dependency-resolver.ts) ──

interface HasDeps { id: string; dependsOn: string[] }

export class DependencyCycleError extends Error {
  constructor(public cycle: string[]) {
    super(`Pipeline dependency cycle: ${cycle.join(" -> ")}`);
  }
}

export function resolveStartOrder(items: HasDeps[]): string[] {
  const ids = new Set(items.map(s => s.id));
  const adj = new Map<string, string[]>();
  const inDeg = new Map<string, number>();

  for (const item of items) {
    adj.set(item.id, []);
    inDeg.set(item.id, 0);
  }
  for (const item of items) {
    for (const dep of item.dependsOn) {
      if (!ids.has(dep)) throw new Error(`Step "${item.id}" depends on unknown step "${dep}"`);
      adj.get(dep)!.push(item.id);
      inDeg.set(item.id, (inDeg.get(item.id) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDeg) {
    if (deg === 0) queue.push(id);
  }
  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    for (const dependent of adj.get(current) ?? []) {
      const newDeg = (inDeg.get(dependent) ?? 1) - 1;
      inDeg.set(dependent, newDeg);
      if (newDeg === 0) queue.push(dependent);
    }
  }
  if (order.length !== ids.size) {
    const remaining = [...ids].filter(id => !order.includes(id));
    throw new DependencyCycleError(remaining);
  }
  return order;
}

// ── Step queries ──────────────────────────────────────────────────────

function findStepDef(pipeline: PipelineState, stepId: string): PipelineStep | undefined {
  return pipeline.definition.steps.find(s => s.id === stepId);
}

/** Normal steps: all deps must be complete (have output files). */
function depsComplete(pipeline: PipelineState, step: PipelineStep): boolean {
  return step.dependsOn.every(depId => pipeline.steps[depId]?.status === "complete");
}

/** Route-activated steps: skipped deps count as resolved (no output expected). */
function depsResolved(pipeline: PipelineState, step: PipelineStep): boolean {
  return step.dependsOn.every(depId => {
    const status = pipeline.steps[depId]?.status;
    return status === "complete" || status === "skipped";
  });
}

function countByStatus(pipeline: PipelineState, ...statuses: string[]): number {
  return Object.values(pipeline.steps).filter(s => statuses.includes(s.status)).length;
}

// ── Collect completed outputs (file-based, crash-safe) ────────────────

function collectOutputs(workspaceDir: string, pipeline: PipelineState): void {
  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    if (exec.status !== "running" && exec.status !== "collecting" && exec.status !== "spawning") continue;

    if (!outputFileExists(workspaceDir, pipeline.id, step.id)) continue;

    const output = readStepOutput(workspaceDir, pipeline.id, step.id);
    if (!output) continue;

    const validation = validateOutput(output, step.output);
    if (validation.valid) {
      exec.status = "complete";
      exec.outputValid = true;
      exec.completedAt = new Date().toISOString();
      exec.outputSummary = buildOutputSummary(output, step.output);
    } else if (exec.retryCount < step.retries) {
      exec.status = "pending";
      exec.retryCount++;
      exec.lastError = `Output validation failed: ${validation.errors.join("; ")}`;
    } else {
      exec.status = "failed";
      exec.outputValid = false;
      exec.lastError = `Output validation failed: ${validation.errors.join("; ")}`;
    }
  }
}

// ── Evaluate conditions (Phase F — runs BEFORE cascadeFailures) ───────

function evaluateConditions(workspaceDir: string, pipeline: PipelineState): void {
  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    if (exec.status !== "pending") continue;
    if (!step.condition) continue;

    // Check if the condition's dependency step has completed (or has output from a failure)
    const depExec = pipeline.steps[step.condition.stepId];
    if (!depExec || (depExec.status !== "complete" && depExec.status !== "failed")) continue;

    // Try to read the dependency's output (may exist even for failed steps)
    const output = readStepOutput(workspaceDir, pipeline.id, step.condition.stepId);
    if (!output) {
      // No output file at all → condition cannot be evaluated → skip
      exec.status = "skipped";
      exec.lastError = `Condition: no output from step "${step.condition.stepId}"`;
      continue;
    }

    if (!evaluateCondition(output, step.condition)) {
      exec.status = "skipped";
      exec.lastError = `Condition not met: ${step.condition.field} ${step.condition.operator} ${JSON.stringify(step.condition.value)}`;
    }
    // If condition passes, step stays "pending" — will be picked up as ready
  }
}

// ── Cascade failures to dependents ────────────────────────────────────

function cascadeFailures(pipeline: PipelineState): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of pipeline.definition.steps) {
      const exec = pipeline.steps[step.id];
      if (exec.status !== "pending") continue;
      // Phase F: steps with conditions decide their own fate via evaluateConditions()
      if (step.condition) continue;
      const depFailed = step.dependsOn.some(
        depId => pipeline.steps[depId]?.status === "failed" || pipeline.steps[depId]?.status === "skipped"
      );
      if (depFailed) {
        exec.status = "skipped";
        exec.lastError = "Dependency failed";
        changed = true;
      }
    }
  }
}

// ── Timeout check ─────────────────────────────────────────────────────

function checkStepTimeouts(pipeline: PipelineState): void {
  const now = Date.now();
  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    if (exec.status !== "running" && exec.status !== "spawning") continue;
    if (!exec.startedAt) continue;
    const elapsed = (now - new Date(exec.startedAt).getTime()) / 1000;
    if (elapsed > step.timeout) {
      if (exec.retryCount < step.retries) {
        exec.status = "pending";
        exec.retryCount++;
        exec.lastError = `Timed out after ${step.timeout}s`;
      } else {
        exec.status = "failed";
        exec.lastError = `Timed out after ${step.timeout}s (retries exhausted)`;
      }
    }
  }
}

// ── Checkpoint prompt builder ─────────────────────────────────────────

function buildCheckpointPrompt(
  workspaceDir: string,
  pipeline: PipelineState,
  step: PipelineStep,
): string {
  const parts: string[] = [];
  parts.push(`[PIPELINE CHECKPOINT: "${step.id}"]`);
  parts.push("All dependencies complete. Review outputs before continuing:");
  parts.push("");

  for (const depId of step.dependsOn) {
    const depExec = pipeline.steps[depId];
    if (depExec?.outputSummary) {
      parts.push(`  Step "${depId}" output:`);
      parts.push(depExec.outputSummary);
      parts.push(`  Full data: .pipeline/${pipeline.id}/${depId}.output.json`);
      parts.push("");
    }
  }

  if (step.routes) {
    parts.push("Available routes:");
    for (const [routeName, stepIds] of Object.entries(step.routes)) {
      parts.push(`  "${routeName}" → activates: ${stepIds.join(", ")}`);
    }
    parts.push("");
    parts.push(`Call pipeline_checkpoint_resolve(stepId="${step.id}", route="<your choice>")`);
    parts.push("Explain your reasoning in the reason field.");
  }

  return parts.join("\n");
}

// ── Pipeline history logging ─────────────────────────────────────────

export function logPipelineCompletion(workspaceDir: string, pipeline: PipelineState): void {
  try {
    const memDir = join(workspaceDir, "memory");
    if (!fsExistsSync(memDir)) fsMkdirSync(memDir, { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    const memFile = join(memDir, `${today}.md`);

    const complete = Object.values(pipeline.steps).filter(s => s.status === "complete").length;
    const failed = Object.values(pipeline.steps).filter(s => s.status === "failed").length;
    const skipped = Object.values(pipeline.steps).filter(s => s.status === "skipped").length;
    const total = pipeline.definition.steps.length;
    const elapsed = pipeline.completedAt
      ? Math.round((new Date(pipeline.completedAt).getTime() - new Date(pipeline.startedAt).getTime()) / 1000)
      : "?";

    const line = `\n- Pipeline ${pipeline.id}: ${pipeline.status} in ${elapsed}s — ${complete}/${total} complete, ${failed} failed, ${skipped} skipped\n`;
    appendFileSync(memFile, line, "utf-8");
  } catch { /* cleanup logging should never crash */ }
}

// ── Main context builder (called from before_prompt_build) ────────────

export function buildPipelineContext(
  workspaceDir: string,
  state: TaskState,
): string | null {
  if (!state.pipelineId) return null;

  const pipeline = readPipelineState(workspaceDir, state.pipelineId);
  if (!pipeline || pipeline.status !== "running") return null;

  // Check pipeline-level timeout
  const elapsed = (Date.now() - new Date(pipeline.startedAt).getTime()) / 1000;
  if (elapsed > pipeline.definition.maxDurationSeconds) {
    pipeline.status = "failed";
    pipeline.completedAt = pipeline.completedAt ?? new Date().toISOString();
    const complete = countByStatus(pipeline, "complete");
    const total = pipeline.definition.steps.length;
    writePipelineState(workspaceDir, pipeline);
    logPipelineCompletion(workspaceDir, pipeline);
    addEscalation(state, "task_stalled",
      `Pipeline exceeded max duration (${pipeline.definition.maxDurationSeconds}s). ${complete}/${total} steps completed.`);
    return `[PIPELINE TIMEOUT] Exceeded ${pipeline.definition.maxDurationSeconds}s. ${complete}/${total} steps completed. Escalate to user.`;
  }

  // Phase F: Spawn compliance check (detect if last turn's requested spawns happened)
  const requested = pipeline.spawnRequestedStepIds ?? [];
  if (requested.length > 0) {
    const unspawned = requested.filter(id => pipeline.steps[id]?.status === "spawning");
    if (unspawned.length > 0) {
      pipeline.turnsWithoutSpawn++;
    }
    pipeline.spawnRequestedStepIds = [];
  }

  // Collect any outputs that appeared (crash recovery + normal flow)
  collectOutputs(workspaceDir, pipeline);
  checkStepTimeouts(pipeline);

  // Phase F: Evaluate conditions BEFORE cascading failures
  evaluateConditions(workspaceDir, pipeline);
  cascadeFailures(pipeline);

  // Phase F: Detect checkpoint_waiting steps
  const hasCheckpointWaiting = Object.values(pipeline.steps).some(
    s => s.status === "checkpoint_waiting"
  );

  // Phase F: Activate checkpoint steps whose deps are complete
  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    if (exec.status !== "pending" || step.mode !== "checkpoint") continue;
    if (depsComplete(pipeline, step)) {
      exec.status = "checkpoint_waiting";
      exec.startedAt = new Date().toISOString();
    }
  }

  // Recheck after potential checkpoint activation
  const checkpointWaiting = Object.values(pipeline.steps).some(
    s => s.status === "checkpoint_waiting"
  );

  // Find ready steps (use depsResolved for route-activated, depsComplete for normal)
  const readySteps = pipeline.definition.steps.filter(s => {
    const exec = pipeline.steps[s.id];
    if (exec.status !== "pending") return false;
    if (s.mode === "checkpoint") return false;  // checkpoints handled above
    return exec.resolvedByRoute ? depsResolved(pipeline, s) : depsComplete(pipeline, s);
  });

  const runningCount = countByStatus(pipeline, "running", "spawning");
  const completeCount = countByStatus(pipeline, "complete");
  const failedCount = countByStatus(pipeline, "failed");
  const skippedCount = countByStatus(pipeline, "skipped");
  const total = pipeline.definition.steps.length;

  // Check if pipeline is done (complete + skipped = all resolved)
  if (completeCount + skippedCount === total) {
    pipeline.status = completeCount > 0 ? "complete" : "failed";
    pipeline.completedAt = new Date().toISOString();
    pipeline.turnsWithoutSpawn = 0;
    writePipelineState(workspaceDir, pipeline);
    logPipelineCompletion(workspaceDir, pipeline);
    touchActivity(state);
    if (pipeline.status === "complete") {
      return `[PIPELINE COMPLETE] ${completeCount} steps finished, ${skippedCount} skipped.\nCall task_eval to validate the combined output.`;
    }
    return `[PIPELINE FAILED] All steps skipped or failed. No output produced.`;
  }

  if (failedCount > 0 && readySteps.length === 0 && runningCount === 0 && !checkpointWaiting) {
    const failedId = Object.entries(pipeline.steps).find(([, s]) => s.status === "failed")?.[0];
    pipeline.status = "failed";
    pipeline.failedStepId = failedId;
    pipeline.completedAt = pipeline.completedAt ?? new Date().toISOString();
    writePipelineState(workspaceDir, pipeline);
    logPipelineCompletion(workspaceDir, pipeline);
    addEscalation(state, "subagent_failed",
      `Pipeline failed at step "${failedId}": ${pipeline.steps[failedId!]?.lastError}`);
    return `[PIPELINE FAILED] Step "${failedId}" failed after retries: ${pipeline.steps[failedId!]?.lastError}\nEscalate to user or abort with pipeline_abort.`;
  }

  // Build status display
  const parts: string[] = [];
  parts.push(`[PIPELINE — ${pipeline.id}] (${completeCount}/${total} complete, ${runningCount} running${skippedCount > 0 ? `, ${skippedCount} skipped` : ""})`);
  parts.push("Steps:");

  const statusIcons: Record<string, string> = {
    pending: "  ", spawning: "->", running: ">>", collecting: "..",
    complete: "OK", failed: "XX", skipped: "--", checkpoint_waiting: "??",
  };

  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    const icon = statusIcons[exec.status] ?? "??";
    const detail = exec.lastError ? ` — ${exec.lastError}` : "";
    const cond = step.condition ? " [conditional]" : "";
    const ckpt = step.mode === "checkpoint" ? " [checkpoint]" : "";
    parts.push(`  [${icon}] ${step.id} (${exec.status})${cond}${ckpt}${detail}`);
  }

  // Phase F: Inject checkpoint prompts (pipeline pauses during checkpoints)
  if (checkpointWaiting) {
    pipeline.turnsWithoutSpawn = 0;  // deliberate pause, not a stall
    for (const step of pipeline.definition.steps) {
      const exec = pipeline.steps[step.id];
      if (exec.status === "checkpoint_waiting" && step.mode === "checkpoint") {
        parts.push("");
        parts.push(buildCheckpointPrompt(workspaceDir, pipeline, step));
      }
    }
    writePipelineState(workspaceDir, pipeline);
    touchActivity(state);
    return parts.join("\n");  // early return — no spawning during checkpoint
  }

  // Spawn instructions for ready subagent steps
  const subagentReady = readySteps.filter(s => s.mode === "subagent");
  const maxConcurrent = pipeline.definition.maxConcurrent ?? 4;
  const spawnBudget = Math.max(0, maxConcurrent - runningCount);
  const toSpawn = subagentReady.slice(0, spawnBudget);

  if (toSpawn.length > 0) {
    pipeline.turnsWithoutSpawn = 0;
    pipeline.spawnRequestedStepIds = toSpawn.map(s => s.id);
    parts.push("");
    parts.push("ACTION REQUIRED — Spawn these steps now:");
    for (const step of toSpawn) {
      pipeline.steps[step.id].status = "spawning";
      pipeline.steps[step.id].startedAt = new Date().toISOString();
      parts.push("");
      parts.push(`Step "${step.id}": sessions_spawn(mode="run", task="${step.task.slice(0, 150)}...")`);
      parts.push(`Full task + pipeline context will be injected automatically via before_tool_call.`);
    }
  } else if (readySteps.length === 0 && runningCount > 0) {
    pipeline.turnsWithoutSpawn = 0;
    parts.push("");
    parts.push(`Waiting for ${runningCount} running step(s) to complete.`);
  } else if (subagentReady.length > 0 && spawnBudget === 0) {
    pipeline.turnsWithoutSpawn = 0;
    parts.push("");
    parts.push(`${subagentReady.length} step(s) ready but concurrency limit reached (${runningCount}/${maxConcurrent} running). Wait for completions.`);
  } else if (readySteps.length > 0) {
    // Pipeline stall detection — ready steps but not being spawned
    pipeline.turnsWithoutSpawn++;
    if (pipeline.turnsWithoutSpawn >= 4) {
      addEscalation(state, "task_stalled",
        "Pipeline has ready steps but agent is not spawning them");
      parts.push("");
      parts.push("[PIPELINE STALL] Steps are ready but not being executed. Escalating.");
    } else if (pipeline.turnsWithoutSpawn >= 2) {
      parts.push("");
      parts.push("[PIPELINE — SPAWN REQUIRED] Steps are ready but not being executed.");
      parts.push("You MUST call sessions_spawn for ready steps before doing anything else.");
    }
  }

  // Self-step injection
  const selfReady = readySteps.filter(s => s.mode === "self");
  for (const step of selfReady) {
    pipeline.steps[step.id].status = "running";
    pipeline.steps[step.id].startedAt = new Date().toISOString();
    pipeline.turnsWithoutSpawn = 0;
    const instructions = buildOutputInstructions(workspaceDir, pipeline.id, step, pipeline);
    parts.push("");
    parts.push(`YOUR CURRENT STEP: "${step.id}"`);
    parts.push(`Task: ${step.task}`);
    parts.push(instructions);
  }

  writePipelineState(workspaceDir, pipeline);
  touchActivity(state);
  return parts.join("\n");
}

// ── Called from subagent_ended hook ────────────────────────────────────

export function onStepSubagentEnded(
  workspaceDir: string,
  state: TaskState,
  childSessionKey: string,
  outcome: string,
  reason?: string,
): void {
  if (!state.pipelineId) return;

  const pipeline = readPipelineState(workspaceDir, state.pipelineId);
  if (!pipeline || pipeline.status !== "running") return;

  // Find step by childSessionKey
  const entry = Object.entries(pipeline.steps).find(
    ([, s]) => s.childSessionKey === childSessionKey
  );
  if (!entry) return;

  const [stepId, exec] = entry;
  const stepDef = findStepDef(pipeline, stepId);
  if (!stepDef) return;

  if (outcome === "ok") {
    exec.status = "collecting"; // output file check happens in buildPipelineContext
  } else {
    exec.lastError = reason ?? outcome;
    if (exec.retryCount < stepDef.retries) {
      exec.status = "pending";
      exec.retryCount++;
      exec.childSessionKey = undefined; // clear for re-spawn
    } else {
      exec.status = "failed";
      addEscalation(state, "subagent_failed",
        `Pipeline step "${stepId}" failed after ${exec.retryCount + 1} attempts: ${reason ?? outcome}`);
    }
  }

  writePipelineState(workspaceDir, pipeline);
}

// ── Called from before_tool_call to get pending spawn context ──────────

export function getPendingSpawnStep(
  workspaceDir: string,
  pipelineId: string,
): { stepId: string; task: string; outputInstructions: string } | null {
  const pipeline = readPipelineState(workspaceDir, pipelineId);
  if (!pipeline || pipeline.status !== "running") return null;

  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    if (exec.status === "spawning" && step.mode === "subagent") {
      return {
        stepId: step.id,
        task: step.task,
        outputInstructions: buildOutputInstructions(workspaceDir, pipelineId, step, pipeline),
      };
    }
  }
  return null;
}

// ── Called from after_tool_call to record childSessionKey mapping ──────

export function recordStepChildSession(
  workspaceDir: string,
  pipelineId: string,
  stepId: string,
  childSessionKey: string,
): void {
  const pipeline = readPipelineState(workspaceDir, pipelineId);
  if (!pipeline) return;

  const exec = pipeline.steps[stepId];
  if (!exec) return;

  exec.childSessionKey = childSessionKey;
  exec.status = "running";
  writePipelineState(workspaceDir, pipeline);
}

// ── Called from message_sending to gate self-step output ───────────────

export function getActiveSelfStep(
  workspaceDir: string,
  pipelineId: string,
): { id: string } | null {
  const pipeline = readPipelineState(workspaceDir, pipelineId);
  if (!pipeline || pipeline.status !== "running") return null;

  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    if (exec.status === "running" && step.mode === "self") {
      return { id: step.id };
    }
  }
  return null;
}
