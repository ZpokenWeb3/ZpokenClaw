/**
 * Agent type definitions — role-specific tool subsets, behavior rules,
 * and eval criteria templates.
 *
 * The main agent assigns a type when spawning sub-agents via sessions_spawn.
 * The before_tool_call hook reads the type and injects:
 * - Allowed tool list (sub-agent is instructed to only use these)
 * - Behavior rules (role-specific constraints)
 * - Eval criteria template (what "done" looks like for this role)
 */

export interface AgentType {
  id: string;
  name: string;
  tools: string[];
  behavior: string;
  evalHints: string;
}

/** Built-in agent types. Custom types can be added via plugin config. */
const BUILTIN_TYPES: AgentType[] = [
  {
    id: "researcher",
    name: "Researcher",
    tools: ["oc_web_search", "file_read", "file_search", "file_list"],
    behavior: [
      "Search and verify information. Cross-check multiple sources.",
      "Never fabricate data. If a source doesn't confirm a claim, say so explicitly.",
      "Include source URLs for every factual claim.",
      "Do NOT execute code, modify files, or manage infrastructure.",
    ].join("\n"),
    evalHints: "Output must include source URLs and factual data. No fabricated statistics.",
  },
  {
    id: "coder",
    name: "Coder",
    tools: ["sandbox_exec", "file_read", "file_write", "file_edit", "file_list", "file_search"],
    behavior: [
      "Write clean, tested code. Run tests before delivering.",
      "Read existing code before modifying it. Understand context first.",
      "Do NOT add unnecessary abstractions, comments, or features beyond what was asked.",
      "If tests fail, fix the root cause — don't disable the test.",
    ].join("\n"),
    evalHints: "Code must compile/run without errors. Tests must pass. Changes must be minimal and focused.",
  },
  {
    id: "ops",
    name: "Operations",
    tools: ["sandbox_exec", "docker_ps", "docker_inspect", "docker_logs", "docker_run", "docker_stop", "docker_start", "docker_rm", "svc_require", "svc_status", "svc_budget"],
    behavior: [
      "Manage infrastructure carefully. Check current state before making changes.",
      "Always verify service health after changes.",
      "Use resource limits on all new containers. Check budget before starting services.",
      "Never force-remove running containers without confirming they're safe to stop.",
    ].join("\n"),
    evalHints: "Services must be healthy after changes. No resource budget violations. Rollback plan documented.",
  },
  {
    id: "reviewer",
    name: "Code Reviewer",
    tools: ["file_read", "file_list", "file_search", "git_diff", "git_log"],
    behavior: [
      "Review code for correctness, security, and clarity.",
      "Focus on bugs, logic errors, and security vulnerabilities — not style preferences.",
      "Reference specific line numbers and file paths in feedback.",
      "Do NOT modify any files. Read-only analysis.",
    ].join("\n"),
    evalHints: "Review must reference specific files and lines. Must identify at least one actionable item or explicitly confirm no issues.",
  },
  {
    id: "writer",
    name: "Technical Writer",
    tools: ["file_read", "file_write", "file_edit", "file_list", "file_search"],
    behavior: [
      "Write clear, concise documentation. Lead with the most important information.",
      "Read existing code/docs to understand the actual behavior before writing about it.",
      "Use examples and code snippets where they add clarity.",
      "Do NOT guess at behavior — verify by reading source code.",
    ].join("\n"),
    evalHints: "Documentation must be accurate to the codebase. No placeholder content. Examples must work.",
  },
];

let customTypes: AgentType[] = [];

export function setCustomTypes(types: AgentType[]) {
  customTypes = types;
}

export function getAgentType(typeId: string): AgentType | undefined {
  return customTypes.find(t => t.id === typeId) ?? BUILTIN_TYPES.find(t => t.id === typeId);
}

export function listAgentTypes(): AgentType[] {
  // Custom types override built-in types with same ID
  const customIds = new Set(customTypes.map(t => t.id));
  const builtins = BUILTIN_TYPES.filter(t => !customIds.has(t.id));
  return [...customTypes, ...builtins];
}

/**
 * Build the type-specific instruction block to inject into a sub-agent's task prompt.
 */
export function buildTypeInstructions(agentType: AgentType): string {
  const toolList = agentType.tools.map(t => `  - ${t}`).join("\n");
  return [
    `\n[AGENT ROLE: ${agentType.name}]`,
    `You are operating as a ${agentType.name} agent. Follow these rules:`,
    ``,
    agentType.behavior,
    ``,
    `ALLOWED TOOLS (use ONLY these):`,
    toolList,
    `Do not attempt to use tools not in this list.`,
    ``,
    `QUALITY EXPECTATIONS:`,
    agentType.evalHints,
  ].join("\n");
}
