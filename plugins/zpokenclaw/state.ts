/**
 * Task state persistence — session-scoped, reads/writes .task_state.json in workspace.
 *
 * v2 changes:
 * - ownerSessionKey: only the owning session can modify state
 * - lastBlocked: saved when message_sending replaces a message
 * - subagentResults: tracks sub-agent completion outcomes
 */

import { readFileSync, writeFileSync, unlinkSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  registryExists,
  getActiveTaskState,
  setActiveTaskState,
} from "./task-registry.js";

export interface Criterion {
  id: string;
  text: string;
  pattern?: string;
  keywords?: string[];
  required?: boolean;
  semantic?: boolean;
  status: "pending" | "pass" | "fail";
}

export interface BlockedMessage {
  content: string;
  reasons: string[];
  gate: string;
  timestamp: string;
}

export interface SubagentOutcome {
  childSessionKey: string;
  outcome: string;       // ok | error | timeout | killed | reset | deleted
  reason?: string;
  duration?: number;
  timestamp: string;
}

export interface JudgeCircuit {
  consecutiveFailures: number;
  circuitOpen: boolean;
  openedAt?: string;
  halfOpenAfter?: string;     // Try again after 5 min
}

export interface EscalationEntry {
  id: string;
  type: "judge_unreliable" | "subagent_failed" | "error_loop" | "service_down" | "task_stalled" | "task_interrupted" | "pipeline_step_failed" | "pipeline_timeout" | "pipeline_stalled";
  summary: string;
  timestamp: string;
  delivered: boolean;
}

export interface SubagentFailure {
  childSessionKey: string;
  outcome: string;
  reason?: string;
  retryCount: number;
  timestamp: string;
}

export interface TaskState {
  active: boolean;
  ownerSessionKey: string;
  originalRequest: string;
  phase: number;
  criteria: Criterion[];
  iterations: Record<string, number>;
  maxIterations: number;
  subagentResults: Record<string, SubagentOutcome>;
  createdAt: string;
  lastEvalAt: string | null;
  // Retry loop state
  lastEvalFailed?: boolean;
  lastEvalFailureReasons?: string[];
  lastEvalPhase?: number;
  // Blocked message recovery
  lastBlocked?: BlockedMessage;
  // Skip gate (set by /skip command, consumed once)
  skipGate?: boolean;
  // LLM judge verdict (Layer 3)
  lastJudgeVerdict?: {
    pass: boolean;
    results: Array<{ id: string; met: boolean; confidence: number; reason: string }>;
    failures: string[];
    timestamp: string;
    error?: string;
  };
  // Circuit breaker for judge failures (Gap #1)
  judgeCircuit: JudgeCircuit;
  // Escalation queue — delivered via message_sending hook (Gaps #1-4)
  pendingEscalations: EscalationEntry[];
  // Last sub-agent failure with retry tracking (Gap #2)
  lastSubagentFailure?: SubagentFailure;
  // Timestamp of last activity (for stall detection)
  lastActivityAt: string;
  // Timestamp of last turn completion (for session gap detection)
  lastTurnEndedAt?: string;
  // Interruption tracking — set when session aborts or long gap detected
  interruptedAt?: string;
  interruptedReason?: string;
  // Persistent exec error counter (survives turn resets, unlike turn-state)
  consecutiveExecErrors: number;
  lastExecErrorFingerprint?: string;
  // Active pipeline ID (Phase E — execution pipeline layer)
  pipelineId?: string;
}

const STATE_FILE = ".task_state.json";

function statePath(workspaceDir: string): string {
  return join(workspaceDir, STATE_FILE);
}

/** Backfill fields added in hardening phase (legacy state migration). */
function backfillState(state: TaskState): TaskState {
  if (!state.judgeCircuit) {
    state.judgeCircuit = { consecutiveFailures: 0, circuitOpen: false };
  }
  if (!state.pendingEscalations) {
    state.pendingEscalations = [];
  }
  if (!state.lastActivityAt) {
    state.lastActivityAt = state.lastEvalAt ?? state.createdAt ?? new Date().toISOString();
  }
  if (typeof state.consecutiveExecErrors !== "number") {
    state.consecutiveExecErrors = 0;
  }
  return state;
}

/**
 * Read task state. Routes through task-registry.json when it exists,
 * falls back to .task_state.json for single-task backward compat.
 *
 * The optional sessionKey parameter is used for multi-task routing.
 * Most callers don't have it — they get the single-task fallback.
 */
