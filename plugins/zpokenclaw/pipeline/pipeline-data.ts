/**
 * Pipeline data transfer — file-based IPC between pipeline steps.
 *
 * Sub-agents write structured JSON to .pipeline/{id}/{step}.output.json.
 * This module handles reading, validating, and summarizing those outputs.
 */

import { readFileSync, statSync } from "node:fs";
import { outputFilePath, outputFileExists } from "./pipeline-state.js";
import type { OutputField, PipelineStep, StepOutput, PipelineState } from "./pipeline-types.js";

/** Read step output from disk. Returns null if file missing or unparseable. */
export function readStepOutput(
  workspaceDir: string,
  pipelineId: string,
  stepId: string,
): StepOutput | null {
  if (!outputFileExists(workspaceDir, pipelineId, stepId)) return null;

  // Size guard — reject outputs larger than 5MB
  const MAX_OUTPUT_SIZE = 5 * 1024 * 1024;
  try {
    const stat = statSync(outputFilePath(workspaceDir, pipelineId, stepId));
    if (stat.size > MAX_OUTPUT_SIZE) return null;
  } catch { return null; }

  try {
    const raw = readFileSync(outputFilePath(workspaceDir, pipelineId, stepId), "utf-8");
    return JSON.parse(raw) as StepOutput;
  } catch {
    return null;
  }
}

/** Validate step output against the declared schema. */
export function validateOutput(
  output: StepOutput,
  schema: OutputField[],
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!output || typeof output.data !== "object" || output.data === null) {
    return { valid: false, errors: ["Missing or invalid output.data object"] };
  }
  if (output.status !== "complete") {
    return { valid: false, errors: [`Output status is "${output.status}", expected "complete"`] };
  }

  for (const field of schema) {
    const value = output.data[field.name];
    if (value === undefined || value === null) {
      if (field.required) errors.push(`Missing required field: ${field.name}`);
      continue;
    }
    const actualType = Array.isArray(value) ? "array" : typeof value;
    if (actualType !== field.type) {
      errors.push(`Field ${field.name}: expected ${field.type}, got ${actualType}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Build a field-level summary of output data (for prompt injection, not raw JSON truncation). */
export function buildOutputSummary(output: StepOutput, schema: OutputField[]): string {
  const lines: string[] = [];
  for (const field of schema) {
    const value = output.data[field.name];
    if (value === undefined || value === null) {
      lines.push(`  ${field.name}: (missing)`);
    } else if (Array.isArray(value)) {
      lines.push(`  ${field.name}: array (${value.length} items)`);
    } else if (typeof value === "object") {
      const keys = Object.keys(value as Record<string, unknown>);
      lines.push(`  ${field.name}: object {${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""}}`);
    } else if (typeof value === "string" && (value as string).length > 80) {
      lines.push(`  ${field.name}: "${(value as string).slice(0, 77)}..."`);
    } else {
      lines.push(`  ${field.name}: ${JSON.stringify(value)}`);
    }
  }
  return lines.join("\n");
}

/**
 * Build output instructions appended to sub-agent task prompt.
 * Includes output path, required fields, and dependency data summaries.
 */
export function buildOutputInstructions(
  workspaceDir: string,
  pipelineId: string,
  step: PipelineStep,
  pipeline: PipelineState,
): string {
  const parts: string[] = [];

  parts.push("--- PIPELINE CONTEXT ---");
  parts.push(`Write your output to: .pipeline/${pipelineId}/${step.id}.output.json`);
  parts.push('Format: {"status":"complete","data":{...},"timestamp":"..."}');

  if (step.output.length > 0) {
    const fields = step.output.map(f => `${f.name} (${f.type}${f.required ? ", required" : ""})`);
    parts.push(`Required output fields: ${fields.join(", ")}`);
  }

  // Include dependency output summaries
  if (step.dependsOn.length > 0) {
    parts.push("");
    parts.push("Input from completed steps:");
    for (const depId of step.dependsOn) {
      const depStep = pipeline.definition.steps.find(s => s.id === depId);
      const depState = pipeline.steps[depId];
      if (depState?.outputSummary) {
        parts.push(`  Step "${depId}":`);
        parts.push(depState.outputSummary);
        parts.push(`  Full data at: .pipeline/${pipelineId}/${depId}.output.json`);
      } else if (depStep) {
        parts.push(`  Step "${depId}": (output available at .pipeline/${pipelineId}/${depId}.output.json)`);
      }
    }
  }

  return parts.join("\n");
}
