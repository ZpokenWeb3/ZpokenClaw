/**
 * Module-level turn state — tracks per-turn context.
 * Reset at the start of each agent turn (before_prompt_build).
 * Single-user system, so globals are fine.
 *
 * v2 changes:
 * - sideConversation flag (skip Gate 3 for unrelated messages during active loop)
 * - capturedModel/capturedProvider (from llm_input hook, for sub-agent model injection)
 */

// ── Per-turn flags (reset every turn) ───────────────────────────────

let _memorySearchCalled = false;
let _autoSearchDone = false;
let _sideConversation = false;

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
  _sideConversation = false;
}

export function markMemorySearchCalled(): void {
  _memorySearchCalled = true;
}

export function markAutoSearchDone(): void {
  _autoSearchDone = true;
}

export function markSideConversation(): void {
  _sideConversation = true;
}

export function isSideConversation(): boolean {
  return _sideConversation;
}

/** True if context was loaded by any means */
export function wasContextLoaded(): boolean {
  return _memorySearchCalled || _autoSearchDone;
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
