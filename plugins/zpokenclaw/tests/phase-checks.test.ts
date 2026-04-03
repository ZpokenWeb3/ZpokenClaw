/**
 * Tests for phase-specific structural checks.
 * Run: node --import tsx --test tests/phase-checks.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkPhase0, checkPhase1, checkPhase2, checkPhase3, checkPhase6, runPhaseCheck } from "../phase-checks.js";
import type { TaskState, Criterion } from "../state.js";

function makeState(criteria: Partial<Criterion>[] = []): TaskState {
  return {
    active: true,
    ownerSessionKey: "test",
    originalRequest: "test request",
    phase: 1,
    criteria: criteria.map((c, i) => ({
      id: c.id ?? `c${i}`,
      text: c.text ?? `criterion ${i}`,
      status: "pending" as const,
      ...c,
    })),
    iterations: {},
    maxIterations: 2,
    subagentResults: {},
    createdAt: new Date().toISOString(),
    lastEvalAt: null,
    judgeCircuit: { consecutiveFailures: 0, circuitOpen: false },
    pendingEscalations: [],
    lastActivityAt: new Date().toISOString(),
    consecutiveExecErrors: 0,
  };
}

describe("checkPhase0()", () => {
  it("passes when workspace/session keywords present", () => {
    const result = checkPhase0("Loaded workspace files and checked session history");
    assert.equal(result.pass, true);
  });

  it("fails when no context keywords mentioned", () => {
    const result = checkPhase0("Hello, I will start working now");
    assert.equal(result.pass, false);
    assert.ok(result.issues.length > 0);
  });
});

describe("checkPhase1()", () => {
  it("passes with good criteria and numbered steps", () => {
    const state = makeState([
      { id: "c1", text: "Has data", pattern: "\\d+" },
    ]);
    const result = checkPhase1("1. Research the topic\n2. Gather data\n3. Analyze", state);
    assert.equal(result.pass, true);
  });

  it("fails with no criteria", () => {
    const state = makeState([]);
    const result = checkPhase1("some plan", state);
    assert.equal(result.pass, false);
    assert.ok(result.issues.some(i => i.includes("No success criteria")));
  });

  it("warns about weak criteria (no pattern/keywords/semantic)", () => {
    const state = makeState([
      { id: "c1", text: "Vague criterion" },
    ]);
    const result = checkPhase1("1. Do something\n2. Do more", state);
    assert.equal(result.pass, false);
    assert.ok(result.issues.some(i => i.includes("lack pattern")));
  });

  it("warns when plan has no numbered steps", () => {
    const state = makeState([
      { id: "c1", text: "Has data", keywords: ["data"] },
    ]);
    const result = checkPhase1("I will do the thing without steps", state);
    assert.equal(result.pass, false);
    assert.ok(result.issues.some(i => i.includes("numbered steps")));
  });
});

describe("checkPhase2()", () => {
  it("passes when research covers criteria keywords", () => {
    const state = makeState([
      { id: "c1", text: "React performance", keywords: ["react"] },
    ]);
    const result = checkPhase2("Research shows React has virtual DOM", state);
    assert.equal(result.pass, true);
  });

  it("fails when criteria topics not covered", () => {
    const state = makeState([
      { id: "c1", text: "React performance", keywords: ["react"] },
      { id: "c2", text: "Vue ecosystem", keywords: ["vue"] },
    ]);
    const result = checkPhase2("Only talked about Angular", state);
    assert.equal(result.pass, false);
  });

  it("passes with empty criteria", () => {
    const state = makeState([]);
    const result = checkPhase2("anything", state);
    assert.equal(result.pass, true);
  });
});

describe("checkPhase3()", () => {
  it("passes with substantial output containing data", () => {
    const result = checkPhase3("Collected 42 data points from 3 sources. Results look good.");
    assert.equal(result.pass, true);
  });

  it("fails with only errors and no results", () => {
    const result = checkPhase3("Error: API not found. Failed to connect.");
    assert.equal(result.pass, false);
  });

  it("fails with very short output", () => {
    const result = checkPhase3("done");
    assert.equal(result.pass, false);
  });

  it("passes when errors exist alongside real results", () => {
    const result = checkPhase3("Error on source 1 but got 500 records from source 2 with detailed metrics");
    assert.equal(result.pass, true);
  });
});

describe("checkPhase6()", () => {
  it("passes when persistence keywords present", () => {
    const result = checkPhase6("Updated memory files and saved results to workspace");
    assert.equal(result.pass, true);
  });

  it("fails without persistence keywords", () => {
    const result = checkPhase6("Here are the results for the user");
    assert.equal(result.pass, false);
  });
});

describe("runPhaseCheck()", () => {
  it("returns null for phases without checks (4, 5)", () => {
    const state = makeState([]);
    assert.equal(runPhaseCheck(4, "output", state), null);
    assert.equal(runPhaseCheck(5, "output", state), null);
  });

  it("dispatches to correct phase check", () => {
    const state = makeState([{ id: "c1", text: "x", keywords: ["x"] }]);
    const r0 = runPhaseCheck(0, "loaded workspace and session", state);
    assert.ok(r0 !== null);
    assert.equal(r0!.pass, true);
  });
});
