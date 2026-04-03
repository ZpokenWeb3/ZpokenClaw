/**
 * Tests for pipeline condition evaluator.
 * Run: node --import tsx --test tests/pipeline-condition.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateCondition } from "../pipeline/pipeline-condition.js";
import type { StepCondition, StepOutput } from "../pipeline/pipeline-types.js";

function output(data: Record<string, unknown>): StepOutput {
  return { status: "complete", data, timestamp: new Date().toISOString() };
}

function cond(field: string, operator: StepCondition["operator"], value: unknown): StepCondition {
  return { stepId: "dep", field, operator, value };
}

describe("evaluateCondition()", () => {
  it("exists — true when field present", () => {
    assert.equal(evaluateCondition(output({ x: 1 }), cond("x", "exists", null)), true);
  });

  it("exists — false when field missing", () => {
    assert.equal(evaluateCondition(output({}), cond("x", "exists", null)), false);
  });

  it("exists — false when field is null", () => {
    assert.equal(evaluateCondition(output({ x: null }), cond("x", "exists", null)), false);
  });

  it("eq — strict equality", () => {
    assert.equal(evaluateCondition(output({ s: "ok" }), cond("s", "eq", "ok")), true);
    assert.equal(evaluateCondition(output({ s: "ok" }), cond("s", "eq", "fail")), false);
    assert.equal(evaluateCondition(output({ n: 5 }), cond("n", "eq", 5)), true);
    assert.equal(evaluateCondition(output({ b: true }), cond("b", "eq", true)), true);
  });

  it("neq — not equal", () => {
    assert.equal(evaluateCondition(output({ s: "ok" }), cond("s", "neq", "fail")), true);
    assert.equal(evaluateCondition(output({ s: "ok" }), cond("s", "neq", "ok")), false);
  });

  it("gt / lt / gte / lte — numeric comparisons", () => {
    assert.equal(evaluateCondition(output({ n: 10 }), cond("n", "gt", 5)), true);
    assert.equal(evaluateCondition(output({ n: 5 }), cond("n", "gt", 5)), false);
    assert.equal(evaluateCondition(output({ n: 3 }), cond("n", "lt", 5)), true);
    assert.equal(evaluateCondition(output({ n: 5 }), cond("n", "lt", 5)), false);
    assert.equal(evaluateCondition(output({ n: 5 }), cond("n", "gte", 5)), true);
    assert.equal(evaluateCondition(output({ n: 5 }), cond("n", "lte", 5)), true);
  });

  it("gt/lt return false for non-numeric fields", () => {
    assert.equal(evaluateCondition(output({ s: "abc" }), cond("s", "gt", 5)), false);
  });

  it("length_gt — string length", () => {
    assert.equal(evaluateCondition(output({ s: "hello" }), cond("s", "length_gt", 3)), true);
    assert.equal(evaluateCondition(output({ s: "hi" }), cond("s", "length_gt", 3)), false);
  });

  it("length_gt — array length", () => {
    assert.equal(evaluateCondition(output({ a: [1, 2, 3, 4] }), cond("a", "length_gt", 3)), true);
    assert.equal(evaluateCondition(output({ a: [1] }), cond("a", "length_gt", 3)), false);
  });

  it("length_lt — string and array", () => {
    assert.equal(evaluateCondition(output({ s: "hi" }), cond("s", "length_lt", 5)), true);
    assert.equal(evaluateCondition(output({ a: [1, 2] }), cond("a", "length_lt", 5)), true);
    assert.equal(evaluateCondition(output({ a: [1, 2, 3, 4, 5, 6] }), cond("a", "length_lt", 5)), false);
  });

  it("contains — string contains", () => {
    assert.equal(evaluateCondition(output({ s: "hello world" }), cond("s", "contains", "world")), true);
    assert.equal(evaluateCondition(output({ s: "hello" }), cond("s", "contains", "world")), false);
  });

  it("contains — array includes", () => {
    assert.equal(evaluateCondition(output({ a: ["x", "y", "z"] }), cond("a", "contains", "y")), true);
    assert.equal(evaluateCondition(output({ a: ["x", "y"] }), cond("a", "contains", "z")), false);
  });

  it("returns false for null output", () => {
    assert.equal(evaluateCondition(null as any, cond("x", "exists", null)), false);
  });

  it("returns false for output with no data", () => {
    assert.equal(evaluateCondition({ status: "complete", data: null as any, timestamp: "" }, cond("x", "exists", null)), false);
  });
});