export function readState(workspaceDir: string, sessionKey?: string): TaskState | null {
  // Multi-task path: task-registry.json exists
  if (registryExists(workspaceDir) && sessionKey) {
    const state = getActiveTaskState(workspaceDir, sessionKey);
    return state ? backfillState(state) : null;
  }

  // Single-task path: .task_state.json (backward compat)
  const p = statePath(workspaceDir);
  if (!existsSync(p)) return null;
  try {
    const raw = readFileSync(p, "utf-8");
    const state = JSON.parse(raw) as TaskState;
    return backfillState(state);
  } catch {
    return null;
  }
}

/**
 * Write task state. Routes through task-registry when it exists.
 */
export function writeState(workspaceDir: string, state: TaskState, sessionKey?: string): void {
  // Multi-task path
  if (registryExists(workspaceDir) && sessionKey && state.ownerSessionKey) {
    setActiveTaskState(workspaceDir, state.ownerSessionKey, state);
    return;
  }

  // Single-task path
  const p = statePath(workspaceDir);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmp, p);
}

export function clearState(workspaceDir: string, sessionKey?: string): void {
  // Multi-task: mark task inactive (don't delete from registry)
  if (registryExists(workspaceDir) && sessionKey) {
    const state = getActiveTaskState(workspaceDir, sessionKey);
    if (state) {
      state.active = false;
      setActiveTaskState(workspaceDir, sessionKey, state);
    }
    return;
  }

  // Single-task
  const p = statePath(workspaceDir);
  if (existsSync(p)) {
    try { unlinkSync(p); } catch { /* ignore */ }
  }
}

/** Add an escalation entry to state. Caller must writeState() after. */
export function addEscalation(
  state: TaskState,
  type: EscalationEntry["type"],
  summary: string,
): void {
  const id = `${type}-${Date.now()}`;
  state.pendingEscalations.push({ id, type, summary, timestamp: new Date().toISOString(), delivered: false });
}

/** Touch lastActivityAt — call on any meaningful agent action. */
export function touchActivity(state: TaskState): void {
  state.lastActivityAt = new Date().toISOString();
}

/** Mark the end of a turn — used for session gap detection on next resume. */
export function markTurnEnded(state: TaskState): void {
  state.lastTurnEndedAt = new Date().toISOString();
}

/** Mark task as interrupted (abort, timeout, long gap). */
export function markInterrupted(state: TaskState, reason: string): void {
  state.interruptedAt = new Date().toISOString();
  state.interruptedReason = reason;
}

/** Clear interruption flag (after agent verifies state and resumes). */
export function clearInterruption(state: TaskState): void {
  state.interruptedAt = undefined;
  state.interruptedReason = undefined;
}

/** Record an exec error against persistent state. Returns new count. */
export function recordExecError(state: TaskState, fingerprint: string): number {
  if (state.lastExecErrorFingerprint === fingerprint) {
    state.consecutiveExecErrors++;
  } else {
    state.consecutiveExecErrors = 1;
    state.lastExecErrorFingerprint = fingerprint;
  }
  return state.consecutiveExecErrors;
}

/** Reset persistent exec error counter. */
export function clearExecErrors(state: TaskState): void {
  state.consecutiveExecErrors = 0;
  state.lastExecErrorFingerprint = undefined;
}

/**
 * Check if the given session is the owner of the active task state.
 * Returns true if no state exists (no restriction) or if session matches.
 */
export function isOwnerSession(workspaceDir: string, sessionKey?: string): boolean {
  if (!sessionKey) return true; // No session info = permissive (fallback)
  const state = readState(workspaceDir);
  if (!state || !state.active) return true; // No active state = no restriction
  if (!state.ownerSessionKey) return true; // Legacy state without owner
  return state.ownerSessionKey === sessionKey;
}

export function createInitialState(
  originalRequest: string,
  criteria: Criterion[],
  maxIterations: number,
  ownerSessionKey: string,
): TaskState {
  const now = new Date().toISOString();
  return {
    active: true,
    // v2.10: Guard against empty sessionKey. Empty string is falsy in JS,
    // causing isOwnerSession() to return true for ALL sessions (line 254:
    // `if (!state.ownerSessionKey) return true`). With a real key, only
    // the originating session is treated as owner.
    ownerSessionKey: ownerSessionKey || `session-${Date.now()}`,
    originalRequest,
    phase: 1,
    criteria: criteria.map(c => ({ ...c, status: "pending" as const })),
    iterations: {},
    maxIterations,
    subagentResults: {},
    createdAt: now,
    lastEvalAt: null,
    judgeCircuit: { consecutiveFailures: 0, circuitOpen: false },
    pendingEscalations: [],
    lastActivityAt: now,
    consecutiveExecErrors: 0,
  };
}
