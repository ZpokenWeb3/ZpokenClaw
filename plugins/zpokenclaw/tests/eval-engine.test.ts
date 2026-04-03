/**
 * Tests for the core evaluation engine — pattern/keyword matching.
 * Run: node --import tsx --test tests/eval-engine.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluate, quickCheck } from "../eval-engine.js";
import type { Criterion } from "../state.js";

function criterion(overrides: Partial<Criterion> & { id: string; text: string }): Criterion {
  return { status: "pending", ...overrides };
}

describe("evaluate()", () => {
  it("returns PASS with no criteria", () => {
    const result = evaluate("anything", []);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.results.length, 0);
  });

  it("passes when pattern matches", () => {
    const criteria = [criterion({ id: "c1", text: "Has numbers", pattern: "\\d+" })];
    const result = evaluate("found 42 items", criteria);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.results[0].status, "pass");
  });

  it("fails when pattern does not match", () => {
    const criteria = [criterion({ id: "c1", text: "Has numbers", pattern: "\\d+" })];
    const result = evaluate("no numbers here", criteria);
    assert.equal(result.verdict, "FAIL");
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0], "Has numbers");
  });

  it("passes when all keywords present", () => {
    const criteria = [criterion({
      id: "c1", text: "Mentions React and Vue",
      keywords: ["react", "vue"],
    })];
    const result = evaluate("React is faster but Vue is simpler", criteria);
    assert.equal(result.verdict, "PASS");
  });

  it("fails when some keywords missing", () => {
    const criteria = [criterion({
      id: "c1", text: "Mentions React and Vue",
      keywords: ["react", "vue"],
    })];
    const result = evaluate("React is great", criteria);
    assert.equal(result.verdict, "FAIL");
  });

  it("keyword matching is case-insensitive", () => {
    const criteria = [criterion({
      id: "c1", text: "Has REACT",
      keywords: ["REACT"],
    })];
    const result = evaluate("react hooks are useful", criteria);
    assert.equal(result.verdict, "PASS");
  });

  it("when both pattern and keywords present, pattern is authoritative", () => {
    const criteria = [criterion({
      id: "c1", text: "JSON with count",
      pattern: '"count":\\s*\\d+',
      keywords: ["count"],
    })];
    // Keywords match but pattern doesn't
    const result = evaluate("the count is 5", criteria);
    assert.equal(result.verdict, "FAIL");

    // Both match
    const result2 = evaluate('{"count": 5}', criteria);
    assert.equal(result2.verdict, "PASS");
  });

  it("criteria without pattern or keywords auto-pass", () => {
    const criteria = [criterion({ id: "c1", text: "Semantic quality" })];
    const result = evaluate("anything", criteria);
    assert.equal(result.verdict, "PASS");
  });

  it("non-required failures are warnings, not blocks", () => {
    const criteria = [
      criterion({ id: "c1", text: "Required thing", pattern: "required", required: true }),
      criterion({ id: "c2", text: "Optional thing", pattern: "optional", required: false }),
    ];
    const result = evaluate("this has required data", criteria);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.results[1].status, "fail"); // optional failed but didn't block
  });

  it("handles invalid regex gracefully", () => {
    const criteria = [criterion({ id: "c1", text: "Bad regex", pattern: "[invalid" })];
    const result = evaluate("anything", criteria);
    assert.equal(result.verdict, "FAIL"); // invalid regex = no match = fail
  });

  it("multiple criteria — all must pass for PASS", () => {
    const criteria = [
      criterion({ id: "c1", text: "Has A", keywords: ["alpha"] }),
      criterion({ id: "c2", text: "Has B", keywords: ["beta"] }),
      criterion({ id: "c3", text: "Has C", keywords: ["gamma"] }),
    ];
    const result = evaluate("alpha beta gamma", criteria);
    assert.equal(result.verdict, "PASS");

    const result2 = evaluate("alpha beta", criteria);
    assert.equal(result2.verdict, "FAIL");
    assert.equal(result2.failures.length, 1);
    assert.equal(result2.failures[0], "Has C");
  });
});

describe("quickCheck()", () => {
  it("returns likelyComplete=true when all criteria pass", () => {
    const criteria = [criterion({ id: "c1", text: "Has data", pattern: "\\d+" })];
    const result = quickCheck("found 42", criteria);
    assert.equal(result.likelyComplete, true);
    assert.equal(result.unmetCount, 0);
  });

  it("returns likelyComplete=false with unmet count", () => {
    const criteria = [
      criterion({ id: "c1", text: "A", keywords: ["alpha"] }),
      criterion({ id: "c2", text: "B", keywords: ["banana"] }),
    ];
    const result = quickCheck("alpha is here", criteria);
    assert.equal(result.likelyComplete, false);
    assert.equal(result.unmetCount, 1);
  });
});
