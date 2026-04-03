/**
 * Module-level turn state — tracks per-turn context.
 * Reset at the start of each agent turn (before_prompt_build).
 * Single-user system, so globals are fine.
 *
 * v2 changes:
 * - sideConversation flag (skip Gate 3 for unrelated messages during active loop)
 * - capturedModel/capturedProvider (from llm_input hook, for sub-agent model injection)
 */

// ── Context-loading tool names ───────────────────────────────────────

/** Tools that count as "loading context" — if the agent called any of these,
 *  it demonstrated context awareness before responding. */
const CONTEXT_TOOLS = new Set([
  // Memory / workspace
  "memory_search", "memory_get", "memory_list",
  // File system
  "read_file", "find_file", "list_files", "search_files",
  // Web / external
  "web_search", "browser_navigate", "browser", "fetch_url",
  // Shell-based search (tracked separately in after_tool_call)
]);

// ── Progress tracking (for edit-in-place Telegram messages) ─────────

let _progressMessageId: number | null = null;
let _progressChatId: string | null = null;
let _progressUpdateCount = 0;
let _progressToolCount = 0;
let _progressLastActivity: string | null = null;
let _progressRecentActivities: string[] = [];

export function setProgressMessage(chatId: string, messageId: number): void {
  _progressChatId = chatId;
  _progressMessageId = messageId;
  _progressUpdateCount = 0;
}

export function getProgressMessage(): { chatId: string | null; messageId: number | null; updateCount: number } {
  return { chatId: _progressChatId, messageId: _progressMessageId, updateCount: _progressUpdateCount };
}

export function incrementProgressUpdate(): void {
  _progressUpdateCount++;
}

export function trackToolActivity(description: string): void {
  _progressToolCount++;
  _progressLastActivity = description;
  _progressRecentActivities.push(description);
  if (_progressRecentActivities.length > 5) _progressRecentActivities.shift();
}

export function getProgressSummary(): { toolCount: number; lastActivity: string | null; recentActivities: string[] } {
  return {
    toolCount: _progressToolCount,
    lastActivity: _progressLastActivity,
    recentActivities: [..._progressRecentActivities],
  };
}

// ── Per-turn flags (reset every turn) ───────────────────────────────

let _memorySearchCalled = false;
let _autoSearchDone = false;
let _autoSearchHadResults = false;
let _sideConversation = false;
let _contextToolsCalled = new Set<string>();
let _errorLoopBroken = false;
let _errorLoopCount = 0;
let _pendingPipelineStepId: string | null = null;  // Phase E: pipeline spawn mapping

// ── Persistent across turns (reset only explicitly) ─────────────────

/** Last captured model from llm_input hook */
let _capturedModel: string | null = null;
let _capturedProvider: string | null = null;

// ── Repetition detection: circular buffer ───────────────────────────

const MAX_HISTORY = 10;
const _recentMessages: string[] = [];
const _recentErrors: string[] = [];

