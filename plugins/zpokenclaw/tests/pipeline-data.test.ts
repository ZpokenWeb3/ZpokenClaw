/**
 * Tests for pipeline data validation and output building.
 * Run: node --import tsx --test tests/pipeline-data.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateOutput, buildOutputSummary } from "../pipeline/pipeline-data.js";
import type { OutputField, StepOutput } from "../pipeline/pipeline-types.js";

function output(data: Record<string, unknown>, status: "complete" | "error" = "complete"): StepOutput {
  return { status, data, timestamp: new Date().toISOString() };
}

const schema: OutputField[] = [
  { name: "title", type: "string", required: true },
  { name: "count", type: "number", required: true },
  { name: "tags", type: "array", required: false },
];

describe("validateOutput()", () => {
  it("passes valid output", () => {
    const result = validateOutput(output({ title: "test", count: 5, tags: ["a"] }), schema);
    assert.equal(result.valid, true);
    assert.equal(result.errors.length, 0);
  });

  it("passes when optional fields are missing", () => {
    const result = validateOutput(output({ title: "test", count: 5 }), schema);
    assert.equal(result.valid, true);
  });

  it("fails when required fields are missing", () => {
    const result = validateOutput(output({ title: "test" }), schema);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes("count")));
  });

  it("fails on type mismatch", () => {
    const result = validateOutput(output({ title: 123, count: 5 }), schema);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes("title") && e.includes("string")));
  });

  it("fails on non-complete status", () => {
    const result = validateOutput(output({ title: "test", count: 5 }, "error"), schema);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.includes("error")));
  });

  it("fails on null/missing data", () => {
    const result = validateOutput({ status: "complete", data: null as any, timestamp: "" }, schema);
    assert.equal(result.valid, false);
  });

  it("correctly identifies array type", () => {
    const arrSchema: OutputField[] = [{ name: "items", type: "array", required: true }];
    assert.equal(validateOutput(output({ items: [1, 2] }), arrSchema).valid, true);
    assert.equal(validateOutput(output({ items: "not-array" }), arrSchema).valid, false);
  });

  it("passes with empty schema", () => {
    const result = validateOutput(output({ anything: true }), []);
    assert.equal(result.valid, true);
  });
});

describe("buildOutputSummary()", () => {
  it("summarizes string fields", () => {
    const summary = buildOutputSummary(output({ title: "hello" }), schema);
    assert.ok(summary.includes("title"));
    assert.ok(summary.includes("hello"));
  });

  it("summarizes array with count", () => {
    const summary = buildOutputSummary(output({ tags: [1, 2, 3] }), [
      { name: "tags", type: "array", required: false },
    ]);
    assert.ok(summary.includes("3 items"));
  });

  it("truncates long strings", () => {
    const longStr = "x".repeat(200);
    const summary = buildOutputSummary(output({ title: longStr }), [
      { name: "title", type: "string", required: true },
    ]);
    assert.ok(summary.includes("..."));
    assert.ok(summary.length < 200);
  });

  it("shows missing for null fields", () => {
    const summary = buildOutputSummary(output({}), schema);
    assert.ok(summary.includes("(missing)"));
  });
});
