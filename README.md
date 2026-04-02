# ZpokenClaw

**Autonomous agent platform for [OpenClaw](https://openclaw.ai).** Quality gates, sandboxed execution, file management, Docker orchestration, git operations, web search, and self-extension — everything an AI agent needs to operate autonomously with safety guardrails.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenClaw Plugin](https://img.shields.io/badge/OpenClaw-plugin--system-orange)](https://openclaw.ai)

## Plugins

Each plugin is independently installable. Copy the plugin directory to `~/.openclaw/extensions/` and enable in `openclaw.json`.

| Plugin | Tools | Purpose |
|--------|-------|---------|
| **[zpokenclaw](plugins/zpokenclaw/)** | `task_eval`, `task_clear`, `task_create`, `task_list`, `task_switch`, `pipeline_define`, `pipeline_status`, `pipeline_abort`, `pipeline_extend`, `pipeline_checkpoint_resolve` | Quality gates — three-layer evaluation (structural, pattern, LLM-as-Judge), eval loops, pipelines, multi-task |
| **[service-registry](plugins/service-registry/)** | `svc_require`, `svc_status`, `svc_budget` | Docker service lifecycle — health probes, dependency ordering, resource budget, auto-restart |
| **[exec](plugins/exec/)** | `sandbox_exec` | Sandboxed command execution — Docker containers with configurable filesystem access, network, resource limits |
| **[fs-tools](plugins/fs-tools/)** | `file_read`, `file_write`, `file_edit`, `file_list`, `file_search` | Native file operations with path security gates |
| **[docker-mgmt](plugins/docker-mgmt/)** | `docker_ps`, `docker_inspect`, `docker_logs`, `docker_run`, `docker_start`, `docker_stop`, `docker_rm`, `docker_pull` | Arbitrary Docker container management |
| **[git-tools](plugins/git-tools/)** | `git_status`, `git_diff`, `git_log`, `git_add`, `git_commit`, `git_branch`, `git_checkout`, `git_clone`, `git_push`, `git_pull` | Git operations with path restrictions (no force push) |
| **[web-search](plugins/web-search/)** | `oc_web_search` | Web search via SearXNG metasearch with quick/deep modes |
| **[plugin-scaffold](plugins/plugin-scaffold/)** | `plugin_scaffold` | Generate new plugin boilerplate — the agent extends itself |

## Quick Start

```bash
# Install all plugins, dependencies, and patch openclaw.json (~6 seconds)
./install.sh --judge-provider claude

# Restart the gateway to load plugins
openclaw gateway restart

# Verify everything is healthy (41 checks)
./doctor.sh
```

**Options:**
- `--link` — Symlink plugins instead of copying (dev mode)
- `--no-deps` — Skip `npm install`
- `--judge-provider PROVIDER` — Set LLM judge provider (auto-detected if omitted)
- `--workspace DIR` — Override workspace directory

**Single plugin install:**
```bash
cp -r plugins/zpokenclaw ~/.openclaw/extensions/zpokenclaw
cd ~/.openclaw/extensions/zpokenclaw && npm install
# Add to openclaw.json plugins.entries with id matching openclaw.plugin.json "id" field
openclaw gateway restart
```

**Troubleshooting:**
```bash
./doctor.sh --fix    # auto-repair common issues
```

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  OpenClaw Gateway                                          │
│                                                            │
│  Plugin Load Order:                                        │
│                                                            │
│  1. service-registry     Infrastructure lifecycle          │
│     ├─ before_tool_call: pre-exec health gate (pri: 100)  │
│     ├─ Tools: svc_require, svc_status, svc_budget         │
│     └─ Service: orchestrator (60s health probes)          │
│                                                            │
│  2. zpokenclaw           Quality enforcement               │
│     ├─ before_prompt_build: context + retry + alerts      │
│     ├─ message_sending: soft outbound gates (warn-only)   │
│     ├─ task_eval: 4-layer validation at phase boundaries  │
│     ├─ Tools: task_eval, pipeline_define, ...             │
│     └─ Commands: /loop /stop /retry /skip /pipeline       │
│                                                            │
│  3. exec                 Sandboxed execution               │
│     └─ Tools: sandbox_exec                                │
│                                                            │
│  4. fs-tools             File operations                   │
│     └─ Tools: file_read, file_write, file_edit, ...       │
│                                                            │
│  5. docker-mgmt          Container management              │
│     └─ Tools: docker_run, docker_ps, docker_logs, ...     │
│                                                            │
│  6. git-tools            Version control                   │
│     └─ Tools: git_status, git_commit, git_push, ...       │
│                                                            │
│  7. web-search           Information retrieval             │
│     └─ Tools: oc_web_search (quick/deep)                  │
│                                                            │
│  8. plugin-scaffold      Self-extension                    │
│     └─ Tools: plugin_scaffold                             │
└────────────────────────────────────────────────────────────┘
```

## Security Model

- **Sandbox execution** — Commands run inside disposable Docker containers with configurable access: `sandbox` (fully isolated), `host-ro` (read-only workspace), `host-rw` (read-write workspace). No network by default.
- **Path security** — File and git tools validate all paths against an allow-list. Blocked: credentials, SSH keys, env files, Docker socket, system configs. Symlink escape prevention.
- **Command injection prevention** — All subprocess calls use `spawnSync` with argument arrays (not string interpolation). No shell parsing of user inputs.
- **Resource limits** — Docker containers get memory, CPU, and PID limits. Service registry enforces a global budget with cgroup v2 slice.
- **Quality gates** — The eval-loop validates output at phase boundaries via `task_eval`. Four-layer evaluation: structural checks, pattern matching, data verification, LLM-as-Judge. Outbound message gates provide soft warnings without blocking agent-to-user communication.

## Requirements

- [OpenClaw](https://openclaw.ai) v2026.2+
- Node.js 18+
- Docker (for exec, web-search, service-registry)

## License

[MIT](LICENSE)
