/**
 * Pipeline state persistence — read/write .pipeline/{id}/state.json.
 * Uses the same atomic write pattern as task state (tmp + rename).
 */

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PipelineDefinition, PipelineState, StepExecState } from "./pipeline-types.js";

const PIPELINE_DIR = ".pipeline";

function pipelineDir(workspaceDir: string, pipelineId: string): string {
  return join(workspaceDir, PIPELINE_DIR, pipelineId);
}

function stateFilePath(workspaceDir: string, pipelineId: string): string {
  return join(pipelineDir(workspaceDir, pipelineId), "state.json");
}

export function outputFilePath(workspaceDir: string, pipelineId: string, stepId: string): string {
  return join(pipelineDir(workspaceDir, pipelineId), `${stepId}.output.json`);
}

export function readPipelineState(workspaceDir: string, pipelineId: string): PipelineState | null {
  const p = stateFilePath(workspaceDir, pipelineId);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as PipelineState;
  } catch {
    return null;
  }
}

export function writePipelineState(workspaceDir: string, pipeline: PipelineState): void {
  const dir = pipelineDir(workspaceDir, pipeline.id);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const p = stateFilePath(workspaceDir, pipeline.id);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(pipeline, null, 2), "utf-8");
  renameSync(tmp, p);
}

export function createPipelineState(
  definition: PipelineDefinition,
  taskId: string,
): PipelineState {
  const id = randomUUID().slice(0, 12);
  const steps: Record<string, StepExecState> = {};

  for (const step of definition.steps) {
    steps[step.id] = {
      status: "pending",
      retryCount: 0,
    };
  }

  return {
    id,
    taskId,
    definition,
    steps,
    status: "running",
    startedAt: new Date().toISOString(),
    turnsWithoutSpawn: 0,
    spawnRequestedStepIds: [],
  };
}

export function outputFileExists(workspaceDir: string, pipelineId: string, stepId: string): boolean {
  return existsSync(outputFilePath(workspaceDir, pipelineId, stepId));
}

/** Delete all files in .pipeline/{pipelineId}/ then rmdir. Cleanup failures should not crash. */
export function cleanupPipelineFiles(workspaceDir: string, pipelineId: string): void {
  try {
    const dir = pipelineDir(workspaceDir, pipelineId);
    if (!existsSync(dir)) return;
    const files = readdirSync(dir);
    for (const file of files) {
      try { unlinkSync(join(dir, file)); } catch { /* ignore */ }
    }
    try { rmdirSync(dir); } catch { /* ignore */ }
  } catch { /* cleanup failures should not crash */ }
}
