/**
 * Tests for pipeline executor — topological sort and dependency resolution.
 * Run: node --import tsx --test tests/pipeline-executor.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveStartOrder, DependencyCycleError } from "../pipeline/pipeline-executor.js";

describe("resolveStartOrder()", () => {
  it("handles single item with no deps", () => {
    const order = resolveStartOrder([{ id: "a", dependsOn: [] }]);
    assert.deepEqual(order, ["a"]);
  });

  it("resolves linear chain", () => {
    const order = resolveStartOrder([
      { id: "c", dependsOn: ["b"] },
      { id: "b", dependsOn: ["a"] },
      { id: "a", dependsOn: [] },
    ]);
    assert.equal(order.indexOf("a"), 0);
    assert.ok(order.indexOf("b") < order.indexOf("c"));
  });

  it("resolves diamond dependency", () => {
    const order = resolveStartOrder([
      { id: "d", dependsOn: ["b", "c"] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: ["a"] },
      { id: "a", dependsOn: [] },
    ]);
    assert.equal(order[0], "a");
    assert.equal(order[order.length - 1], "d");
    assert.ok(order.indexOf("b") > order.indexOf("a"));
    assert.ok(order.indexOf("c") > order.indexOf("a"));
  });

  it("resolves parallel roots", () => {
    const order = resolveStartOrder([
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
      { id: "c", dependsOn: ["a", "b"] },
    ]);
    assert.equal(order.length, 3);
    assert.equal(order[order.length - 1], "c");
  });

  it("throws DependencyCycleError on direct cycle", () => {
    assert.throws(
      () => resolveStartOrder([
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["a"] },
      ]),
      DependencyCycleError,
    );
  });

  it("throws DependencyCycleError on indirect cycle", () => {
    assert.throws(
      () => resolveStartOrder([
        { id: "a", dependsOn: ["c"] },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["b"] },
      ]),
      DependencyCycleError,
    );
  });

  it("throws on unknown dependency", () => {
    assert.throws(
      () => resolveStartOrder([
        { id: "a", dependsOn: ["nonexistent"] },
      ]),
      /unknown step "nonexistent"/,
    );
  });

  it("handles complex DAG with 6 nodes", () => {
    const order = resolveStartOrder([
      { id: "f", dependsOn: ["d", "e"] },
      { id: "e", dependsOn: ["b", "c"] },
      { id: "d", dependsOn: ["b"] },
      { id: "c", dependsOn: ["a"] },
      { id: "b", dependsOn: ["a"] },
      { id: "a", dependsOn: [] },
    ]);
    assert.equal(order.length, 6);
    assert.equal(order[0], "a");
    assert.equal(order[order.length - 1], "f");
    // All deps come before their dependents
    for (const item of [
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: ["a"] },
      { id: "d", dependsOn: ["b"] },
      { id: "e", dependsOn: ["b", "c"] },
      { id: "f", dependsOn: ["d", "e"] },
    ]) {
      for (const dep of item.dependsOn) {
        assert.ok(
          order.indexOf(dep) < order.indexOf(item.id),
          `${dep} should come before ${item.id}`,
        );
      }
    }
  });
});
