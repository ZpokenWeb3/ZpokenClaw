/**
 * Priority-based message queue for incoming requests during active tasks.
 *
 * Inspired by Claude Code's messageQueueManager.ts.
 * Three priority levels: now > next > later.
 *
 * - User Telegram messages during active task → "next"
 * - Daemon alerts / system notifications → "later"
 * - Explicit user override (e.g., /stop, /retry) → "now" (bypasses queue)
 *
 * Messages are drained at turn boundaries (not just task completion).
 * TTL: 30 minutes — expired items are auto-discarded.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type QueuePriority = "now" | "next" | "later";

export interface QueuedMessage {
  id: string;
  text: string;
  priority: QueuePriority;
  source: "telegram" | "daemon" | "system";
  timestamp: string;
  /** ISO timestamp after which this entry is discarded */
  expiresAt: string;
}

export interface MessageQueue {
  version: number;
  items: QueuedMessage[];
  lastDrained: string;
}

const QUEUE_FILE = "message-queue.json";
const TTL_MS = 30 * 60 * 1000; // 30 minutes

function queuePath(workspaceDir: string): string {
  return join(workspaceDir, QUEUE_FILE);
}

function genId(): string {
  return "mq_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function readQueue(workspaceDir: string): MessageQueue {
  const p = queuePath(workspaceDir);
  if (!existsSync(p)) {
    return { version: 1, items: [], lastDrained: new Date().toISOString() };
  }
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8")) as MessageQueue;
    // Prune expired items
    const now = Date.now();
    raw.items = raw.items.filter(i => new Date(i.expiresAt).getTime() > now);
    return raw;
  } catch {
    return { version: 1, items: [], lastDrained: new Date().toISOString() };
  }
}

function writeQueue(workspaceDir: string, queue: MessageQueue): void {
  const p = queuePath(workspaceDir);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(queue, null, 2), "utf-8");
  const { renameSync } = require("node:fs");
  renameSync(tmp, p);
}

/**
 * Enqueue a message for later processing.
 */
export function enqueue(
  workspaceDir: string,
  text: string,
  priority: QueuePriority = "next",
  source: "telegram" | "daemon" | "system" = "telegram",
): QueuedMessage {
  const queue = readQueue(workspaceDir);
  const msg: QueuedMessage = {
    id: genId(),
    text,
    priority,
    source,
    timestamp: new Date().toISOString(),
    expiresAt: new Date(Date.now() + TTL_MS).toISOString(),
  };
  queue.items.push(msg);
  writeQueue(workspaceDir, queue);
  return msg;
}

/**
 * Dequeue the highest-priority item. Returns null if queue is empty.
 * Priority order: now > next > later. FIFO within same priority.
 */
export function dequeue(workspaceDir: string): QueuedMessage | null {
  const queue = readQueue(workspaceDir);
  if (queue.items.length === 0) return null;

  // Sort by priority (now=0, next=1, later=2), then by timestamp
  const priorityOrder: Record<QueuePriority, number> = { now: 0, next: 1, later: 2 };
  queue.items.sort((a, b) => {
    const pd = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (pd !== 0) return pd;
    return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
  });

  const item = queue.items.shift()!;
  queue.lastDrained = new Date().toISOString();
  writeQueue(workspaceDir, queue);
  return item;
}

/**
 * Drain all items from the queue. Returns them sorted by priority.
 */
export function drainAll(workspaceDir: string): QueuedMessage[] {
  const queue = readQueue(workspaceDir);
  if (queue.items.length === 0) return [];

  const priorityOrder: Record<QueuePriority, number> = { now: 0, next: 1, later: 2 };
  const items = [...queue.items].sort((a, b) => {
    const pd = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (pd !== 0) return pd;
    return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
  });

  queue.items = [];
  queue.lastDrained = new Date().toISOString();
  writeQueue(workspaceDir, queue);
  return items;
}

/**
 * Get queue size and summary without draining.
 */
export function queueStatus(workspaceDir: string): {
  total: number;
  byPriority: Record<QueuePriority, number>;
  oldest: string | null;
} {
  const queue = readQueue(workspaceDir);
  const byPriority: Record<QueuePriority, number> = { now: 0, next: 0, later: 0 };
  for (const item of queue.items) {
    byPriority[item.priority]++;
  }
  return {
    total: queue.items.length,
    byPriority,
    oldest: queue.items.length > 0 ? queue.items[0].timestamp : null,
  };
}

/**
 * Format queue for display (slash commands).
 */
export function formatQueue(workspaceDir: string): string {
  const queue = readQueue(workspaceDir);
  if (queue.items.length === 0) {
    return "Message queue is empty.";
  }

  const priorityOrder: Record<QueuePriority, number> = { now: 0, next: 1, later: 2 };
  const sorted = [...queue.items].sort((a, b) => {
    const pd = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (pd !== 0) return pd;
    return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
  });

  const lines = [`**Queued Messages** (${sorted.length})\n`];
  const icons: Record<QueuePriority, string> = { now: "🔴", next: "🟡", later: "🔵" };

  for (const item of sorted) {
    const age = Math.round((Date.now() - new Date(item.timestamp).getTime()) / 60000);
    const short = item.text.length > 50 ? item.text.slice(0, 47) + "..." : item.text;
    lines.push(`${icons[item.priority]} [${item.priority}] "${short}" (${age}m ago)`);
  }

  return lines.join("\n");
}

/**
 * Check if a message looks like a new task request (not a quick question).
 * Used to decide whether to queue vs. answer as side conversation.
 */
export function looksLikeNewTask(text: string): boolean {
  const trimmed = text.trim();
  // Short messages and questions are side conversations, not tasks
  if (trimmed.length < 50) return false;
  if (trimmed.endsWith("?") && trimmed.length < 100) return false;
  // Command-like messages are not tasks
  if (trimmed.startsWith("/")) return false;
  // Approval/denial responses are not tasks
  if (/^(approve|deny|yes|no|ok|cancel|stop|skip|retry)\b/i.test(trimmed)) return false;
  return true;
}
