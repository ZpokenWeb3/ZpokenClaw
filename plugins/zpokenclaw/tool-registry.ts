/**
 * Tool registry — categorized index of all platform tools.
 * Used by tool_search for discovery and documentation.
 *
 * NOTE: OpenClaw's plugin SDK does not support per-turn tool filtering.
 * All registered tools are visible to the LLM every turn. This registry
 * provides structured discovery so agents (especially typed sub-agents)
 * know which tools to use for their role.
 *
 * When OpenClaw adds a tool filter hook, this registry will power it.
 */

export interface ToolEntry {
  name: string;
  plugin: string;
  category: string;
  summary: string;
  fullDescription: string;
  parameters: string;
}

const TOOL_REGISTRY: ToolEntry[] = [
  // ── Quality & Orchestration ────────────────────────────────
  { name: "task_eval", plugin: "zpokenclaw", category: "quality",
    summary: "Evaluate task output against criteria at phase boundaries",
    fullDescription: "Three-layer evaluation: structural phase checks, regex/keyword matching, and LLM-as-Judge. Call at every phase boundary (1=plan, 2=research, 3=execute, 4=validate, 6=commit). Returns PASS, FAIL (with reasons), or ESCALATE.",
    parameters: "phase (0-6), original_request (string, phase 1), criteria (Criterion[], phase 1), output_summary (string)" },
  { name: "task_clear", plugin: "zpokenclaw", category: "quality",
    summary: "Clear active evaluation state",
    fullDescription: "Manually clear the active task eval state. Use when abandoning a task or the loop isn't needed.",
    parameters: "(none)" },
  { name: "task_create", plugin: "zpokenclaw", category: "orchestration",
    summary: "Create a new concurrent task",
    fullDescription: "Create a new task in the multi-task registry. Each task has independent eval state, criteria, and phase tracking.",
    parameters: "task_id (string), description (string), criteria? (Criterion[])" },
  { name: "task_list", plugin: "zpokenclaw", category: "orchestration",
    summary: "List all tasks with status",
    fullDescription: "Show all tasks in the registry with their phase, status, and active session.",
    parameters: "(none)" },
  { name: "task_switch", plugin: "zpokenclaw", category: "orchestration",
    summary: "Switch active task for this session",
    fullDescription: "Change which task this session is working on. Eval hooks will use the switched task's state.",
    parameters: "task_id (string)" },
  { name: "agent_types", plugin: "zpokenclaw", category: "orchestration",
    summary: "List agent types for typed sub-agent spawning",
    fullDescription: "Shows available agent types (researcher, coder, ops, reviewer, writer) with their tool subsets and behavior rules. Use [type:ID] prefix when spawning sub-agents.",
    parameters: "(none)" },

  // ── Pipelines ──────────────────────────────────────────────
  { name: "pipeline_define", plugin: "zpokenclaw", category: "pipeline",
    summary: "Define an execution pipeline with steps and dependencies",
    fullDescription: "Declare a DAG of steps with dependencies, output schemas, and execution modes (subagent/self). The executor handles scheduling, parallel execution, and data collection.",
    parameters: "steps (PipelineStep[]), maxDurationSeconds? (number)" },
  { name: "pipeline_extend", plugin: "zpokenclaw", category: "pipeline",
    summary: "Add steps to a running pipeline",
    fullDescription: "Dynamically add new steps to an active pipeline. New steps can depend on existing ones.",
    parameters: "steps (PipelineStep[])" },
  { name: "pipeline_status", plugin: "zpokenclaw", category: "pipeline",
    summary: "Show pipeline execution state",
    fullDescription: "Step-by-step status, completion info, blocked steps, timing.",
    parameters: "(none)" },
  { name: "pipeline_abort", plugin: "zpokenclaw", category: "pipeline",
    summary: "Cancel the running pipeline",
    fullDescription: "Stops pipeline execution. Running sub-agents finish on their own but results aren't collected.",
    parameters: "(none)" },
  { name: "pipeline_checkpoint_resolve", plugin: "zpokenclaw", category: "pipeline",
    summary: "Resolve a pipeline checkpoint gate",
    fullDescription: "Approve or reject a checkpoint that's blocking pipeline progress.",
    parameters: "checkpoint_id (string), approved (boolean), reason? (string)" },

  // ── Infrastructure ─────────────────────────────────────────
  { name: "svc_require", plugin: "service-registry", category: "infrastructure",
    summary: "Ensure a service and its dependencies are running",
    fullDescription: "Start a managed service + dependency chain. Checks budget, waits for health probes.",
    parameters: "service_id (string), timeout_ms? (number)" },
  { name: "svc_status", plugin: "service-registry", category: "infrastructure",
    summary: "Show service health and status",
    fullDescription: "All managed services with health, resource usage, and last check time.",
    parameters: "service_id? (string)" },
  { name: "svc_budget", plugin: "service-registry", category: "infrastructure",
    summary: "Show resource budget allocation",
    fullDescription: "Total budget, current allocation, headroom for new services.",
    parameters: "(none)" },

  // ── Execution ──────────────────────────────────────────────
  { name: "sandbox_exec", plugin: "exec", category: "execution",
    summary: "Execute a command in a Docker sandbox",
    fullDescription: "Run shell commands in isolated Docker containers. Access modes: sandbox (isolated), host-ro (read-only workspace), host-rw (read-write). Options: network, run_as_root, timeout, env vars, custom mounts. Pre-installed: Node.js 22, Python 3.12, git, curl, jq, make, gcc.",
    parameters: "command (string), access_mode? (sandbox|host-ro|host-rw), network? (bool), run_as_root? (bool), timeout_seconds? (number), mounts? (string[]), env? (Record), working_dir? (string)" },

  // ── File Operations ────────────────────────────────────────
  { name: "file_read", plugin: "fs-tools", category: "files",
    summary: "Read file contents with optional line range",
    fullDescription: "Returns numbered lines. Supports offset and limit for large files. Path-gated to allowed directories.",
    parameters: "path (string), offset? (number), limit? (number)" },
  { name: "file_write", plugin: "fs-tools", category: "files",
    summary: "Write or create a file",
    fullDescription: "Creates file and parent directories. Overwrites existing content. Path-gated.",
    parameters: "path (string), content (string)" },
  { name: "file_edit", plugin: "fs-tools", category: "files",
    summary: "Find-and-replace edit in a file",
    fullDescription: "Exact text match replacement. Rejects ambiguous matches (multiple occurrences) unless replace_all=true. Path-gated.",
    parameters: "path (string), old_text (string), new_text (string), replace_all? (bool)" },
  { name: "file_list", plugin: "fs-tools", category: "files",
    summary: "List files with optional glob pattern",
    fullDescription: "Recursive directory listing. Skips node_modules, .git, hidden files. Supports glob patterns.",
    parameters: "path (string), pattern? (string), max_results? (number)" },
  { name: "file_search", plugin: "fs-tools", category: "files",
    summary: "Search file contents with regex",
    fullDescription: "Grep-style content search with regex patterns, glob file filters, case insensitive option.",
    parameters: "path (string), pattern (string), glob? (string), max_results? (number), case_insensitive? (bool)" },

  // ── Docker ─────────────────────────────────────────────────
  { name: "docker_ps", plugin: "docker-mgmt", category: "docker",
    summary: "List Docker containers",
    fullDescription: "Shows running containers. Use all=true for stopped containers too.",
    parameters: "all? (bool)" },
  { name: "docker_inspect", plugin: "docker-mgmt", category: "docker",
    summary: "Detailed container info + live stats",
    fullDescription: "State, config, ports, mounts, resource limits, CPU/MEM usage.",
    parameters: "container (string)" },
  { name: "docker_logs", plugin: "docker-mgmt", category: "docker",
    summary: "Container log output",
    fullDescription: "Last N lines of stdout+stderr combined.",
    parameters: "container (string), tail? (number)" },
  { name: "docker_run", plugin: "docker-mgmt", category: "docker",
    summary: "Create and start a container",
    fullDescription: "Run detached container. Auto-pulls image if missing. Supports ports, env, volumes, memory/CPU limits, network, restart policy.",
    parameters: "image (string), name? (string), ports? (string[]), env? (string[]), volumes? (string[]), memory? (string), cpus? (string), network? (string), command? (string), restart? (string)" },
  { name: "docker_stop", plugin: "docker-mgmt", category: "docker",
    summary: "Stop a running container",
    fullDescription: "Graceful stop (SIGTERM, then SIGKILL after timeout).",
    parameters: "container (string), timeout? (number)" },
  { name: "docker_start", plugin: "docker-mgmt", category: "docker",
    summary: "Start a stopped container",
    fullDescription: "Resume a previously stopped container.",
    parameters: "container (string)" },
  { name: "docker_rm", plugin: "docker-mgmt", category: "docker",
    summary: "Remove a container",
    fullDescription: "Remove stopped container. force=true stops and removes running container.",
    parameters: "container (string), force? (bool)" },
  { name: "docker_pull", plugin: "docker-mgmt", category: "docker",
    summary: "Pull a Docker image",
    fullDescription: "Download image from registry. Timeout: 5 minutes.",
    parameters: "image (string)" },

  // ── Git ────────────────────────────────────────────────────
  { name: "git_status", plugin: "git-tools", category: "git",
    summary: "Show working tree status and current branch",
    fullDescription: "Modified, staged, untracked files. Current branch name.",
    parameters: "path (string)" },
  { name: "git_diff", plugin: "git-tools", category: "git",
    summary: "Show changes in working tree or staged area",
    fullDescription: "Diff output. staged=true for staged changes. Can diff specific file.",
    parameters: "path (string), staged? (bool), file? (string)" },
  { name: "git_log", plugin: "git-tools", category: "git",
    summary: "Show recent commit history",
    fullDescription: "Last N commits with hash, message, author, time.",
    parameters: "path (string), count? (number), oneline? (bool)" },
  { name: "git_add", plugin: "git-tools", category: "git",
    summary: "Stage files for commit",
    fullDescription: "Add specific files to staging area. Requires explicit file paths (won't stage everything).",
    parameters: "path (string), files (string[])" },
  { name: "git_commit", plugin: "git-tools", category: "git",
    summary: "Create a commit with staged changes",
    fullDescription: "Commit with message. Stage files first with git_add. Never amends.",
    parameters: "path (string), message (string)" },
  { name: "git_branch", plugin: "git-tools", category: "git",
    summary: "List all branches",
    fullDescription: "Local and remote branches.",
    parameters: "path (string)" },
  { name: "git_checkout", plugin: "git-tools", category: "git",
    summary: "Switch branches or create new branch",
    fullDescription: "Checkout existing branch or create new one with create=true.",
    parameters: "path (string), target (string), create? (bool)" },
  { name: "git_clone", plugin: "git-tools", category: "git",
    summary: "Clone a repository",
    fullDescription: "Clone via HTTPS or SSH. Destination must be in allowed directories.",
    parameters: "url (string), dest (string)" },
  { name: "git_push", plugin: "git-tools", category: "git",
    summary: "Push commits to remote (never force-pushes)",
    fullDescription: "Push to remote. set_upstream=true for -u flag. No --force.",
    parameters: "path (string), remote? (string), branch? (string), set_upstream? (bool)" },
  { name: "git_pull", plugin: "git-tools", category: "git",
    summary: "Pull latest changes from remote",
    fullDescription: "Fetch + merge from tracking branch.",
    parameters: "path (string)" },

  // ── Web Search ─────────────────────────────────────────────
  { name: "oc_web_search", plugin: "web-search", category: "search",
    summary: "Search the web via SearXNG metasearch",
    fullDescription: "Quick mode: titles, URLs, snippets (~1s). Deep mode: crawls top results for full page content (~5-15s). Use deep for research, quick for fact-checking.",
    parameters: "query (string), mode? (quick|deep), num_results? (number)" },

  // ── Self-Extension ─────────────────────────────────────────
  { name: "plugin_scaffold", plugin: "plugin-scaffold", category: "meta",
    summary: "Generate new plugin boilerplate",
    fullDescription: "Creates plugin directory with index.ts, manifest, package.json, tool stubs, and optional service manifest. Local only — no auto-commit.",
    parameters: "id (string), name (string), description (string), tools? (ToolDef[]), services? (ServiceDef[])" },
];

