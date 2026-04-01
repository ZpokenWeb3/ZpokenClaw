/**
 * Multi-task registry — manages concurrent tasks keyed by taskId.
 *
 * task-registry.json stores all tasks + session-to-task mapping.
 * Falls back to .task_state.json when task-registry.json doesn't exist
 * (backward compatibility with Phase A single-task mode).
 *
 * Advisory file locking via O_EXCL create on .lock file (10s stale timeout).
 */

import {
  readFileSync, writeFileSync, renameSync, unlinkSync,
  existsSync, openSync, closeSync, statSync,
} from "node:fs";
import { join } from "node:path";
import type { TaskState, Criterion } from "./state.js";

// ── Types ────────────────────────────────────────────────────────

export interface TaskEntry {
  taskId: string;
  state: TaskState;
  createdAt: string;
  completedAt?: string;
}

export interface TaskRegistry {
  version: number;
  tasks: Record<string, TaskEntry>;
  activeTaskBySession: Record<string, string>; // sessionKey → taskId
  lastUpdated: string;
}

const REGISTRY_FILE = "task-registry.json";
const LOCK_FILE = "task-registry.lock";
const LOCK_STALE_MS = 10000;

// ── Lock ─────────────────────────────────────────────────────────

function lockPath(workspaceDir: string): string {
  return join(workspaceDir, LOCK_FILE);
}

function acquireLock(workspaceDir: string): boolean {
  const lp = lockPath(workspaceDir);

  // Check for stale lock
  if (existsSync(lp)) {
    try {
      const st = statSync(lp);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lp);
      } else {
        return false;
      }
    } catch { /* ignore */ }
  }

  try {
    // O_EXCL + O_CREAT = atomic create-if-not-exists
    const fd = openSync(lp, "wx");
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function releaseLock(workspaceDir: string): void {
  try { unlinkSync(lockPath(workspaceDir)); } catch { /* ignore */ }
}

// ── Registry I/O ─────────────────────────────────────────────────

function registryPath(workspaceDir: string): string {
  return join(workspaceDir, REGISTRY_FILE);
}

export function registryExists(workspaceDir: string): boolean {
  return existsSync(registryPath(workspaceDir));
}

export function readRegistry(workspaceDir: string): TaskRegistry | null {
  const p = registryPath(workspaceDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as TaskRegistry;
  } catch {
    return null;
  }
}

export function writeRegistry(workspaceDir: string, registry: TaskRegistry): void {
  const p = registryPath(workspaceDir);
  const tmp = p + ".tmp";
  registry.lastUpdated = new Date().toISOString();
  writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf-8");
  renameSync(tmp, p);
}

function createEmptyRegistry(): TaskRegistry {
  return {
    version: 1,
    tasks: {},
    activeTaskBySession: {},
    lastUpdated: new Date().toISOString(),
  };
}

// ── Task operations (with locking) ──────────────────────────────

export function createTask(
  workspaceDir: string,
  taskId: string,
  originalRequest: string,
  criteria: Criterion[],
  maxIterations: number,
  ownerSessionKey: string,
): { ok: boolean; error?: string } {
  if (!acquireLock(workspaceDir)) {
    return { ok: false, error: "registry locked" };
  }

  try {
    let registry = readRegistry(workspaceDir) ?? createEmptyRegistry();

    if (registry.tasks[taskId]) {
      return { ok: false, error: `task "${taskId}" already exists` };
    }

    const now = new Date().toISOString();
    const state: TaskState = {
      active: true,
      ownerSessionKey,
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

    registry.tasks[taskId] = { taskId, state, createdAt: now };
    registry.activeTaskBySession[ownerSessionKey] = taskId;

    writeRegistry(workspaceDir, registry);
    return { ok: true };
  } finally {
    releaseLock(workspaceDir);
  }
}

export function listTasks(workspaceDir: string): TaskEntry[] {
  const registry = readRegistry(workspaceDir);
  if (!registry) return [];
  return Object.values(registry.tasks);
}

export function switchTask(
  workspaceDir: string,
  sessionKey: string,
  taskId: string,
): { ok: boolean; error?: string } {
  if (!acquireLock(workspaceDir)) {
    return { ok: false, error: "registry locked" };
  }

  try {
    const registry = readRegistry(workspaceDir);
    if (!registry) return { ok: false, error: "no registry" };
    if (!registry.tasks[taskId]) return { ok: false, error: `task "${taskId}" not found` };

    registry.activeTaskBySession[sessionKey] = taskId;
    writeRegistry(workspaceDir, registry);
    return { ok: true };
  } finally {
    releaseLock(workspaceDir);
  }
}

/**
 * Get the active task state for a session.
 * Used by the routing adapter in state.ts.
 */
export function getActiveTaskState(
  workspaceDir: string,
  sessionKey?: string,
): TaskState | null {
  const registry = readRegistry(workspaceDir);
  if (!registry || !sessionKey) return null;

  const taskId = registry.activeTaskBySession[sessionKey];
  if (!taskId) return null;

  const entry = registry.tasks[taskId];
  return entry?.state ?? null;
}

/**
 * Prune completed tasks older than maxAgeDays from the registry.
 * Returns count of pruned tasks.
 */
export function pruneCompletedTasks(workspaceDir: string, maxAgeDays: number = 7): number {
  if (!acquireLock(workspaceDir)) return 0;

  try {
    const registry = readRegistry(workspaceDir);
    if (!registry) return 0;

    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    let pruned = 0;

    for (const [taskId, entry] of Object.entries(registry.tasks)) {
      if (!entry.completedAt) continue;
      if (new Date(entry.completedAt).getTime() < cutoff) {
        delete registry.tasks[taskId];
        pruned++;
      }
    }

    if (pruned > 0) writeRegistry(workspaceDir, registry);
    return pruned;
  } finally {
    releaseLock(workspaceDir);
  }
}

/**
 * Write back the active task state for a session.
 * Used by the routing adapter in state.ts.
 */
export function setActiveTaskState(
  workspaceDir: string,
  sessionKey: string,
  state: TaskState,
): void {
  if (!acquireLock(workspaceDir)) return;

  try {
    const registry = readRegistry(workspaceDir);
    if (!registry) return;

    const taskId = registry.activeTaskBySession[sessionKey];
    if (!taskId || !registry.tasks[taskId]) return;

    registry.tasks[taskId].state = state;

    // Mark completed if task is no longer active
    if (!state.active && !registry.tasks[taskId].completedAt) {
      registry.tasks[taskId].completedAt = new Date().toISOString();
    }

    writeRegistry(workspaceDir, registry);
  } finally {
    releaseLock(workspaceDir);
  }
}
