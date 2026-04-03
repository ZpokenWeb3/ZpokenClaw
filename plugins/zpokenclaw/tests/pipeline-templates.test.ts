/**
 * Tests for pipeline templates — listing, getting, instantiation.
 * Run: node --import tsx --test tests/pipeline-templates.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listTemplates, getTemplate, instantiateTemplate } from "../pipeline/pipeline-templates.js";

describe("listTemplates()", () => {
  it("returns built-in templates", () => {
    const templates = listTemplates();
    assert.ok(templates.length >= 3);
    const ids = templates.map(t => t.id);
    assert.ok(ids.includes("research-compare"));
    assert.ok(ids.includes("code-review-fix"));
    assert.ok(ids.includes("build-test-deploy"));
  });
});

describe("getTemplate()", () => {
  it("returns template by id", () => {
    const t = getTemplate("research-compare");
    assert.ok(t);
    assert.equal(t!.id, "research-compare");
    assert.ok(t!.steps.length > 0);
    assert.ok(t!.parameters.length > 0);
  });

  it("returns undefined for unknown id", () => {
    const t = getTemplate("nonexistent");
    assert.equal(t, undefined);
  });
});

describe("instantiateTemplate()", () => {
  it("replaces all parameter placeholders", () => {
    const template = getTemplate("research-compare")!;
    const steps = instantiateTemplate(template, {
      topic_a: "React",
      topic_b: "Vue",
      comparison_criteria: "performance, DX, ecosystem",
    });

    assert.equal(steps.length, template.steps.length);

    // First step should have "React" in the task
    assert.ok(steps[0].task.includes("React"));
    assert.ok(!steps[0].task.includes("{{"));

    // Second step should have "Vue"
    assert.ok(steps[1].task.includes("Vue"));
    assert.ok(!steps[1].task.includes("{{"));

    // Comparison step should have the criteria
    assert.ok(steps[2].task.includes("performance, DX, ecosystem"));
  });

  it("marks missing parameters with [MISSING: ...]", () => {
    const template = getTemplate("research-compare")!;
    const steps = instantiateTemplate(template, { topic_a: "React" });
    // topic_b not provided
    assert.ok(steps[1].task.includes("[MISSING: topic_b]"));
  });

  it("preserves step structure (deps, mode, output)", () => {
    const template = getTemplate("code-review-fix")!;
    const steps = instantiateTemplate(template, {
      file_path: "src/app.ts",
      review_focus: "security",
    });

    const checkpoint = steps.find(s => s.mode === "checkpoint");
    assert.ok(checkpoint);
    assert.ok(checkpoint!.routes);

    const conditional = steps.find(s => s.condition);
    assert.ok(conditional);
    assert.equal(conditional!.condition!.stepId, "review");
  });
});
