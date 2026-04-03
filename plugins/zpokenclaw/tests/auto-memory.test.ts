/**
 * Tests for auto-memory extraction (Phase 2.5).
 * Run: node --import tsx --test tests/auto-memory.test.ts
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  extractTaskSummary,
  persistMemoryEntry,
  onTaskComplete,
} from "../services/auto-memory.js";
import type { TaskState } from "../state.js";

const TEST_DIR = join(import.meta.dirname ?? ".", ".test-memory-" + Date.now());

function makeState(overrides: Partial<TaskState> = {}): TaskState {
  const now = new Date();
  const thirtyMinAgo = new Date(now.getTime() - 30 * 60_000);
  return {
    active: true,
    ownerSessionKey: "test-session",
    originalRequest: "Research React vs Vue for the frontend migration",
    phase: 6,
    criteria: [
      { id: "c1", text: "Performance comparison with benchmarks", status: "pass" },
      { id: "c2", text: "Ecosystem and community size", status: "pass" },
      { id: "c3", text: "Migration effort estimate", status: "pending" },
    ],
    iterations: { phase1: 1, phase3: 2, phase6: 1 },
    maxIterations: 3,
    subagentResults: {},
    createdAt: thirtyMinAgo.toISOString(),
    lastEvalAt: now.toISOString(),
    judgeCircuit: { consecutiveFailures: 0, circuitOpen: false },
    pendingEscalations: [],
    lastActivityAt: now.toISOString(),
    consecutiveExecErrors: 0,
    ...overrides,
  };
}

before(() => {
  mkdirSync(TEST_DIR, { recursive: true });
});

after(() => {
  try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch {}
});

describe("extractTaskSummary()", () => {
  it("extracts basic task info", () => {
    const state = makeState();
    const entry = extractTaskSummary(state, TEST_DIR);

    assert.ok(entry.timestamp);
    assert.equal(entry.request, "Research React vs Vue for the frontend migration");
    assert.equal(entry.criteriaResults.length, 3);
    assert.equal(entry.pipelineUsed, false);
  });

  it("calculates duration correctly", () => {
    const state = makeState();
    const entry = extractTaskSummary(state, TEST_DIR);
    assert.equal(entry.duration, "30m");
  });

  it("detects pipeline usage", () => {
    const state = makeState({ pipelineId: "test-pipeline-123" });
    const entry = extractTaskSummary(state, TEST_DIR);
    assert.equal(entry.pipelineUsed, true);
  });

  it("extracts key findings from passed criteria", () => {
    const state = makeState();
    const entry = extractTaskSummary(state, TEST_DIR);
    assert.ok(entry.keyFindings);
    assert.equal(entry.keyFindings!.length, 2); // c1 and c2 passed
    assert.ok(entry.keyFindings!.includes("Performance comparison with benchmarks"));
    assert.ok(entry.keyFindings!.includes("Ecosystem and community size"));
  });

  it("maps criteria statuses correctly", () => {
    const state = makeState();
    const entry = extractTaskSummary(state, TEST_DIR);
    const byId = Object.fromEntries(entry.criteriaResults.map(c => [c.id, c]));
    assert.equal(byId.c1.status, "pass");
    assert.equal(byId.c2.status, "pass");
    assert.equal(byId.c3.status, "pending");
  });
});

describe("persistMemoryEntry()", () => {
  it("creates memory directory and daily file", () => {
    const entry = extractTaskSummary(makeState(), TEST_DIR);
    const filePath = persistMemoryEntry(TEST_DIR, entry);

    assert.ok(existsSync(filePath));
    const content = readFileSync(filePath, "utf-8");
    assert.ok(content.includes("# Task Memory"));
    assert.ok(content.includes("React vs Vue"));
    assert.ok(content.includes("PASS"));
    assert.ok(content.includes("30m"));
  });

  it("appends to existing daily file", () => {
    const entry1 = extractTaskSummary(makeState({ originalRequest: "First task" }), TEST_DIR);
    const path1 = persistMemoryEntry(TEST_DIR, entry1);

    const entry2 = extractTaskSummary(makeState({ originalRequest: "Second task" }), TEST_DIR);
    const path2 = persistMemoryEntry(TEST_DIR, entry2);

    assert.equal(path1, path2); // same daily file
    const content = readFileSync(path2, "utf-8");
    assert.ok(content.includes("First task"));
    assert.ok(content.includes("Second task"));
  });

  it("includes pipeline info when present", () => {
    const entry = extractTaskSummary(makeState({ pipelineId: "pip-123" }), TEST_DIR);
    const filePath = persistMemoryEntry(TEST_DIR, entry);
    const content = readFileSync(filePath, "utf-8");
    assert.ok(content.includes("Pipeline"));
  });
});

describe("onTaskComplete()", () => {
  it("does not throw on valid state", () => {
    const state = makeState();
    assert.doesNotThrow(() => onTaskComplete(TEST_DIR, state));
  });

  it("creates memory file", () => {
    const freshDir = join(TEST_DIR, "fresh-" + Date.now());
    mkdirSync(freshDir, { recursive: true });
    onTaskComplete(freshDir, makeState());

    const memDir = join(freshDir, "memory");
    assert.ok(existsSync(memDir));
  });
});
