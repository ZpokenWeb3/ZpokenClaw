/**
 * Pipeline condition evaluator — pure, mechanical, no LLM.
 *
 * Evaluates step conditions against dependency output data.
 * Used by the executor to gate conditional steps before cascadeFailures().
 */

import type { StepCondition, StepOutput } from "./pipeline-types.js";

function getLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.length;
  return -1;
}

export function evaluateCondition(output: StepOutput, condition: StepCondition): boolean {
  if (!output || typeof output.data !== "object" || output.data === null) return false;

  const fieldValue = output.data[condition.field];

  switch (condition.operator) {
    case "exists":
      return fieldValue !== undefined && fieldValue !== null;
    case "eq":
      return fieldValue === condition.value;
    case "neq":
      return fieldValue !== condition.value;
    case "gt":
      return typeof fieldValue === "number" && fieldValue > (condition.value as number);
    case "lt":
      return typeof fieldValue === "number" && fieldValue < (condition.value as number);
    case "gte":
      return typeof fieldValue === "number" && fieldValue >= (condition.value as number);
    case "lte":
      return typeof fieldValue === "number" && fieldValue <= (condition.value as number);
    case "length_gt":
      return getLength(fieldValue) > (condition.value as number);
    case "length_lt": {
      const len = getLength(fieldValue);
      return len >= 0 && len < (condition.value as number);
    }
    case "contains":
      if (typeof fieldValue === "string") return fieldValue.includes(String(condition.value));
      if (Array.isArray(fieldValue)) return fieldValue.includes(condition.value);
      return false;
    default:
      return true;  // unknown operator → pass through
  }
}
