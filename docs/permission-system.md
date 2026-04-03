# Permission System

Content-aware risk classification with autonomous-mode bypass, inspired by Claude Code's layered permission pipeline.

## Risk Tiers

### Safe (default)
Always allowed. Includes read-only operations and common tools.

**Tools:** `read_file`, `find_file`, `list_files`, `search_files`, `memory_search`, `task_eval`, `oc_web_search`

**Exec prefixes:** `cat`, `ls`, `grep`, `head`, `tail`, `wc`, `stat`, `df`, `free`, `uptime`, `ps`, `echo`, `pwd`, `date`, `systemctl status`, `docker ps`, `docker logs`, `git status`, `git log`, `git diff`, `gh api`, `python3 -c`, `find`, `which`

### Needs Acknowledgment (soft gate)
Logged and tracked. Future escalation point for inline keyboard confirmation.

**Tools:** `write_file`, `git_commit`, `git_push`

### Blocked (hard gate)
Requires explicit user approval via inline keyboard or text input.

**Patterns:**
- `rm -rf` (except `/tmp/` and `/var/tmp/`)
- `DROP TABLE`, `DROP DATABASE`
- `shutdown`, `reboot`, `init 0`
- `git push --force`
- `delete_file` (any path)

## Autonomous Mode Bypass

When the agent is running in an autonomous context (no user present to approve), all permission gates are bypassed:

- Heartbeat sessions (`sessionKey` contains "heartbeat")
- Cron job sessions (`sessionKey` contains "cron")
- Sub-agent sessions (`sessionKey` contains "subagent")
- Non-owner sessions (different user/channel)

This prevents deadlocks during autonomous execution.

## Two-Phase Approval Flow

1. **Phase A (block):** `before_tool_call` detects blocked operation, creates pending approval in `.pending-approvals.json`, sends inline keyboard via `sendMessageTelegram()`, returns `{block: true}` which throws an Error to the agent
2. **Phase B (resolve):** User clicks button or types "approve"/"deny", `before_prompt_build` resolves the approval and injects context telling the agent to proceed or find an alternative

Approvals expire after 5 minutes. Maximum 20 pending approvals stored.

## Denial Tracking

Circuit breaker prevents the agent from getting stuck in a loop of denied operations:

- After **3 consecutive denials** for the same tool: escalate to user
- After **15 total denials** in a session: escalate to user
- Resets on successful allow
