# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
