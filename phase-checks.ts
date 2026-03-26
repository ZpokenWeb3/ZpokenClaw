/**
 * Layer 1: Phase-specific auto-checks.
 * Hardcoded structural quality checks per phase.
 * These don't check final output data — they check whether the phase was done properly.
 */

import type { Criterion, TaskState } from "./state.js";

export interface PhaseCheckResult {
  pass: boolean;
  issues: string[];
}

/**
 * Phase 0 — CONTEXT SYNC
 * Did the agent reference loading workspace files?
 */
export function checkPhase0(output: string): PhaseCheckResult {
  const issues: string[] = [];

  const contextKeywords = ["tools.md", "memory.md", "workspace", "session", "loaded", "read", "checked"];
  const mentioned = contextKeywords.filter(k => output.toLowerCase().includes(k));

  if (mentioned.length < 2) {
    issues.push("Phase 0 output should reference loading workspace files (TOOLS.md, MEMORY.md, session history). Mentioned only: " + (mentioned.join(", ") || "none"));
  }

  return { pass: issues.length === 0, issues };
}

/**
 * Phase 1 — PLAN
 * Are criteria defined and measurable? Does the plan have concrete steps?
 */
export function checkPhase1(output: string, state: TaskState): PhaseCheckResult {
  const issues: string[] = [];

  // Check criteria exist
  if (!state.criteria || state.criteria.length === 0) {
    issues.push("No success criteria defined. Define criteria with pattern or keywords for measurable evaluation.");
    return { pass: false, issues };
  }

  // Check criteria quality — each should have pattern OR keywords OR semantic
  const weakCriteria = state.criteria.filter(c => !c.pattern && (!c.keywords || c.keywords.length === 0) && !c.semantic);
  if (weakCriteria.length > 0) {
    issues.push(
      `${weakCriteria.length} criteria lack pattern, keywords, and semantic flag (cannot be auto-evaluated): ${weakCriteria.map(c => `[${c.id}] ${c.text}`).join("; ")}. Add a regex pattern, keywords, or set semantic: true.`
    );
  }

  // Check plan has steps (look for numbered items or bullet points)
  const hasSteps = /(\d+[\.\)]\s|\*\s|-\s|step\s*\d)/i.test(output);
  if (!hasSteps && output.length > 0) {
    issues.push("Plan should contain concrete numbered steps. Break the task into specific actions.");
  }

  return { pass: issues.length === 0, issues };
}

/**
 * Phase 2 — RESEARCH
 * Does research cover the criteria topics? Are there acknowledged gaps?
 */
export function checkPhase2(output: string, state: TaskState): PhaseCheckResult {
  const issues: string[] = [];
  const outputLower = output.toLowerCase();

  if (!state.criteria || state.criteria.length === 0) {
    return { pass: true, issues: [] }; // No criteria to check against
  }

  // Check that research output references criterion topics
  const unreferenced = state.criteria.filter(c => {
    // Check if any keyword from the criterion appears in research output
    if (c.keywords && c.keywords.length > 0) {
      return !c.keywords.some(k => outputLower.includes(k.toLowerCase()));
    }
    // Fall back to checking criterion text words
    const words = c.text.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    return !words.some(w => outputLower.includes(w));
  });

  if (unreferenced.length > 0) {
    issues.push(
      `Research doesn't appear to cover: ${unreferenced.map(c => `[${c.id}] ${c.text}`).join("; ")}. Gather information relevant to these criteria.`
    );
  }

  return { pass: issues.length === 0, issues };
}

/**
 * Phase 3 — EXECUTE
 * Did tools/sub-agents return actual results (not just errors)?
 */
export function checkPhase3(output: string): PhaseCheckResult {
  const issues: string[] = [];
  const outputLower = output.toLowerCase();

  // Check for error indicators without actual results
  const errorPatterns = ["error:", "failed", "not found", "not available", "timed out", "exception"];
  const hasErrors = errorPatterns.some(p => outputLower.includes(p));
  const hasResults = /\d/.test(output) || output.length > 100;

  if (hasErrors && !hasResults) {
    issues.push("Execution produced errors without usable results. Address the errors or try an alternative approach.");
  }

  if (output.trim().length < 20) {
    issues.push("Execution output is too short. Did the tools actually run and return results?");
  }

  return { pass: issues.length === 0, issues };
}

/**
 * Phase 6 — COMMIT
 * Did the agent mention persisting knowledge and cleanup?
 */
export function checkPhase6(output: string): PhaseCheckResult {
  const issues: string[] = [];
  const outputLower = output.toLowerCase();

  const persistKeywords = ["memory", "logged", "updated", "wrote", "saved", "persisted", "committed"];
  const hasPersist = persistKeywords.some(k => outputLower.includes(k));

  if (!hasPersist) {
    issues.push("Phase 6 should include persisting knowledge to memory files. Mention what was logged/updated.");
  }

  return { pass: issues.length === 0, issues };
}

/**
 * Run the appropriate phase check.
 * Returns null for phases without auto-checks (Phase 4, 5).
 */
export function runPhaseCheck(phase: number, output: string, state: TaskState): PhaseCheckResult | null {
  switch (phase) {
    case 0: return checkPhase0(output);
    case 1: return checkPhase1(output, state);
    case 2: return checkPhase2(output, state);
    case 3: return checkPhase3(output);
    case 6: return checkPhase6(output);
    default: return null; // Phases 4, 5 — no auto-check (Layer 2 handles Phase 4)
  }
}
