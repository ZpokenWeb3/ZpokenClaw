/**
 * Auto-memory extraction — Phase 2.5
 *
 * On task completion, extracts key learnings and persists to memory files.
 * No LLM calls — mechanical extraction from task state + criteria + session data.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskState } from "../state.js";
import { openSessionDb, getSessionMessages } from "./session-store.js";
import { readPipelineState } from "../pipeline/pipeline-state.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MemoryEntry {
  timestamp: string;
  request: string;
  duration: string;        // "12m" or "2h 5m"
  criteriaResults: Array<{ id: string; text: string; status: "pass" | "fail" | "pending" }>;
  pipelineUsed: boolean;
  pipelineSteps?: number;
  toolsUsed?: string[];    // unique tool names from session
  keyFindings?: string[];  // extracted from criteria text that passed
}

// ---------------------------------------------------------------------------
// Duration formatting
// ---------------------------------------------------------------------------

function formatDuration(startIso: string, endIso: string | null): string {
  if (!endIso) return "unknown";
  const startMs = new Date(startIso).getTime();
  const endMs = new Date(endIso).getTime();
  if (isNaN(startMs) || isNaN(endMs)) return "unknown";

  const diffMs = Math.max(0, endMs - startMs);
  const totalMinutes = Math.round(diffMs / 60_000);

  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

// ---------------------------------------------------------------------------
// Tool extraction from session messages
// ---------------------------------------------------------------------------

/**
 * Scan recent session messages for tool call names.
 * Looks for toolName fields in messages (assistant tool_use messages
 * are stored with toolName set by session-store).
 */
