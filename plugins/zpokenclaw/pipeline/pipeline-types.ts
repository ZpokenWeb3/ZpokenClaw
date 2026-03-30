/**
 * Pipeline types — data model for the execution pipeline layer.
 *
 * Phase E: Static DAG with subagent/self steps.
 * Phase F: Dynamic graphs with conditions, checkpoints, and pipeline_extend.
 */

// ── Condition operators (Phase F) ─────────────────────────────────────

export type ConditionOp =
  | "exists"      // field is present and not null
  | "eq"          // field === value
  | "neq"         // field !== value
  | "gt"          // field > value (numbers)
  | "lt"          // field < value (numbers)
  | "gte"         // field >= value
  | "lte"         // field <= value
  | "length_gt"   // array/string length > value
  | "length_lt"   // array/string length < value
  | "contains";   // string includes value, or array includes value

export interface StepCondition {
  stepId: string;           // dependency step whose output to check
  field: string;            // output field name
  operator: ConditionOp;    // comparison operator
  value: unknown;           // comparison value
}

// ── Agent-provided (via pipeline_define / pipeline_extend) ────────────

export interface OutputField {
  name: string;
  type: "string" | "number" | "boolean" | "array" | "object";
  required: boolean;
}

export interface PipelineStep {
  id: string;                     // unique within pipeline
  task: string;                   // full task prompt (empty for checkpoints)
  dependsOn: string[];            // step IDs that must complete first
  mode: "subagent" | "self" | "checkpoint";  // Phase F: +checkpoint
  output: OutputField[];          // expected output structure
  timeout: number;                // seconds (default 300)
  retries: number;                // max retries on failure (default 1)
  condition?: StepCondition;      // Phase F: conditional execution
  routes?: Record<string, string[]>;  // Phase F: checkpoint routing map
}

export interface PipelineDefinition {
  steps: PipelineStep[];          // appendable via pipeline_extend
  maxDurationSeconds: number;     // pipeline-level timeout (default 3600)
  maxSteps: number;               // Phase F: configurable (default 12, max 30)
  maxConcurrent: number;          // Phase F: configurable (default 4, max 8)
}

// ── System-managed (execution state) ──────────────────────────────────

export type StepStatus =
  | "pending"              // waiting for dependencies
  | "spawning"             // before_tool_call tagged, spawn in flight
  | "running"              // sub-agent active or self-step assigned
  | "collecting"           // sub-agent ended ok, waiting for output file check
  | "complete"             // output validated
  | "failed"               // retries exhausted or pipeline aborted
  | "skipped"              // dependency failed, condition not met, or route not chosen
  | "checkpoint_waiting";  // Phase F: waiting for LLM decision

export interface StepExecState {
  status: StepStatus;
  childSessionKey?: string;       // mapped via after_tool_call on spawn result
  startedAt?: string;
  completedAt?: string;
  retryCount: number;
  lastError?: string;
  outputValid?: boolean;
  outputSummary?: string;         // field-level summary for prompt injection
  resolvedByRoute?: boolean;      // Phase F: set by checkpoint_resolve, uses depsResolved()
}

export interface PipelineState {
  id: string;                                    // UUID
  taskId: string;                                // links to eval-loop task
  definition: PipelineDefinition;                // appendable via pipeline_extend
  steps: Record<string, StepExecState>;          // step ID → execution state
  status: "running" | "complete" | "failed" | "aborted";
  startedAt: string;
  completedAt?: string;
  failedStepId?: string;
  turnsWithoutSpawn: number;                     // for pipeline-specific stall detection
  spawnRequestedStepIds?: string[];              // Phase F: spawn compliance tracking
}

// ── Step output (written by sub-agents / parent) ──────────────────────

export interface StepOutput {
  status: "complete" | "error";
  data: Record<string, unknown>;
  error?: string;
  timestamp: string;
}
