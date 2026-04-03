# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.0.0] - 2026-04-03

### Added

- **Permission gate** — Content-aware risk classification in `before-tool-call.ts` with three tiers (safe/needs_ack/blocked). Pre-approved safe exec prefixes for read-only commands. Autonomous-mode bypass prevents deadlocks during cron/heartbeat/sub-agent sessions. Inspired by Claude Code's layered permission pipeline.

- **Inline keyboard approvals** — Two-phase approval flow for blocked operations. `approval-state.ts` manages pending approvals with 5-min TTL. Sends `[Approve] [Deny]` inline buttons via gateway SDK. Callback queries resolved in `before-prompt-build.ts`. Supports both button clicks and text input ("approve"/"deny").

- **Denial tracker** — Circuit breaker in `services/denial-tracker.ts`. After 3 consecutive denials or 15 total, escalates to user instead of silently blocking.

- **Edit-in-place progress** — `message-sending.ts` intercepts progress messages and edits existing Telegram messages instead of sending new ones. `turn-state.ts` tracks messageId, chatId, tool count, last activity, and 5-item activity buffer. `message_sent` hook captures messageId for subsequent edits.

- **Slash commands** — `/tasks` (task registry), `/status` (combined health: daemon + services + tasks), `/memory [query]` (list/search workspace memory), `/queue` (priority message queue, `/queue clear` to drain).

- **Priority message queue** — `services/message-queue.ts` with `now > next > later` priorities. 30-min TTL with auto-expiry. `looksLikeNewTask()` distinguishes substantial requests (queue) from quick questions (answer inline). Auto-dequeue on task completion via `before-prompt-build.ts`.

- **Daemon bridge** — `services/daemon-bridge.ts` reads OC12 daemon state files (`cycle_history.jsonl`, `STATE.md`) for gateway consumption. Keyword-gated context injection (only when user mentions health/server/daemon). Token-budgeted at ~500 tokens max.

- **Progress tracker** — `services/progress-tracker.ts` tracks multiple concurrent workers with compact tree-view rendering. Supports parallel-workers-with-synthesis pattern.

- **Tool activity tracking** — `describeToolActivity()` in `before-tool-call.ts` generates human-readable descriptions ("Reading daemon.py", "Running: git status") for progress display.

- **Daemon telegram block handler** — `daemon.py` now parses and sends ` ```telegram``` ` blocks. Previously silently dropped despite SOUL.md instructing the LLM to produce them.

- **Atomic file writes** — `daemon.py` `write_file()` uses tmp+rename pattern to prevent torn reads from the gateway bridge.

- **Architecture V2 document** — Comprehensive design doc with system diagram, 5-phase implementation plan, validation results from 4 parallel agents, safety assessment, and Claude Code pattern mapping.

- **GitHub analytics skill** — `daemon/skills/github_analytics.md` — task templates for GitHub activity analysis (commits, PRs, issues, reviews) with API strategy guide (Search API for discovery, REST API for truth).

### Changed

- `before-prompt-build.ts` — Added sections: 3c (approval callback resolution), 4 (message queue integration with side-conversation detection), 4b (queue drain on idle), 9b (daemon bridge context injection)
- `before-tool-call.ts` — Permission gate added at top of handler, tool activity tracking
- `message-sending.ts` — Progress edit-in-place before gates, escalation-aware cancel
- `turn-state.ts` — Progress state fields (messageId, chatId, toolCount, activities)
- `loop-commands.ts` — Four new commands with imports for task-registry, daemon-bridge, health-monitor, message-queue

## [2.10.0] - 2026-04-02

### Fixed

- **Gate 2a deadlock** — Removed the stale-delivery guard (`message-sending.ts` Gate 2a) which permanently blocked all substantive messages after a session interruption. The `interruptedAt` flag was write-once — `clearInterruption()` existed in `state.ts` but was never called anywhere, meaning once a 5-minute session gap was detected, the agent could never communicate with the user again. The interruption recovery context in `before_prompt_build` (section 3a) provides sufficient guidance without hard-blocking delivery.

