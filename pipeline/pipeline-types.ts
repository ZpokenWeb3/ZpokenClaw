/**
 * Pipeline types — data model for the execution pipeline layer (Phase E).
 *
 * A pipeline is a declared DAG of steps. Each step is either a sub-agent spawn
 * or a self-executed task. Steps declare dependencies and output schemas.
 * The executor advances the pipeline mechanically based on step completion.
 */

// ── Agent-provided (via pipeline_define) ──────────────────────────────

export interface OutputField {
  name: string;
  type: "string" | "number" | "boolean" | "array" | "object";
  required: boolean;
}

export interface PipelineStep {
  id: string;                     // unique within pipeline
  task: string;                   // full task prompt for the sub-agent or self
  dependsOn: string[];            // step IDs that must complete first
  mode: "subagent" | "self";      // spawn child or execute in parent context
  output: OutputField[];          // expected output structure
  timeout: number;                // seconds (default 300)
  retries: number;                // max retries on failure (default 1)
}

export interface PipelineDefinition {
  steps: PipelineStep[];
  maxDurationSeconds: number;     // pipeline-level timeout (default 1800 = 30 min)
}

// ── System-managed (execution state) ──────────────────────────────────

export type StepStatus =
  | "pending"       // waiting for dependencies
  | "spawning"      // before_tool_call tagged, spawn in flight
  | "running"       // sub-agent active or self-step assigned
  | "collecting"    // sub-agent ended ok, waiting for output file check
  | "complete"      // output validated
  | "failed"        // retries exhausted or pipeline aborted
  | "skipped";      // dependency failed, cannot run

export interface StepExecState {
  status: StepStatus;
  childSessionKey?: string;       // mapped via after_tool_call on spawn result
  startedAt?: string;
  completedAt?: string;
  retryCount: number;
  lastError?: string;
  outputValid?: boolean;
  outputSummary?: string;         // field-level summary for prompt injection
}

export interface PipelineState {
  id: string;                                    // UUID
  taskId: string;                                // links to eval-loop task
  definition: PipelineDefinition;                // immutable after creation
  steps: Record<string, StepExecState>;          // step ID → execution state
  status: "running" | "complete" | "failed" | "aborted";
  startedAt: string;
  completedAt?: string;
  failedStepId?: string;
  turnsWithoutSpawn: number;                     // for pipeline-specific stall detection
}

// ── Step output (written by sub-agents / parent) ──────────────────────

export interface StepOutput {
  status: "complete" | "error";
  data: Record<string, unknown>;
  error?: string;
  timestamp: string;
}
