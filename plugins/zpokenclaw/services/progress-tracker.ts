/**
 * Progress tracker — tracks multiple concurrent tasks and renders
 * compact progress display for Telegram edit-in-place messages.
 *
 * Inspired by Claude Code's ProgressTracker in LocalAgentTask.tsx.
 * Supports the parallel-workers-with-synthesis pattern:
 *   - Multiple workers run concurrently
 *   - Single Telegram message is edited in-place with all workers' status
 *   - On completion, summary is sent with expandable details
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type WorkerStatus = "pending" | "running" | "done" | "failed";

export interface TrackedWorker {
  id: string;
  label: string;
  status: WorkerStatus;
  startedAt?: string;
  completedAt?: string;
  toolUseCount: number;
  lastActivity?: string;
  resultSummary?: string;
  error?: string;
}

export interface ProgressState {
  /** Telegram message ID being edited for progress */
  messageId: number | null;
  chatId: string | null;
  /** All tracked workers */
  workers: Record<string, TrackedWorker>;
  /** When tracking started */
  startedAt: string;
  /** Overall status */
  status: "active" | "complete" | "failed";
}

const PROGRESS_FILE = ".progress-tracker.json";

function progressPath(workspaceDir: string): string {
  return join(workspaceDir, PROGRESS_FILE);
}

export function readProgress(workspaceDir: string): ProgressState | null {
  const p = progressPath(workspaceDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8"));
  } catch {
    return null;
  }
}

function writeProgress(workspaceDir: string, state: ProgressState): void {
  const p = progressPath(workspaceDir);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  const { renameSync } = require("node:fs");
  renameSync(tmp, p);
}

/**
 * Start tracking a new set of parallel workers.
 */
export function startTracking(
  workspaceDir: string,
  workers: Array<{ id: string; label: string }>,
  chatId?: string,
  messageId?: number,
): ProgressState {
  const state: ProgressState = {
    messageId: messageId ?? null,
    chatId: chatId ?? null,
    workers: {},
    startedAt: new Date().toISOString(),
    status: "active",
  };

  for (const w of workers) {
    state.workers[w.id] = {
      id: w.id,
      label: w.label,
      status: "pending",
      toolUseCount: 0,
    };
  }

  writeProgress(workspaceDir, state);
  return state;
}

/**
 * Update a worker's status.
 */
export function updateWorker(
  workspaceDir: string,
  workerId: string,
  update: Partial<Pick<TrackedWorker, "status" | "toolUseCount" | "lastActivity" | "resultSummary" | "error">>,
): ProgressState | null {
  const state = readProgress(workspaceDir);
  if (!state || !state.workers[workerId]) return null;

  const worker = state.workers[workerId];
  if (update.status) {
    worker.status = update.status;
    if (update.status === "running" && !worker.startedAt) {
      worker.startedAt = new Date().toISOString();
    }
    if (update.status === "done" || update.status === "failed") {
      worker.completedAt = new Date().toISOString();
    }
  }
  if (update.toolUseCount !== undefined) worker.toolUseCount = update.toolUseCount;
  if (update.lastActivity) worker.lastActivity = update.lastActivity;
  if (update.resultSummary) worker.resultSummary = update.resultSummary;
  if (update.error) worker.error = update.error;

  // Check if all workers are complete
  const all = Object.values(state.workers);
  const allDone = all.every(w => w.status === "done" || w.status === "failed");
  if (allDone) {
    const anyFailed = all.some(w => w.status === "failed");
    state.status = anyFailed ? "failed" : "complete";
  }

  writeProgress(workspaceDir, state);
  return state;
}

/**
 * Render progress state as a compact Telegram message.
 */
export function renderProgress(state: ProgressState): string {
  const workers = Object.values(state.workers);
  const elapsed = Math.round((Date.now() - new Date(state.startedAt).getTime()) / 1000);
  const done = workers.filter(w => w.status === "done").length;
  const failed = workers.filter(w => w.status === "failed").length;
  const total = workers.length;

  const lines: string[] = [];

  if (state.status === "active") {
    lines.push(`Working on ${total} subtask${total > 1 ? "s" : ""} (${elapsed}s):`);
  } else {
    lines.push(`${state.status === "complete" ? "✅" : "⚠️"} ${done}/${total} complete (${elapsed}s):`);
  }

  const isLast = (i: number) => i === workers.length - 1;

  for (let i = 0; i < workers.length; i++) {
    const w = workers[i];
    const prefix = isLast(i) ? "└─" : "├─";
    const icon = {
      pending: "⬜",
      running: "⏳",
      done: "✅",
      failed: "❌",
    }[w.status];

    let detail = "";
    if (w.status === "running" && w.toolUseCount > 0) {
      detail = ` (${w.toolUseCount} tools)`;
    }
    if (w.status === "running" && w.lastActivity) {
      detail += ` — ${w.lastActivity}`;
    }
    if (w.status === "failed" && w.error) {
      detail = ` — ${w.error.slice(0, 40)}`;
    }
    if (w.status === "done" && w.completedAt && w.startedAt) {
      const dur = Math.round(
        (new Date(w.completedAt).getTime() - new Date(w.startedAt).getTime()) / 1000
      );
      detail = ` (${dur}s)`;
    }

    lines.push(`${prefix} ${icon} ${w.label}${detail}`);
  }

  if (state.status === "active") {
    lines.push("");
    lines.push("_Synthesizing when all complete..._");
  }

  return lines.join("\n");
}

/**
 * Clear tracking state.
 */
export function clearTracking(workspaceDir: string): void {
  const p = progressPath(workspaceDir);
  if (existsSync(p)) {
    const { unlinkSync } = require("node:fs");
    unlinkSync(p);
  }
}
