# ZpokenClaw Agent Platform — Architecture V2

## Overview

This document defines the next iteration of the OC12/ZpokenClaw autonomous agent platform. The goal is to transform the current split architecture (disconnected daemon + gateway) into a unified, interactive Telegram-first agent with Claude Code-inspired UX patterns.

**Current state:** Two disconnected systems sharing one Telegram bot token:
- System A: OC12 Daemon (`/opt/openclaw/daemon.py`) — cron-based infra monitor, can't actually send Telegram messages (bug), can't receive user input
- System B: OpenClaw Gateway (`/usr/lib/node_modules/openclaw/`) + ZpokenClaw extension (`~/.openclaw/extensions/zpokenclaw/`) — full conversational agent on port 18789, consumes all Telegram updates

**Target state:** Unified platform where the gateway is the single brain, the daemon feeds it monitoring data, and the Telegram interface provides Claude Code-quality UX.

---

## Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                        TELEGRAM USER                             │
│                    (@ayopenclawdbot DM)                          │
└─────────────────────┬───────────────────────────────────────────┘
                      │ Messages, Callbacks, Commands
                      ▼
┌─────────────────────────────────────────────────────────────────┐
│                   OPENCLAW GATEWAY (:18789)                      │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐    │
│  │  Telegram     │  │  Session     │  │  Command Registry  │    │
│  │  Channel      │  │  Manager     │  │  /tasks /status    │    │
│  │  (long-poll)  │  │              │  │  /memory /queue    │    │
│  └──────┬───────┘  └──────────────┘  └────────────────────┘    │
│         │                                                        │
│  ┌──────▼───────────────────────────────────────────────────┐   │
│  │              ZPOKENCLAW EXTENSION                         │   │
│  │                                                           │   │
│  │  ┌─────────────────┐  ┌──────────────────────────────┐   │   │
│  │  │ HOOKS            │  │ SERVICES                      │   │   │
│  │  │                  │  │                               │   │   │
│  │  │ before-tool-call │  │ health-monitor                │   │   │
│  │  │  ├ permission    │  │ daemon-bridge [NEW]           │   │   │
│  │  │  │ gate [NEW]    │  │ progress-tracker [NEW]        │   │   │
│  │  │  └ tool classify │  │                               │   │   │
│  │  │                  │  │                               │   │   │
│  │  │ message-sending  │  └──────────────────────────────┘   │   │
│  │  │  ├ edit-in-place │                                     │   │
│  │  │  │ progress [NEW]│  ┌──────────────────────────────┐   │   │
│  │  │  └ gates 0-3     │  │ TASK SYSTEM                   │   │   │
│  │  │                  │  │                               │   │   │
│  │  │ before-prompt    │  │ task-registry.ts              │   │   │
│  │  │  ├ task queue    │  │  + pendingRequests[] [NEW]    │   │   │
│  │  │  │ [NEW]         │  │                               │   │   │
│  │  │  └ daemon ctx    │  │ pipeline-executor.ts          │   │   │
│  │  │    inject [NEW]  │  │                               │   │   │
│  │  └─────────────────┘  └──────────────────────────────┘   │   │
│  └───────────────────────────────────────────────────────────┘   │
│         │                                                        │
│         ▼                                                        │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐    │
│  │  LLM Provider │  │  Taskman      │  │  SearXNG Search   │    │
│  │  (Sonnet 4.6) │  │  (/opt/task/) │  │  (:8888/:3479)    │    │
│  └──────────────┘  └──────────────┘  └────────────────────┘    │
└─────────────────────────────────────────────────────────────────┘
                      │
        ┌─────────────┴──────────────┐
        ▼                            ▼
