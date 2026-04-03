# Telegram UX Patterns

ZpokenClaw implements Claude Code-inspired UX patterns adapted for Telegram's constraints.

## Core Principles

1. **Never flood the chat** — use edit-in-place for progress, collapse details behind buttons
2. **Instant commands bypass LLM** — `/status`, `/tasks`, `/memory` execute without token cost
3. **Progressive disclosure** — compact summary first, expandable details on demand
4. **Queue, don't drop** — incoming requests during active tasks are queued, not ignored

## Edit-in-Place Progress

Instead of sending a new message for every status update, ZpokenClaw edits a single progress message:

```
⏳ Working... (3 tools, ~2.1k tokens)
├─ Reading daemon.py
└─ Editing parse_and_execute()
```

Implementation: `hooks/message-sending.ts` intercepts progress-like messages (matched by SKIP_PATTERNS), calls `editMessageTelegram()` on the previous progress message, and returns `{cancel: true}` to suppress the duplicate send.

The `message_sent` hook captures the `messageId` of the first progress message for subsequent edits.

## Inline Keyboard Approvals

For blocked operations, the bot sends inline buttons instead of asking the user to type:

```
⚠️ Permission needed

exec: rm -rf /var/log/old/

[✅ Approve] [❌ Deny]
```

The gateway's Telegram channel plugin dispatches `callback_query` events as synthetic text messages (`approve:<id>` or `deny:<id>`), which are resolved by `before_prompt_build`.

## Slash Commands

All commands are registered via `api.registerCommand()` and bypass the LLM entirely:

- `/status` — combined dashboard (daemon + services + tasks)
- `/tasks` — task registry with status icons and age
- `/memory [query]` — list/search workspace memory files
- `/queue` — priority message queue with `/queue clear` to drain
- `/loop` — eval loop status with criteria checklist
- `/stop`, `/retry`, `/skip` — eval loop control
- `/pipeline` — DAG pipeline execution status

## Message Queue UX

When the agent is busy with a task and the user sends a new request:

1. `before_prompt_build` detects an unrelated message during an active task
2. `looksLikeNewTask()` distinguishes substantial requests (>50 chars) from quick questions
3. Substantial requests are queued; short questions are answered as side conversations
4. User sees: "Queued: '[task]'. Send /queue to see pending items."
5. On task completion, the next queued item is auto-injected as the agent's prompt

## Parallel Worker Display

For multi-part tasks, the progress tracker renders a compact tree view:

```
Working on 3 subtasks (45s):
├─ ✅ Server health check (2s)
├─ ⏳ GitHub analysis (34 tools) — Scanning repos
└─ ⬜ Deploy staging (pending)

Synthesizing when all complete...
```

This single message is edited as workers complete.
