/**
 * Core evaluation engine — programmatic pattern matching against criteria.
 * No LLM calls. Pure logic.
 */

import type { Criterion } from "./state.js";

export interface EvalResult {
  verdict: "PASS" | "FAIL";
  results: Array<Criterion & { status: "pass" | "fail" }>;
  failures: string[];
  feedback: string;
}

/**
 * Evaluate output text against a list of criteria.
 * Uses regex patterns and keyword matching — no LLM involved.
 */
export function evaluate(output: string, criteria: Criterion[]): EvalResult {
  if (!criteria || criteria.length === 0) {
    return { verdict: "PASS", results: [], failures: [], feedback: "No criteria defined." };
  }

  const results = criteria.map(c => {
    const hasPattern = !!c.pattern;
    const hasKeywords = c.keywords && c.keywords.length > 0;

    let patternPass = false;
    let keywordPass = false;

    // Check regex pattern
    if (hasPattern) {
      try {
        patternPass = new RegExp(c.pattern!, "i").test(output);
      } catch {
        // Invalid regex — treat as not matched
      }
    }

    // Check keywords
    if (hasKeywords) {
      keywordPass = c.keywords!.every(k => output.toLowerCase().includes(k.toLowerCase()));
    }

    let pass = false;
    if (hasPattern && hasKeywords) {
      // When BOTH are defined, pattern is authoritative (checks data format).
      // Keywords alone are not sufficient — they only confirm topic presence.
      pass = patternPass;
    } else if (hasPattern) {
      pass = patternPass;
    } else if (hasKeywords) {
      pass = keywordPass;
    } else {
      // No pattern and no keywords — can't auto-evaluate, mark as pass
      // (the LLM must handle these via task_eval explicitly)
      pass = true;
    }

    return { ...c, status: (pass ? "pass" : "fail") as "pass" | "fail" };
  });

  const failures = results.filter(r => r.status === "fail" && r.required !== false);
  const verdict = failures.length === 0 ? "PASS" : "FAIL";

  return {
    verdict,
    results,
    failures: failures.map(f => f.text),
    feedback: failures.length > 0
      ? `Missing: ${failures.map(f => f.text).join("; ")}`
      : "All criteria met.",
  };
}

/**
 * Quick check: does output appear to address any of the criteria?
 * Used by message_sending hook for fast validation.
 */
export function quickCheck(output: string, criteria: Criterion[]): {
  likelyComplete: boolean;
  unmetCount: number;
} {
  const result = evaluate(output, criteria);
  return {
    likelyComplete: result.verdict === "PASS",
    unmetCount: result.failures.length,
  };
}