┌───────────────┐          ┌──────────────────┐
│ OC12 DAEMON    │          │ EXTERNAL APIs     │
│ (cron/15min)   │ ──file──▶│ GitHub, etc.      │
│ daemon.py      │ bridge   │                   │
│ STATE.md       │          │                   │
│ cycle_history  │          │                   │
└───────────────┘          └──────────────────┘
```

---

## Implementation Plan

### Phase 1: Foundation (Small fixes, immediate value)

#### 1.1 Fix Daemon Telegram Block Handling
**File:** `/opt/openclaw/daemon.py`
**Location:** `parse_and_execute()` at lines 497-539
**What:** Add `send_telegram()` function (copy pattern from `/opt/taskman/telegram.py` lines 28-48) and regex handler for ` ```telegram``` ` blocks.

```python
# Add after line 80 (utilities section):
def send_telegram(message):
    """Send a Telegram message via bot API."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "")
    if not token or not chat_id:
        log("Telegram credentials not set, skipping message", "WARN")
        return False
    try:
        data = urllib.parse.urlencode({
            "chat_id": chat_id,
            "text": message,
            "parse_mode": "Markdown"
        }).encode()
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{token}/sendMessage",
            data=data, method="POST"
        )
        urllib.request.urlopen(req, timeout=10)
        return True
    except Exception as e:
        log(f"Telegram send failed: {e}", "ERROR")
        return False

# Add in parse_and_execute() after bash_worker_blocks handling:
telegram_blocks = re.findall(r'```telegram\n(.*?)\n```', response, re.DOTALL)
for i, msg in enumerate(telegram_blocks[:3]):  # max 3 per cycle
    if send_telegram(msg.strip()):
        log(f"Telegram message #{i+1} sent ({len(msg)} chars)")
    append_file(scratchpad_path, f"\n[Telegram #{i+1} sent at {datetime.now(timezone.utc).isoformat()}]\n")
```

**Risk:** Low. Additive change, no existing behavior modified.
**Test:** Manually trigger a cycle, verify Telegram message arrives.

#### 1.2 Daemon-Gateway Bridge
**File (new):** `~/.openclaw/extensions/zpokenclaw/services/daemon-bridge.ts`
**File (modify):** `~/.openclaw/extensions/zpokenclaw/hooks/before-prompt-build.ts`

**What:** Read daemon state files directly from the filesystem. No daemon changes needed.

```typescript
// daemon-bridge.ts
import { readFileSync, existsSync } from "fs";

const DAEMON_STATE = "/opt/openclaw/memory/STATE.md";
const DAEMON_CYCLE_LOG = "/opt/openclaw/logs/cycle_history.jsonl";

export function readDaemonStatus(): {
  lastCycle: object | null;
  stateSnippet: string;
  isHealthy: boolean;
} {
  // Read last 5 lines of cycle_history.jsonl
  let lastCycle = null;
  if (existsSync(DAEMON_CYCLE_LOG)) {
    const lines = readFileSync(DAEMON_CYCLE_LOG, "utf-8").trim().split("\n");
    const last = lines[lines.length - 1];
    try { lastCycle = JSON.parse(last); } catch {}
  }
  
  // Read STATE.md summary (first 20 lines)
  let stateSnippet = "";
  if (existsSync(DAEMON_STATE)) {
    stateSnippet = readFileSync(DAEMON_STATE, "utf-8")
      .split("\n").slice(0, 20).join("\n");
  }
  
  const isHealthy = lastCycle?.status === "success" &&
    (Date.now() - new Date(lastCycle.timestamp).getTime()) < 20 * 60 * 1000;
  
  return { lastCycle, stateSnippet, isHealthy };
}
```

**Integration in before-prompt-build.ts:** Inject daemon status into context when relevant (e.g., user asks about server health, or daemon reports issues).

**Risk:** Low. Read-only access to daemon files. Gateway runs as same user.
**Test:** Call `readDaemonStatus()` from `/status` command, verify data.

---

### Phase 2: Slash Commands & Progress UX

#### 2.1 New Slash Commands
**File:** `~/.openclaw/extensions/zpokenclaw/commands/loop-commands.ts`
**Location:** After `/pipeline` registration (line 226)

**Commands to add:**

| Command | Type | Data Source | Implementation |
|---------|------|-------------|----------------|
| `/tasks` | local | `task-registry.ts` `listTasks()` | List active + recent tasks with status |
| `/status` | local | `daemon-bridge.ts` + `health-monitor` | Combined system health: daemon cycles, services, tasks |
| `/memory` | local | `memory-search.ts` `searchMemoryFiles()` | Search/list memory files in workspace |
| `/queue` | local | `task-registry.ts` `pendingRequests[]` | Show queued tasks (Phase 3) |

**Pattern to follow** (from existing `/loop` command):
```typescript
api.registerCommand({
  name: "tasks",
  description: "List active and recent tasks",
  acceptsArgs: false,
  requireAuth: true,
  handler(ctx) {
    // Read task registry, format as text
    return { text: formattedTaskList };
  },
});
```

**Risk:** Low. Additive, follows established pattern.
**Test:** Send each command in Telegram, verify output.

#### 2.2 Edit-in-Place Progress Messages
**Files:**
- `~/.openclaw/extensions/zpokenclaw/hooks/message-sending.ts` (modify)
- `~/.openclaw/extensions/zpokenclaw/turn-state.ts` (modify — add progress tracking fields)

**Concept:** When the agent sends progress-like messages (matched by SKIP_PATTERNS), edit the previous progress message instead of sending a new one.

**New turn-state fields:**
```typescript
// In TurnState interface:
_progressMessageId?: number;    // Telegram message ID of current progress msg
_progressChatId?: string;       // Chat ID for edit calls
_progressUpdateCount?: number;  // Track edits to avoid excessive API calls
```

**Message-sending.ts changes:**
```typescript
// In the message_sending handler, before sending:
if (isProgressMessage(content)) {
  const state = readTurnState();
  if (state._progressMessageId) {
    // Edit existing message instead of sending new one
    await editMessageTelegram(
      state._progressChatId,
      state._progressMessageId,
      content
    );
    return { cancel: true }; // Suppress normal send
  }
  // First progress message — let it send, capture ID in message_sent hook
}
```

**Challenge:** Need `chatId` in the hook context. Options:
1. Extract from `event.to` field (contains channel info)
2. Read from `openclaw.json` config (static)
3. Store in turn-state when session starts

**Risk:** Medium. Modifies message sending pipeline. Must handle edge cases (message too old to edit, chat ID mismatch).
**Test:** Start a long task, verify chat doesn't flood with progress messages.

---

### Phase 3: Task Queue & Parallel Workers

#### 3.1 Task Queue Visibility
**Files:**
- `~/.openclaw/extensions/zpokenclaw/task-registry.ts` (modify schema)
- `~/.openclaw/extensions/zpokenclaw/hooks/before-prompt-build.ts` (modify side-conversation handling)

**Schema change in task-registry.ts:**
```typescript
interface TaskRegistry {
  // ... existing fields ...
  pendingRequests: Array<{
    text: string;
    timestamp: string;
    source: "telegram" | "scratchpad";
  }>;
}
```

**Before-prompt-build.ts change** (at line 199, side-conversation detection):
```typescript
// Instead of just marking as side conversation:
if (isNewTaskRequest && hasActiveTask) {
  // Enqueue instead of answering inline
  addPendingRequest(registry, {
    text: userMessage,
    timestamp: new Date().toISOString(),
    source: "telegram",
  });
  // Notify user via Telegram
  sendMessageTelegram(chatId, 
    `Queued: "${userMessage.slice(0, 60)}..."\nSend /queue to see pending items.`
  );
  return { cancel: true }; // Don't process as normal turn
}
```

**Auto-pickup on task completion:** When `task_clear` is called or task completes, check `pendingRequests`. If non-empty, pop the oldest and inject as next prompt.

**Risk:** Medium. Changes how incoming messages are handled during active tasks. Must correctly distinguish "side conversation" (quick question) from "new task" (substantial request).
**Test:** Send a task, then send another while first runs. Verify queuing + auto-pickup.

#### 3.2 Parallel Workers with Synthesis (Claude Code Pattern)
**Concept:** When the agent needs multi-part research, spawn parallel taskman workers instead of doing everything sequentially. Show compact progress, then synthesize.

**Telegram UX flow:**
```
User: "Analyze team GitHub activity and check server health"

Bot sends (single message, edited in-place):
  "Working on 2 subtasks:
   ├─ GitHub activity analysis · ⏳ running (34 API calls)
   └─ Server health check · ✅ done (0.8s)
   
   Synthesizing results..."

Bot sends (final):
  "Here's the combined analysis:
   [Summary paragraph]
   
   [📊 GitHub Details] [🖥 Server Details]"
```

**Implementation:**
- Agent decides to parallelize via tool calls (spawning multiple taskman tasks)
- Each taskman task gets its own progress line in the edited message
- On completion, agent reads all results and synthesizes
- Inline buttons for expanding individual worker results

**Files:**
- `/opt/taskman/telegram.py` — modify `send_task_progress()` to support multi-task progress in a single message
- `~/.openclaw/extensions/zpokenclaw/hooks/message-sending.ts` — add synthesis message type
- New: `~/.openclaw/extensions/zpokenclaw/services/progress-tracker.ts` — track multiple concurrent tasks

**Risk:** Medium-High. Requires coordination between taskman workers and the gateway's message pipeline.
**Test:** Trigger a multi-part task, verify parallel execution and synthesis.

---

### Phase 4: Permission System & Interactive Approvals

#### 4.1 Permission Gate
**File:** `~/.openclaw/extensions/zpokenclaw/hooks/before-tool-call.ts`
**Location:** Top of handler, before existing exec block (line 58)

**Risk classification:**
```typescript
const RISK_TIERS = {
  safe: ["read_file", "memory_search", "oc_web_search", "task_eval"],
  needs_ack: ["exec", "sandbox_exec", "write_file", "git_commit"],
  blocked: ["delete_file", "git_push", "docker_rm", "systemctl"],
};

function classifyToolRisk(toolName: string, params: any): "safe" | "needs_ack" | "blocked" {
  // Check static tiers first
  for (const [tier, tools] of Object.entries(RISK_TIERS)) {
    if (tools.includes(toolName)) return tier as any;
  }
  // Dynamic classification based on params
  if (toolName === "exec" && /rm -rf|DROP TABLE|shutdown/.test(params.command)) {
    return "blocked";
  }
  return "safe"; // default permissive
}
```

**Without inline keyboards (Phase 4.1):** Block + send text message asking for approval. User types "approve" or "deny". Next turn checks for approval in pending state.

**With inline keyboards (Phase 4.2):** Block + send inline keyboard with `[Approve] [Deny]` buttons. Callback routed back as synthetic message.

#### 4.2 Inline Keyboard Approvals
**Files:**
- `~/.openclaw/extensions/zpokenclaw/hooks/before-tool-call.ts`
- New: `~/.openclaw/extensions/zpokenclaw/approval-state.ts`

**Two-phase approval flow:**

```
Phase A (block):
  1. before-tool-call detects risky operation
  2. Stores { toolName, params, requestId } in .pending_approvals.json
  3. Sends Telegram message with inline keyboard:
     "⚠️ Permission needed:
      exec: rm -rf /tmp/old-data/
      [✅ Approve] [❌ Deny]"
  4. Returns { block: true, blockReason: "Awaiting approval" }

Phase B (resolve):
  1. User clicks [Approve] button
  2. Gateway receives callback_query with data "approve:requestId"
  3. Dispatched as synthetic message to agent session
  4. before-prompt-build reads pending approval, injects:
     "User approved exec: rm -rf /tmp/old-data/. Proceed."
  5. Agent retries the tool call, before-tool-call sees approval exists → allow
```

**Gateway SDK available:**
- `sendMessageTelegram(chatId, text, { buttons })` — already supports `TelegramInlineButton[][]`
- `buildInlineKeyboard(buttons)` — helper for button layout
- Callback queries dispatched via `processMessage()` at gateway line 48362

**Risk:** High. Modifies the tool execution pipeline. Must handle: approval expiry, multiple pending approvals, approvals for wrong session, race conditions.
**Test:** Trigger a risky operation, verify button appears, click approve, verify operation proceeds.

---

### Phase 5: Daemon Unification (Future)

Long-term goal: merge daemon functionality into the gateway as a scheduled service.

- Convert daemon goals (infra monitoring, security audit, DB health) into ZpokenClaw cron jobs
- Use `~/.openclaw/cron/jobs.json` for scheduling (already exists)
- Eliminate the separate daemon process entirely
- All monitoring, alerting, and interaction flows through one system

This phase is out of scope for the current plan but represents the architectural north star.

---

### Phase 2.5: Auto-Memory Extraction (Claude Code Pattern)

**Inspired by:** `/home/ubuntu/claude-code/src/services/extractMemories/extractMemories.ts`

**Concept:** After long Telegram conversations, run a background extraction agent that pulls durable memories (user preferences, project patterns, common issues) into workspace memory files. Critical for Telegram where users return over days/weeks.

**Implementation:**
- After each conversation turn completes (in `message_sent` hook or session lifecycle), check if extraction threshold is met (e.g., >10 messages since last extraction)
- Spawn a lightweight agent (or taskman worker) with read-only access + memory-write access
- Agent scans recent conversation, extracts structured memories with YAML frontmatter
- Deduplication: skip if main agent already wrote memories in this turn

**Files:**
- New: `~/.openclaw/extensions/zpokenclaw/services/memory-extractor.ts`
- Modify: `~/.openclaw/extensions/zpokenclaw/hooks/message-sending.ts` (trigger after threshold)

**Risk:** Low. Background-only, read-only access to conversation, writes only to memory directory.

---

## Validation Report (from 4 parallel validation agents)

### Architecture Accuracy: 19/21 PASS
All file paths, line numbers, SDK types, and dependency claims verified against actual codebase.

### Critical Corrections Applied

#### C1: `before_prompt_build` cannot cancel messages
The SDK return type `PluginHookBeforePromptBuildResult` only supports `{systemPrompt?, prependContext?}`. There is no `cancel` mechanism. **Phase 3.1 must use aggressive context injection** ("ignore this message, it's queued") instead of true cancellation. This is weaker but workable.

#### C2: `block: true` throws an Error, doesn't pause-and-retry
When `before_tool_call` returns `{block: true, blockReason: "..."}`, the gateway throws an Error that becomes the tool result. The agent does NOT auto-retry. The two-phase approval flow (Phase 4.2) works via callback synthetic messages triggering a **new turn**, not an automatic retry. The `blockReason` must instruct the agent to wait and inform the user.

#### C3: `message_sent` event lacks typed `messageId`
The TypeScript type for `PluginHookMessageSentEvent` doesn't include `messageId`, but the runtime value IS present. Phase 2.2 must use `(event as any).messageId` with a type assertion. Consider filing upstream type fix.

#### C4: `before_tool_call` context has no chatId
The `PluginHookBeforeToolCallContext` provides `agentId`, `sessionKey`, `toolName` but NOT the Telegram chatId. Phase 4.1/4.2 must store chatId in turn-state from an earlier hook (`message_received` or `before_prompt_build` where `event.to` is available).

#### C5: Permission gate must bypass in autonomous mode
Without an autonomous-mode bypass, the permission gate (Phase 4.1) would **deadlock** all cron/heartbeat/sub-agent execution since no user is present to approve. Add: if prompt source is heartbeat, cron, or sub-agent session, skip `needs_ack` and treat as `safe`.

#### C6: TaskRegistry schema — explicit existing fields
The actual `TaskRegistry` interface has 4 fields: `version`, `tasks`, `activeTaskBySession`, `lastUpdated`. Adding `pendingRequests` as a 5th field. Must add backfill in `readRegistry()`:
```typescript
if (!registry.pendingRequests) registry.pendingRequests = [];
```

#### C7: Phases 1.2 and 3.1 both modify `before-prompt-build.ts`
These touch different sections (context injection vs side-conversation detection) but must be coordinated to avoid merge conflicts.

#### C8: Daemon `write_file()` needs atomic writes for bridge safety
Current `Path.write_text()` does not use tmp+rename. A concurrent read from the gateway could see truncated STATE.md. Fix: change to atomic write (write tmp, then `os.rename()`).

### Missing Patterns to Add

#### M1: Priority-based message queue (from Claude Code `messageQueueManager.ts`)
Instead of simple `pendingRequests[]` in task-registry, implement a separate priority queue:
- `now` > `next` > `later` priorities
- User Telegram messages = `next`; daemon alerts = `later`
- Drain at turn boundaries, not just task completion
- Separate module from task registry

#### M2: Rich progress with activity descriptions (from Claude Code `ProgressTracker`)
Extend turn-state progress tracking beyond just messageId:
```typescript
interface ProgressState {
  messageId?: number;
  chatId?: string;
  toolUseCount: number;
  tokenCount: number;
  lastActivity?: string;        // "Reading daemon.py"
  recentActivities?: string[];  // last 5 activities
}
```
Render in edit-in-place messages:
```
Working... (3 tools, ~2.1k tokens)
├─ Reading daemon.py
└─ Editing parse_and_execute()
```

#### M3: Content-aware permission matching
Instead of just tool name, match on params:
```typescript
// Claude Code pattern: Bash(prefix:rm -rf) not just Bash
const PRE_APPROVED = [
  { tool: "exec", pattern: /^(cat|ls|grep|head|tail|wc|stat|df|free|uptime|ps)/ },
  { tool: "exec", pattern: /^systemctl status/ },
];
```

#### M4: Denial tracking with circuit breaker
Track consecutive permission denials. After 3, escalate to user with summary instead of silently blocking. Prevents the agent from getting stuck in a loop of denied operations.

#### M5: Token budget for context injections
Set explicit limits: daemon data max 500 tokens, memory search max 500 tokens. Gate daemon injection on keyword relevance (user mentions "server", "health", "status", "daemon").

### Safety Assessment: 0 DANGEROUS, 4 MITIGABLE, 2 SAFE

| Risk | Verdict | Mitigation |
|------|---------|------------|
| Daemon telegram regex | Safe | No conflicts with existing patterns |
| Message cancel skipping escalations | Mitigable | Check pending escalations before `{cancel: true}` |
| Permission gate deadlocking autonomous execution | Mitigable | **Autonomous-mode bypass (C5)** |
| Task queue false positives | Mitigable | Never cancel questions (<50 chars or `?`); add 30min TTL |
| Registry schema change | Safe | JSON.parse permissive; add backfill (C6) |
| Concurrent file access (daemon/gateway) | Mitigable | Atomic write in daemon (C8) |

---

## File Change Summary

| Phase | File | Change Type | Lines (est.) |
|-------|------|-------------|-------------|
| 1.1 | `/opt/openclaw/daemon.py` | Modify | +35 (send_telegram + handler + atomic write fix C8) |
| 1.2 | `zpokenclaw/services/daemon-bridge.ts` | New | +40 |
| 1.2 | `zpokenclaw/hooks/before-prompt-build.ts` | Modify | +20 (keyword-gated injection, max 500 tokens — M5) |
| 2.1 | `zpokenclaw/commands/loop-commands.ts` | Modify | +100 (/tasks, /status, /memory, /queue) |
| 2.2 | `zpokenclaw/hooks/message-sending.ts` | Modify | +50 (edit-in-place + escalation check) |
| 2.2 | `zpokenclaw/turn-state.ts` | Modify | +15 (ProgressState with activities — M2) |
| 2.5 | `zpokenclaw/services/memory-extractor.ts` | New | +60 |
| 3.1 | `zpokenclaw/services/message-queue.ts` | New | +80 (priority queue `now/next/later` — M1) |
| 3.1 | `zpokenclaw/hooks/before-prompt-build.ts` | Modify | +35 (context injection, not cancel — C1) |
| 3.2 | `zpokenclaw/services/progress-tracker.ts` | New | +80 |
| 4.1 | `zpokenclaw/hooks/before-tool-call.ts` | Modify | +60 (gate + autonomous bypass C5 + content-aware M3) |
| 4.1 | `zpokenclaw/services/denial-tracker.ts` | New | +40 (circuit breaker — M4) |
| 4.2 | `zpokenclaw/approval-state.ts` | New | +60 |
| 4.2 | `zpokenclaw/hooks/before-tool-call.ts` | Modify | +30 |

**Total:** ~705 lines across 12 files (6 new, 6 modified)

---

## Dependencies & Build Order

```
Phase 1.1 (daemon telegram + atomic write C8) ────────────┐
Phase 1.2 (daemon bridge) ──┐                              │
                             ├─▶ Phase 2.1 (slash cmds) ───┤
                             │                              │
Phase 2.2 (progress edit) ───┤                              ├─▶ Phase 3.2 (parallel workers)
                             │                              │
Phase 2.5 (auto-memory) ────┤                              │
                             │                              │
Phase 3.1 (message queue) ──┘                              │
                                                            │
Phase 4.1 (permission gate + bypass C5 + denial M4) ─▶ Phase 4.2 (inline kbd) ─┘
```

**Can start independently:** 1.1, 1.2, 2.2, 2.5, 3.1, 4.1
**Needs predecessor:** 2.1 needs 1.2 | 3.2 needs 2.2 + 3.1 | 4.2 needs 4.1
**Coordinate together:** 1.2 and 3.1 both modify `before-prompt-build.ts` (C7)

---

## Validation Criteria

Before implementing each phase:
1. **No breaking changes** — existing gateway behavior must be preserved
2. **Graceful degradation** — if a new feature fails (e.g., Telegram API error), fall back to current behavior
3. **No token bloat** — new context injections must be minimal, only when relevant (max 500 tokens per source — M5)
4. **Rate limit awareness** — Telegram API limits: 30 msg/sec globally, 1 msg/sec per chat for bots
5. **Test in isolation** — each phase must be testable independently via Telegram DM
6. **Autonomous-mode safe** — no change may block cron/heartbeat/sub-agent execution (C5)
7. **No silent message loss** — queued messages must have TTL (30min) and drain on task_clear (C1)
8. **Atomic file writes** — any cross-process shared files must use tmp+rename pattern (C8)