/** Create a fingerprint from message content for similarity comparison */
function fingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/[#*_`~\[\]()>|-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

/** Simple similarity: ratio of shared words (Jaccard) */
function similarity(a: string, b: string): number {
  const wordsA = new Set(a.split(" ").filter(w => w.length > 3));
  const wordsB = new Set(b.split(" ").filter(w => w.length > 3));
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  const intersection = [...wordsA].filter(w => wordsB.has(w)).length;
  const union = new Set([...wordsA, ...wordsB]).size;
  return intersection / union;
}

// ── Per-turn reset/accessors ────────────────────────────────────────

export function resetTurnState(): void {
  _memorySearchCalled = false;
  _autoSearchDone = false;
  _autoSearchHadResults = false;
  _sideConversation = false;
  _contextToolsCalled = new Set();
  _errorLoopBroken = false;
  _errorLoopCount = 0;
  _pendingPipelineStepId = null;
  _progressMessageId = null;
  _progressChatId = null;
  _progressUpdateCount = 0;
  _progressToolCount = 0;
  _progressLastActivity = null;
  _progressRecentActivities = [];
}

export function markMemorySearchCalled(): void {
  _memorySearchCalled = true;
}

// ── Pipeline step tracking (Phase E) ────────────────────────────────
export function setPendingPipelineStepId(id: string): void { _pendingPipelineStepId = id; }
export function getPendingPipelineStepId(): string | null { return _pendingPipelineStepId; }
export function clearPendingPipelineStepId(): void { _pendingPipelineStepId = null; }

export function markAutoSearchDone(hadResults: boolean): void {
  _autoSearchDone = true;
  _autoSearchHadResults = hadResults;
}

export function markSideConversation(): void {
  _sideConversation = true;
}

export function isSideConversation(): boolean {
  return _sideConversation;
}

/**
 * Track a context-loading tool call.
 * Called from after_tool_call hook when the agent uses a tool that loads context.
 */
export function markContextToolCalled(toolName: string): void {
  _contextToolsCalled.add(toolName);
}

/**
 * Check if a tool name is a known context-loading tool.
 */
export function isContextTool(toolName: string): boolean {
  return CONTEXT_TOOLS.has(toolName);
}

/**
 * True if meaningful context was loaded by any means:
 * - Auto-search found results (not just ran — actually returned matches)
 * - Agent explicitly called memory_search
 * - Agent called any context-loading tool (read_file, web_search, etc.)
 * - Agent used exec with search-like commands (tracked as context tool)
 */
export function wasContextLoaded(): boolean {
  if (_memorySearchCalled) return true;
  if (_autoSearchHadResults) return true;
  if (_contextToolsCalled.size > 0) return true;
  return false;
}

/** Get summary of what context was loaded (for diagnostics) */
export function getContextSummary(): string {
  const sources: string[] = [];
  if (_autoSearchHadResults) sources.push("auto-search");
  if (_memorySearchCalled) sources.push("memory_search");
  for (const t of _contextToolsCalled) sources.push(t);
  return sources.length > 0 ? sources.join(", ") : "none";
}

// ── Model capture (from llm_input hook) ─────────────────────────────

export function setCapturedModel(model: string, provider: string): void {
  _capturedModel = model;
  _capturedProvider = provider;
}

export function getCapturedModel(): { model: string | null; provider: string | null } {
  return { model: _capturedModel, provider: _capturedProvider };
}

// ── Repetition detection ────────────────────────────────────────────

export function recordOutboundMessage(content: string): void {
  const fp = fingerprint(content);
  if (fp.length > 20) {
    _recentMessages.push(fp);
    if (_recentMessages.length > MAX_HISTORY) _recentMessages.shift();
  }
}

export function recordError(error: string): void {
  const fp = fingerprint(error);
  if (fp.length > 10) {
    _recentErrors.push(fp);
    if (_recentErrors.length > MAX_HISTORY) _recentErrors.shift();
  }
}

export function isRepetition(content: string): { repeated: boolean; count: number } {
  const fp = fingerprint(content);
  if (fp.length < 20) return { repeated: false, count: 0 };

  let count = 0;
  for (const prev of _recentMessages) {
    if (similarity(fp, prev) > 0.7) count++;
  }
  return { repeated: count >= 2, count };
}

export function isRepeatedError(error: string): { repeated: boolean; count: number } {
  const fp = fingerprint(error);
  if (fp.length < 10) return { repeated: false, count: 0 };

  let count = 0;
  for (const prev of _recentErrors) {
    if (similarity(fp, prev) > 0.8) count++;
  }
  return { repeated: count >= 2, count };
}

// ── Error loop breaker (set by after_tool_call, consumed by tool_result_persist + before_prompt_build) ──

export function markErrorLoopBroken(count: number): void {
  _errorLoopBroken = true;
  _errorLoopCount = count;
}

export function getErrorLoopBroken(): { broken: boolean; count: number } {
  return { broken: _errorLoopBroken, count: _errorLoopCount };
}