function extractToolsFromSession(workspaceDir: string, sessionKey: string): string[] {
  let db: ReturnType<typeof openSessionDb> = null;
  try {
    db = openSessionDb(workspaceDir);
    if (!db) return [];

    const messages = getSessionMessages(db, sessionKey, 500);
    const toolNames = new Set<string>();

    for (const msg of messages) {
      if (msg.toolName) {
        toolNames.add(msg.toolName);
      }
      // Also scan assistant message content for tool_use patterns
      // (in case toolName wasn't set but content includes tool call info)
      if (msg.role === "assistant" && msg.content) {
        const toolUsePattern = /\btool[_\s]*(?:use|call)[:\s]+["']?(\w+)["']?/gi;
        let match: RegExpExecArray | null;
        while ((match = toolUsePattern.exec(msg.content)) !== null) {
          toolNames.add(match[1]);
        }
      }
    }

    return [...toolNames].sort();
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Key findings extraction
// ---------------------------------------------------------------------------

/**
 * Extract key findings from criteria that passed.
 * Uses the criteria text itself as the "finding" — these represent
 * verified accomplishments.
 */
function extractKeyFindings(criteria: TaskState["criteria"]): string[] {
  return criteria
    .filter(c => c.status === "pass")
    .map(c => c.text);
}

// ---------------------------------------------------------------------------
// Pipeline info
// ---------------------------------------------------------------------------

function getPipelineStepCount(workspaceDir: string, pipelineId: string | undefined): number | undefined {
  if (!pipelineId) return undefined;
  try {
    const pipeline = readPipelineState(workspaceDir, pipelineId);
    if (!pipeline) return undefined;
    return Object.keys(pipeline.steps).length;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

/**
 * Extract a structured summary from completed task state.
 */
export function extractTaskSummary(state: TaskState, workspaceDir: string): MemoryEntry {
  const now = new Date().toISOString();

  const criteriaResults = state.criteria.map(c => ({
    id: c.id,
    text: c.text,
    status: c.status,
  }));

  const pipelineUsed = !!state.pipelineId;
  const pipelineSteps = getPipelineStepCount(workspaceDir, state.pipelineId);

  // Attempt to extract tools from session store
  const toolsUsed = extractToolsFromSession(workspaceDir, state.ownerSessionKey);

  const keyFindings = extractKeyFindings(state.criteria);

  return {
    timestamp: now,
    request: state.originalRequest,
    duration: formatDuration(state.createdAt, state.lastEvalAt),
    criteriaResults,
    pipelineUsed,
    pipelineSteps: pipelineSteps,
    toolsUsed: toolsUsed.length > 0 ? toolsUsed : undefined,
    keyFindings: keyFindings.length > 0 ? keyFindings : undefined,
  };
}

/**
 * Format a MemoryEntry as a markdown block suitable for appending to a daily file.
 */
function formatEntryAsMarkdown(entry: MemoryEntry): string {
  const lines: string[] = [];

  // Timestamp header
  const timeStr = entry.timestamp.replace("T", " ").replace(/\.\d+Z$/, "Z");
  lines.push(`### ${timeStr}`);
  lines.push("");

  // Request
  lines.push(`**Task**: ${entry.request}`);
  lines.push("");

  // Duration
  lines.push(`**Duration**: ${entry.duration}`);
  lines.push("");

  // Criteria results
  lines.push("**Criteria**:");
  for (const c of entry.criteriaResults) {
    const icon = c.status === "pass" ? "PASS" : c.status === "fail" ? "FAIL" : "PENDING";
    lines.push(`- [${icon}] \`${c.id}\`: ${c.text}`);
  }
  lines.push("");

  // Pipeline
  if (entry.pipelineUsed) {
    const stepInfo = entry.pipelineSteps != null ? ` (${entry.pipelineSteps} steps)` : "";
    lines.push(`**Pipeline**: yes${stepInfo}`);
    lines.push("");
  }

  // Tools
  if (entry.toolsUsed && entry.toolsUsed.length > 0) {
    lines.push(`**Tools used**: ${entry.toolsUsed.join(", ")}`);
    lines.push("");
  }

  // Key findings
  if (entry.keyFindings && entry.keyFindings.length > 0) {
    lines.push("**Key findings**:");
    for (const finding of entry.keyFindings) {
      lines.push(`- ${finding}`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");

  return lines.join("\n");
}

/**
 * Write the entry to the daily memory file (memory/YYYY-MM-DD.md).
 * Appends to existing daily file or creates a new one.
 * Returns the file path written to.
 */
export function persistMemoryEntry(workspaceDir: string, entry: MemoryEntry): string {
  const memoryDir = join(workspaceDir, "memory");
  if (!existsSync(memoryDir)) {
    mkdirSync(memoryDir, { recursive: true });
  }

  // Daily file: YYYY-MM-DD.md based on entry timestamp
  const date = entry.timestamp.slice(0, 10); // "2026-04-03"
  const filePath = join(memoryDir, `${date}.md`);

  const markdown = formatEntryAsMarkdown(entry);

  if (existsSync(filePath)) {
    // Append to existing daily file
    appendFileSync(filePath, "\n" + markdown, "utf-8");
  } else {
    // Create new daily file with header
    const header = `# Task Memory — ${date}\n\n`;
    writeFileSync(filePath, header + markdown, "utf-8");
  }

  return filePath;
}

/**
 * Main entry point — called when a task completes.
 * Extracts summary from task state and persists to memory.
 */
export function onTaskComplete(workspaceDir: string, state: TaskState): void {
  try {
    const entry = extractTaskSummary(state, workspaceDir);
    const filePath = persistMemoryEntry(workspaceDir, entry);

    const passCount = entry.criteriaResults.filter(c => c.status === "pass").length;
    const totalCount = entry.criteriaResults.length;
    console.log(
      `[auto-memory] Saved task summary to ${filePath} ` +
      `(${passCount}/${totalCount} criteria passed, duration: ${entry.duration})`,
    );
  } catch (err) {
    // Non-critical — never let memory persistence break task completion
    console.warn(`[auto-memory] Failed to save task summary: ${String(err)}`);
  }
}