- **Gate 3 replace-loop** — Changed Gate 3 (criteria enforcement) from strict/blocking to always-soft (warn only). In strict mode, Gate 3 ran `quickCheck()` — which evaluates final-deliverable criteria (e.g., "all 13 engineer names present") — against every intermediate message (progress updates, escalations, status reports). These can never match final criteria, so the agent's output was silently replaced with a retry directive, the original saved to `state.lastBlocked`, and recovery context injected on the next turn telling the agent to "fix the issues." This created an inescapable loop where the agent rewrote its approach endlessly without ever delivering results. Criteria enforcement at phase boundaries via `task_eval` (which runs the full 4-layer evaluation stack) is the correct enforcement point. Gate 3 now appends an informational warning instead of blocking.

- **Interruption flag never cleared** — Added `clearInterruption(state)` call in `task_eval` on PASS verdict. When the agent calls `task_eval` and it passes, the agent has verified task state, resolving the stale-delivery concern. Without this fix, `interruptedAt` was permanent, causing `before_prompt_build` to inject `[SESSION RECOVERED]` recovery context on every turn indefinitely.

- **Empty `ownerSessionKey`** — Guarded `createInitialState()` against empty session keys. Empty string is falsy in JavaScript, causing `isOwnerSession()` to return `true` for all sessions (treating every session as the task owner). Now falls back to a timestamp-based key.

- **Gate 4 unreachable** — Moved pipeline self-step enforcement (formerly Gate 4) before Gate 3. Previously, Gate 3's `switch(mode)` always returned before Gate 4 could execute, making pipeline output enforcement dead code. Renumbered to Gate 3a.

- **Noisy tool result annotations** — `tool_result_persist` now only evaluates tool output against task criteria during phase 4+ (VALIDATE and later). Previously, every `exec` result during RESEARCH/EXECUTE phases was annotated with "N criteria unmet" warnings, even though intermediate tool output (e.g., a `gh api` response) can never match final-deliverable criteria. This noise caused the agent to incorrectly conclude its approach was wrong.

### Changed

- **Gate enforcement philosophy** — Outbound message gates are now guidance-oriented (soft warnings) rather than enforcement-oriented (hard blocks). Quality enforcement happens at phase boundaries via `task_eval`, which runs the full 4-layer evaluation stack (structural checks → pattern/keyword matching → data verification → LLM-as-Judge). The `message_sending` hook provides real-time informational feedback without blocking agent-to-user communication.

## [2.7.0] - 2026-03-30

### Changed

- **Branding cleanup** — Renamed all internal references from the old internal name to `zpokenclaw`. Plugin ID, package name, log prefixes, service IDs all now use `zpokenclaw`.
- **Package metadata** — Updated repository URLs to `ZpokenWeb3/ZpokenClaw`, author to `Zpoken`.
- **Health monitor defaults** — Removed hardcoded service checks; default checks list is now empty and populated from `service-state.json` or plugin config at runtime.

## [2.6.0] - 2026-03-29

### Added

- **Phase G: Lifecycle management** — Cleanup, pruning, recovery, and history tracking for pipeline and task state.

## [2.5.0] - 2026-03-29

### Added

- **Phase F: Dynamic pipelines** — Conditional step execution, checkpoint resolution (`pipeline_checkpoint_resolve`), pipeline extension (`pipeline_extend`), and configurable per-step and pipeline-level limits.

## [2.4.0] - 2026-03-29

### Added

- **Phase E: Pipeline executor** — Sub-agent orchestration with file-based IPC. Topological sort for DAG scheduling, parallel step execution, structured JSON output collection with schema validation, crash recovery via persistent state files. New tools: `pipeline_define`, `pipeline_status`, `pipeline_abort`.
- **Gate 4: Pipeline self-step enforcement** — Outbound gate blocks delivery when a pipeline self-step hasn't written its output file.

## [2.3.0] - 2026-03-29

### Added