const CATEGORIES: Record<string, string> = {
  quality: "Quality gates and evaluation",
  orchestration: "Task and agent management",
  pipeline: "Multi-step execution pipelines",
  infrastructure: "Service lifecycle and resource management",
  execution: "Sandboxed command execution",
  files: "File read/write/edit/search",
  docker: "Docker container management",
  git: "Git version control",
  search: "Web search and information retrieval",
  meta: "Platform self-extension",
};

export function searchTools(query: string): ToolEntry[] {
  const q = query.toLowerCase();

  // Search by category first
  if (CATEGORIES[q]) {
    return TOOL_REGISTRY.filter(t => t.category === q);
  }

  // Search by keyword in name, summary, category, plugin
  return TOOL_REGISTRY.filter(t =>
    t.name.includes(q) ||
    t.summary.toLowerCase().includes(q) ||
    t.category.includes(q) ||
    t.plugin.includes(q) ||
    t.fullDescription.toLowerCase().includes(q)
  );
}

export function getToolEntry(name: string): ToolEntry | undefined {
  return TOOL_REGISTRY.find(t => t.name === name);
}

export function listCategories(): Record<string, string> {
  return { ...CATEGORIES };
}

export function getAllTools(): ToolEntry[] {
  return [...TOOL_REGISTRY];
}
