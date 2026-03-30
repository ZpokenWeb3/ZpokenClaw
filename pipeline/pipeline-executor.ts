/**
 * Pipeline executor — mechanical scheduling engine.
 *
 * Hooks into before_prompt_build and subagent_ended to drive pipeline execution.
 * Does NOT initiate tool calls (OpenClaw constraint). Instead, injects spawn
 * instructions into the prompt for the LLM to execute.
 *
 * Controls: what to spawn, when, data routing, retry, validation, advancement.
 * The LLM mediates the actual sessions_spawn calls.
 */

import type { TaskState } from "../state.js";
import { addEscalation, touchActivity } from "../state.js";
import {
  readPipelineState,
  writePipelineState,
  outputFileExists,
  outputFilePath,
} from "./pipeline-state.js";
import { readStepOutput, validateOutput, buildOutputSummary, buildOutputInstructions } from "./pipeline-data.js";
import type { PipelineState, PipelineStep, StepExecState } from "./pipeline-types.js";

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

function depsComplete(pipeline: PipelineState, step: PipelineStep): boolean {
  return step.dependsOn.every(depId => pipeline.steps[depId]?.status === "complete");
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

// ── Cascade failures to dependents ────────────────────────────────────

function cascadeFailures(pipeline: PipelineState): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of pipeline.definition.steps) {
      const exec = pipeline.steps[step.id];
      if (exec.status !== "pending") continue;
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
    const complete = countByStatus(pipeline, "complete");
    const total = pipeline.definition.steps.length;
    writePipelineState(workspaceDir, pipeline);
    addEscalation(state, "task_stalled",
      `Pipeline exceeded max duration (${pipeline.definition.maxDurationSeconds}s). ${complete}/${total} steps completed.`);
    return `[PIPELINE TIMEOUT] Exceeded ${pipeline.definition.maxDurationSeconds}s. ${complete}/${total} steps completed. Escalate to user.`;
  }

  // Collect any outputs that appeared (crash recovery + normal flow)
  collectOutputs(workspaceDir, pipeline);
  checkStepTimeouts(pipeline);
  cascadeFailures(pipeline);

  // Find ready steps
  const readySteps = pipeline.definition.steps.filter(s => {
    const exec = pipeline.steps[s.id];
    return exec.status === "pending" && depsComplete(pipeline, s);
  });

  const runningCount = countByStatus(pipeline, "running", "spawning");
  const completeCount = countByStatus(pipeline, "complete");
  const failedCount = countByStatus(pipeline, "failed");
  const total = pipeline.definition.steps.length;

  // Check if pipeline is done
  if (completeCount === total) {
    pipeline.status = "complete";
    pipeline.completedAt = new Date().toISOString();
    pipeline.turnsWithoutSpawn = 0;
    writePipelineState(workspaceDir, pipeline);
    touchActivity(state);
    return `[PIPELINE COMPLETE] All ${total} steps finished successfully.\nCall task_eval to validate the combined output.`;
  }

  if (failedCount > 0 && readySteps.length === 0 && runningCount === 0) {
    const failedId = Object.entries(pipeline.steps).find(([, s]) => s.status === "failed")?.[0];
    pipeline.status = "failed";
    pipeline.failedStepId = failedId;
    writePipelineState(workspaceDir, pipeline);
    addEscalation(state, "subagent_failed",
      `Pipeline failed at step "${failedId}": ${pipeline.steps[failedId!]?.lastError}`);
    return `[PIPELINE FAILED] Step "${failedId}" failed after retries: ${pipeline.steps[failedId!]?.lastError}\nEscalate to user or abort with pipeline_abort.`;
  }

  // Build status display + spawn instructions
  const parts: string[] = [];
  parts.push(`[PIPELINE — ${pipeline.id}] (${completeCount}/${total} complete, ${runningCount} running)`);
  parts.push("Steps:");

  for (const step of pipeline.definition.steps) {
    const exec = pipeline.steps[step.id];
    const icon = { pending: "  ", spawning: "->", running: ">>", collecting: "..", complete: "OK", failed: "XX", skipped: "--" }[exec.status] ?? "??";
    const detail = exec.lastError ? ` — ${exec.lastError}` : "";
    parts.push(`  [${icon}] ${step.id} (${exec.status})${detail}`);
  }

  // Spawn instructions for ready subagent steps
  const subagentReady = readySteps.filter(s => s.mode === "subagent");
  const spawnBudget = Math.max(0, 4 - runningCount);
  const toSpawn = subagentReady.slice(0, spawnBudget);

  if (toSpawn.length > 0) {
    pipeline.turnsWithoutSpawn = 0;
    parts.push("");
    parts.push("ACTION REQUIRED — Spawn these steps now:");
    for (const step of toSpawn) {
      pipeline.steps[step.id].status = "spawning";
      pipeline.steps[step.id].startedAt = new Date().toISOString();
      const instructions = buildOutputInstructions(workspaceDir, pipeline.id, step, pipeline);
      parts.push("");
      parts.push(`Step "${step.id}": sessions_spawn(mode="run", task="${step.task.slice(0, 150)}...")`);
      parts.push(`Full task + pipeline context will be injected automatically via before_tool_call.`);
    }
  } else if (readySteps.length === 0 && runningCount > 0) {
    // Waiting for running steps
    pipeline.turnsWithoutSpawn = 0;
    parts.push("");
    parts.push(`Waiting for ${runningCount} running step(s) to complete.`);
  } else if (subagentReady.length > 0 && spawnBudget === 0) {
    pipeline.turnsWithoutSpawn = 0;
    parts.push("");
    parts.push(`${subagentReady.length} step(s) ready but concurrency limit reached (${runningCount} running). Wait for completions.`);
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

  // Find the first step in "spawning" status — this is what before_tool_call should handle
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