- **Phase D: Multi-task registry** — Concurrent task support with file locking. New tools: `task_create`, `task_list`, `task_switch`. Tasks are isolated per session with independent eval state.

## [2.2.0] - 2026-03-29

### Added

- **Phase C integration** — Phase-aware mode injection for `web_search` tool (deep mode during research phase, quick mode otherwise).

## [2.1.0] - 2026-03-29

### Added

- **Phase A: Eval-loop hardening** — Closed 7 silent failure gaps:
  - Judge circuit breaker: failures visible after 3 consecutive errors (fail-open preserved).
  - Sub-agent retry: `subagent_ended` now triggers retry/escalation, not just logging.
  - Error loop breaking: `after_tool_call` fingerprints errors, breaks loops after 2+ repeats (>0.8 similarity).
  - Escalation delivery: escalations bypass Gate 3 to always reach the user.
  - Hook priority: explicit priority (50) on all hooks for deterministic ordering.
  - Stall/service-down escalations create task records.

## [2.0.0] - 2026-03-26

### Added

- **Layer 3: LLM-as-Judge** — Semantic evaluation of output quality using a configurable LLM endpoint. Criteria marked `semantic: true` are assessed for factual grounding, completeness, coherence, and hallucination risk. Supports both OpenAI-compatible and Anthropic API formats.
- **Confidence threshold** — Judge must be at least 70% confident (configurable) that a criterion is unmet before failing it. Prevents false negatives from uncertain small models.
- **Verdict caching** — SHA-256 content hash with 30-minute TTL prevents re-judging the same output on retry loops.
- **Fail-open design** — Judge errors (timeout, HTTP failure, parse error) never block delivery. Layer 2 results stand alone when the judge is unavailable.
- **`semantic` flag on criteria** — New boolean field that opts a criterion into LLM judge evaluation.
- **Judge verdict in `/loop`** — The `/loop` command now shows per-criterion judge results with confidence scores.
- **Session-scoped state** (`ownerSessionKey`) — Only the session that created the eval state can modify it.
- **Blocked message recovery** — When the outbound gate replaces a message in strict mode, the original is saved and recovery context is injected on the next turn.
- **Sub-agent outcome tracking** — `subagent_ended` hook records completion outcomes (ok/error/timeout/killed/reset/deleted).
- **Repetition detection** — Jaccard similarity (>0.7 threshold) on a 10-message circular buffer catches the agent sending the same failed response repeatedly.
- **Error loop detection** — `after_tool_call` hook fingerprints errors and flags when the same error repeats 2+ times (>0.8 similarity).
- **Side-conversation handling** — Messages unrelated to the active task bypass Gate 3 (criteria check) so the agent can answer quick questions without breaking the loop.
- **Health monitor service** — Background service probes configured endpoints every 15 minutes. Alerts injected into agent context after 2 consecutive failures.
- **Commands** — `/loop` (status), `/stop` (abort), `/retry` (reset iterations), `/skip` (single-use gate override).

### Changed

- **Plugin config** — New fields: `enableLlmJudge`, `judgeProvider`, `judgeModel`, `judgeTimeoutMs`, `judgeConfidenceThreshold`.
- **Phase 1 check** — No longer flags criteria that have `semantic: true` as "weak" (they don't need pattern/keywords).
- **`registerTaskEvalTools`** — Now accepts `JudgeConfig` parameter for Layer 3 configuration.

## [1.0.0] - 2026-03-24

### Added

- Initial release.
- Two-layer evaluation: structural phase checks (Layer 1) and regex/keyword matching (Layer 2).
- `task_eval` and `task_clear` agent tools.
- `before_prompt_build` hook with context injection and auto-memory search.
- `message_sending` hook with 4-gate outbound enforcement (strict/soft/audit modes).
- `before_tool_call` hook for sub-agent model and criteria injection.
- `llm_input` hook for model capture.
- `after_tool_call` hook for memory search tracking.
- `tool_result_persist` hook for tool result annotation.
- Per-turn state management with repetition detection.
- Keyword-based memory file search (zero-LLM context injection).
