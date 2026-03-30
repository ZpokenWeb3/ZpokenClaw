/**
 * Pipeline templates — reusable pipeline patterns.
 *
 * Templates define common multi-step workflows that the agent can
 * instantiate with task-specific parameters. Reduces planning overhead
 * and ensures consistent execution patterns.
 */

import type { PipelineStep } from "./pipeline-types.js";

export interface PipelineTemplate {
  id: string;
  name: string;
  description: string;
  parameters: string[];    // placeholder names like {{query}}, {{repo_path}}
  steps: PipelineStep[];
}

const BUILTIN_TEMPLATES: PipelineTemplate[] = [
  {
    id: "research-compare",
    name: "Research & Compare",
    description: "Parallel research on N topics, then comparison synthesis. Use for comparative analysis.",
    parameters: ["topic_a", "topic_b", "comparison_criteria"],
    steps: [
      {
        id: "research-a", task: "Research {{topic_a}} thoroughly. Include specific data, statistics, and source URLs.",
        dependsOn: [], mode: "subagent",
        output: [{ name: "findings", type: "string", required: true }, { name: "sources", type: "array", required: true }],
        timeout: 300, retries: 1,
      },
      {
        id: "research-b", task: "Research {{topic_b}} thoroughly. Include specific data, statistics, and source URLs.",
        dependsOn: [], mode: "subagent",
        output: [{ name: "findings", type: "string", required: true }, { name: "sources", type: "array", required: true }],
        timeout: 300, retries: 1,
      },
      {
        id: "compare", task: "Compare the research findings using these criteria: {{comparison_criteria}}. Reference both sources.",
        dependsOn: ["research-a", "research-b"], mode: "self",
        output: [{ name: "comparison", type: "string", required: true }],
        timeout: 300, retries: 1,
      },
    ],
  },
  {
    id: "code-review-fix",
    name: "Review Then Fix",
    description: "Code review followed by fix implementation if issues found. Checkpoint between review and fix.",
    parameters: ["file_path", "review_focus"],
    steps: [
      {
        id: "review", task: "[type:reviewer] Review {{file_path}} focusing on: {{review_focus}}",
        dependsOn: [], mode: "subagent",
        output: [{ name: "issues", type: "array", required: true }, { name: "severity", type: "string", required: true }],
        timeout: 300, retries: 1,
      },
      {
        id: "decide", task: "",
        dependsOn: ["review"], mode: "checkpoint",
        output: [], timeout: 0, retries: 0,
        routes: { "fix": ["fix-issues"], "skip": [] },
      },
      {
        id: "fix-issues", task: "[type:coder] Fix the issues found in review. Issues: (from review step output)",
        dependsOn: ["decide"], mode: "subagent",
        output: [{ name: "changes", type: "string", required: true }],
        timeout: 600, retries: 1,
        condition: { stepId: "review", field: "severity", operator: "neq", value: "none" },
      },
    ],
  },
  {
    id: "build-test-deploy",
    name: "Build, Test, Deploy",
    description: "Sequential build pipeline with test gate. Stops on test failure.",
    parameters: ["project_path", "test_command", "deploy_command"],
    steps: [
      {
        id: "build", task: "[type:coder] Build the project at {{project_path}}",
        dependsOn: [], mode: "subagent",
        output: [{ name: "build_output", type: "string", required: true }, { name: "success", type: "boolean", required: true }],
        timeout: 600, retries: 1,
      },
      {
        id: "test", task: "[type:coder] Run tests: {{test_command}}",
        dependsOn: ["build"], mode: "subagent",
        output: [{ name: "test_output", type: "string", required: true }, { name: "passed", type: "boolean", required: true }],
        timeout: 600, retries: 1,
        condition: { stepId: "build", field: "success", operator: "eq", value: true },
      },
      {
        id: "deploy-gate", task: "",
        dependsOn: ["test"], mode: "checkpoint",
        output: [], timeout: 0, retries: 0,
        routes: { "deploy": ["deploy"], "abort": [] },
        condition: { stepId: "test", field: "passed", operator: "eq", value: true },
      },
      {
        id: "deploy", task: "[type:ops] Deploy: {{deploy_command}}",
        dependsOn: ["deploy-gate"], mode: "subagent",
        output: [{ name: "deploy_result", type: "string", required: true }],
        timeout: 300, retries: 1,
      },
    ],
  },
];

let customTemplates: PipelineTemplate[] = [];

export function setCustomTemplates(templates: PipelineTemplate[]) {
  customTemplates = templates;
}

export function getTemplate(id: string): PipelineTemplate | undefined {
  return customTemplates.find(t => t.id === id) ?? BUILTIN_TEMPLATES.find(t => t.id === id);
}

export function listTemplates(): PipelineTemplate[] {
  const customIds = new Set(customTemplates.map(t => t.id));
  return [...customTemplates, ...BUILTIN_TEMPLATES.filter(t => !customIds.has(t.id))];
}

/**
 * Instantiate a template by replacing {{param}} placeholders in step tasks.
 */
export function instantiateTemplate(
  template: PipelineTemplate,
  params: Record<string, string>,
): PipelineStep[] {
  return template.steps.map(step => ({
    ...step,
    task: template.parameters.reduce(
      (t, p) => t.replaceAll(`{{${p}}}`, params[p] ?? `[MISSING: ${p}]`),
      step.task,
    ),
  }));
}
