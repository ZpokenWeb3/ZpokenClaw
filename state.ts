/**
 * Task state persistence — session-scoped, reads/writes .task_state.json in workspace.
 *
 * v2 changes:
 * - ownerSessionKey: only the owning session can modify state
 * - lastBlocked: saved when message_sending replaces a message
 * - subagentResults: tracks sub-agent completion outcomes
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";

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
}

const STATE_FILE = ".task_state.json";

function statePath(workspaceDir: string): string {
  return join(workspaceDir, STATE_FILE);
}

export function readState(workspaceDir: string): TaskState | null {
  const p = statePath(workspaceDir);
  if (!existsSync(p)) return null;
  try {
    const raw = readFileSync(p, "utf-8");
    return JSON.parse(raw) as TaskState;
  } catch {
    return null;
  }
}

export function writeState(workspaceDir: string, state: TaskState): void {
  const p = statePath(workspaceDir);
  writeFileSync(p, JSON.stringify(state, null, 2), "utf-8");
}

export function clearState(workspaceDir: string): void {
  const p = statePath(workspaceDir);
  if (existsSync(p)) {
    try { unlinkSync(p); } catch { /* ignore */ }
  }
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
  return {
    active: true,
    ownerSessionKey,
    originalRequest,
    phase: 1,
    criteria: criteria.map(c => ({ ...c, status: "pending" as const })),
    iterations: {},
    maxIterations,
    subagentResults: {},
    createdAt: new Date().toISOString(),
    lastEvalAt: null,
  };
}
