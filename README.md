# ZpokenClaw

**Quality gates for AI agents.** Stop hallucinated, incomplete, or untested output from reaching users.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenClaw Plugin](https://img.shields.io/badge/OpenClaw-plugin-orange)](https://openclaw.ai)
[![Node.js 18+](https://img.shields.io/badge/node-18%2B-green)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)](https://www.typescriptlang.org)

An [OpenClaw](https://openclaw.ai) plugin that enforces evaluator-optimizer loops at every phase of an agent's task lifecycle. Three layers of validation — structural checks, pattern matching, and LLM-as-Judge — ensure the agent's work actually meets the criteria before it's delivered.

## Quick Start

```bash
cp -r zpokenclaw ~/.openclaw/extensions/
```

```jsonc
// openclaw.json
{ "plugins": { "entries": { "zpokenclaw": { "enabled": true } } } }
```

```bash
openclaw gateway restart
```

That's it. The plugin activates automatically — the agent calls `task_eval` at phase boundaries, and the plugin enforces quality gates.

---

## Getting Started

### Prerequisites

- **[OpenClaw](https://openclaw.ai) v2026.2+** installed and running (`openclaw gateway status` should show `running`)
- **At least one LLM provider** configured in your `openclaw.json` under `models.providers` (Claude, OpenAI, Ollama, llama.cpp — anything with an API endpoint)
- **Node.js 18+** (ships with OpenClaw)

### Step 1: Install the plugin

```bash
git clone https://github.com/ZpokenWeb3/ZpokenClaw.git ~/.openclaw/extensions/zpokenclaw
cd ~/.openclaw/extensions/zpokenclaw
npm install
```

### Step 2: Enable in your config

Add the plugin entry to your `openclaw.json`:

```jsonc
{
  "plugins": {
    "entries": {
      "zpokenclaw": {
        "enabled": true
      }
    }
  }
}
```

### Step 3: (Optional) Configure the LLM Judge

If you want Layer 3 semantic evaluation, point the judge at one of your configured providers. The judge works best with a **different model** than your main agent — cross-model judging catches blind spots.

```jsonc
{
  "plugins": {
    "entries": {
      "zpokenclaw": {
        "enabled": true,
        "config": {
          "judgeProvider": "your-provider-key",
          "judgeModel": "your-model-id"
        }
      }
    }
  }
}
```

`judgeProvider` is the key from your `models.providers` section. The plugin auto-detects the API format (OpenAI-compatible or Anthropic) from the provider's `api` field.

If you skip this step, the judge is still enabled by default — it just won't activate until you define criteria with `semantic: true`.

### Step 4: Restart the gateway

```bash
openclaw gateway restart
```

Check the logs to confirm the plugin loaded:

```
zpokenclaw v2: loaded (mode=strict, maxIter=2, judge=your-model-id)
zpokenclaw v2: before_prompt_build hook registered
zpokenclaw v2: message_sending hook registered (mode=strict)
...
```

### Step 5: Test with a task

Send your agent a non-trivial task. The plugin will remind the agent to define criteria and use `task_eval`. To verify it's working, use the `/loop` command in chat to see the eval state:

```
/loop
```

If no eval loop is active, the plugin is in passive mode — it will prompt the agent to use eval gates on complex tasks via the `before_prompt_build` hook.

### Step 6: Define your first criteria

The agent defines criteria when calling `task_eval(phase=1)`. Here's what a good set looks like:

```jsonc
[
  // Pattern-based: "does the output contain a URL?"
  { "id": "has-source", "text": "Includes source URLs", "pattern": "https?://" },

  // Keyword-based: "does it cover the right topics?"
  { "id": "covers-pricing", "text": "Mentions pricing info", "keywords": ["price", "cost", "$"] },

  // Semantic: "is the data real, not hallucinated?"
  { "id": "factual", "text": "Data is factually grounded", "semantic": true },

  // Optional: nice-to-have, won't block delivery
  { "id": "formatting", "text": "Uses structured markdown", "keywords": ["##", "- "], "required": false }
]
```

**Rules of thumb:**
- Use `pattern` for structural checks (URLs, numbers, code blocks)
- Use `keywords` for topic coverage (all keywords must appear)
- Use `semantic: true` for quality judgments that need an LLM
- Use `required: false` for nice-to-haves that shouldn't block delivery

### Switching enforcement modes

Start with `"audit"` mode to see what the plugin would catch without blocking anything:

```jsonc
{ "config": { "mode": "audit" } }
```

Once you're confident, switch to `"soft"` (warnings appended to messages) or `"strict"` (messages blocked until criteria are met).

---

## Why

LLM agents are confident liars. They'll tell you a task is done when it isn't, cite URLs that don't exist, and summarize data they never fetched. Prompt engineering helps, but it's not enforceable — the agent can ignore instructions when context gets long.

This plugin makes quality **programmatic**. Every phase boundary is a gate. Every criterion is checked. The agent cannot deliver output that doesn't pass. And when it fails, it gets specific feedback on _what_ failed and _why_, so the retry loop actually converges.

## Three-Layer Evaluation

```
Layer 1 ──  Structural phase checks            free, instant, hardcoded
              │
Layer 2 ──  Regex + keyword matching           free, instant, per-criterion
              │
Layer 3 ──  LLM-as-Judge (semantic)            1-3s, opt-in, configurable
              │
           Combined verdict ── PASS / FAIL / ESCALATE
```

**Layer 1** checks that the agent followed the protocol — did it load context? Does the plan have steps? Did execution produce results, not just errors?

**Layer 2** checks output against measurable criteria — regex patterns (e.g. `https?://` to verify URLs exist) and keyword presence (all must appear, case-insensitive).

**Layer 3** sends the output to a separate LLM (any OpenAI-compatible or Anthropic endpoint) to assess semantic quality: factual grounding, completeness, coherence, hallucination risk. Only runs on criteria explicitly marked `semantic: true`. Fail-open — if the judge is unreachable, Layer 2 results stand.

## How It Works

```
1. User sends a task
2. Agent plans → calls task_eval(phase=1) with criteria
3. Agent researches → calls task_eval(phase=2)
4. Agent executes → calls task_eval(phase=3) with output
   ├── PASS → agent delivers to user
   └── FAIL → plugin injects failure reasons, agent retries (max 2)
              └── still failing → ESCALATE to user
5. Agent commits → task_eval(phase=6) clears state on PASS
```

If the agent tries to respond before passing evaluation, the outbound gate intercepts the message — in `strict` mode, it replaces the content with a placeholder and saves the original for recovery on the next turn.

## Evaluation Criteria

Define what "done" looks like. Each criterion can use any combination of checks:

```jsonc
[
  // Structural: regex pattern
  { "id": "has-url", "text": "Output includes a source URL", "pattern": "https?://" },

  // Keyword: all must appear
  { "id": "covers-topic", "text": "Mentions pricing and availability", "keywords": ["pricing", "availability"] },

  // Semantic: LLM judge evaluates quality
  { "id": "accurate", "text": "Data is factually correct, not fabricated", "semantic": true },

  // Combined: pattern for structure + semantic for quality
  { "id": "has-real-data", "text": "Contains real statistics with sources", "pattern": "\\d+%", "semantic": true },

  // Optional: failure is a warning, not a block
  { "id": "nice-formatting", "text": "Uses markdown tables", "keywords": ["---|"], "required": false }
]
```

## Architecture

```
User Message
     │
     ▼
┌─ before_prompt_build ─────────────────────────┐
│  Auto-search memory files for context          │
│  Detect side conversations during active loops │
│  Inject retry failure context                  │
│  Inject active task criteria checklist         │
│  Inject service health alerts                  │
└────────────────────────────────────────────────┘
     │
     ▼
┌─ LLM + Agent Logic ───────────────────────────┐
│  llm_input ──────── capture model/provider     │
│  before_tool_call ── inject criteria + pipeline│
│                      output paths into spawns  │
│  after_tool_call ─── track context, error      │
│                      loops, spawn→step mapping │
│  tool_result_persist ── annotate results       │
│                         with eval warnings     │
└────────────────────────────────────────────────┘
     │
     ▼
┌─ task_eval (agent calls this tool) ────────────┐
│  Layer 1: Phase structural checks              │
│  Layer 2: Regex / keyword matching             │
│  Layer 3: LLM-as-Judge (semantic criteria)     │
│  → PASS / FAIL / ESCALATE                      │
└────────────────────────────────────────────────┘
     │
     ▼
┌─ message_sending (outbound gate) ──────────────┐
│  Gate 0: Long response warning                 │
│  Gate 1: Context loading enforcement           │
│  Gate 2: Repetition detection (Jaccard > 0.7)  │
│  Gate 3: Criteria enforcement                  │
│  Gate 4: Pipeline self-step output enforcement │
└────────────────────────────────────────────────┘
     │
     ▼
  User receives message
```

## Configuration

All settings are optional. Defaults work out of the box.

```jsonc
{
  "plugins": {
    "entries": {
      "zpokenclaw": {
        "enabled": true,
        "config": {
          // Enforcement: "strict" (block), "soft" (warn), "audit" (log only)
          "mode": "strict",

          // Max retries per phase before escalating to user
          "maxIterations": 2,

          // Toggle individual features
          "enableOutboundGate": true,
          "enableContextInjection": true,
          "enableDelegationGate": true,
          "enableToolResultGate": true,
          "enableHealthMonitor": true,

          // LLM-as-Judge (Layer 3)
          "enableLlmJudge": true,
          "judgeProvider": "your-provider-key",    // key from models.providers
          "judgeModel": "your-model-id",
          "judgeTimeoutMs": 30000,
          "judgeConfidenceThreshold": 0.7          // min confidence to fail a criterion
        }
      }
    }
  }
}
```

### Enforcement Modes

| Mode | Unmet criteria | Repetition detected | Missing context |
|------|---------------|---------------------|-----------------|
| **strict** | Replace message, save for recovery | Block | Block |
| **soft** | Append warning to message | Append warning | Append warning |
| **audit** | Log only, pass through | Log only | Log only |

### LLM Judge Setup

The judge reads its endpoint from your existing `models.providers` config. Point `judgeProvider` at any configured provider:

- **OpenAI-compatible** (llama.cpp, vLLM, Ollama, etc.) — auto-detected, uses `/chat/completions`
- **Anthropic** — auto-detected, uses `/v1/messages` with `x-api-key`

The API format is resolved from the provider's `api` field. No extra configuration needed.

## Commands

Control the eval loop from chat:

| Command | What it does |
|---------|-------------|
| `/loop` | Show status: phase, iteration, criteria checklist, judge verdict |
| `/stop` | Abort the loop, clear state, return to normal |
| `/retry` | Reset iteration count — allow more attempts |
| `/skip` | Override the outbound gate once (single-use) |
| `/pipeline` | Show pipeline execution status with step-by-step details |

## Execution Pipelines (Phase E)

For multi-step tasks requiring parallel sub-agents and structured data transfer, the plugin provides a **pipeline executor** that separates planning (LLM) from scheduling (system).

```
Agent calls pipeline_define({steps: [...]})
     │
     ▼
┌─ Pipeline Executor (mechanical, no LLM) ──────┐
│  1. Resolve execution order (topological sort) │
│  2. Spawn ready steps in parallel              │
│  3. Collect structured JSON outputs from disk  │
│  4. Validate against output schemas            │
│  5. Advance when dependencies are met          │
│  6. Retry failed steps or escalate             │
│  7. Signal completion → agent calls task_eval  │
└────────────────────────────────────────────────┘
```

### How it works

1. **Agent defines a pipeline** with `pipeline_define` — steps, dependencies, output schemas
2. **Executor injects spawn instructions** into each turn via `before_prompt_build`
3. **Sub-agents write structured JSON** to `.pipeline/{id}/{step}.output.json`
4. **Executor collects and validates** output files on each cycle
5. **Parallel steps** run simultaneously (up to gateway concurrency limit)
6. **Crash recovery** — pipeline state persists in files; any session can resume

### Example

```typescript
pipeline_define({
  steps: [
    { id: "search-aws", task: "Search AWS pricing...", dependsOn: [],
      mode: "subagent", output: [{name: "results", type: "array", required: true}] },
    { id: "search-gcp", task: "Search GCP pricing...", dependsOn: [],
      mode: "subagent", output: [{name: "results", type: "array", required: true}] },
    { id: "compare", task: "Compare providers using step outputs.", dependsOn: ["search-aws", "search-gcp"],
      mode: "self", output: [{name: "comparison", type: "string", required: true}] }
  ],
  maxDurationSeconds: 1800
})
```

Steps `search-aws` and `search-gcp` run in parallel. When both complete, `compare` runs in the parent context with access to their structured output files.

### Data transfer

Sub-agents write to `.pipeline/{pipelineId}/{stepId}.output.json`:
```json
{"status": "complete", "data": {"results": [...]}, "timestamp": "2026-03-30T14:22:00Z"}
```

Output is validated against the declared schema. Dependent steps receive field-level summaries in their prompt + full data file paths.

## Tools

### `task_eval`

The evaluation gate. The agent calls this at every phase boundary.

| Parameter | Type | When | Description |
|-----------|------|------|-------------|
| `phase` | `0-6` | Always | Current phase |
| `original_request` | `string` | Phase 1 | User's original ask |
| `criteria` | `Criterion[]` | Phase 1 | Success criteria |
| `output_summary` | `string` | Always | Text to evaluate |

Returns `PASS`, `FAIL` (with specific unmet criteria and fix instructions), or `ESCALATE` (max iterations exceeded).

### `task_clear`

Manually clear the active evaluation state. Use when a task is abandoned or the loop isn't needed.

### `pipeline_define`

Declare an execution pipeline with steps, dependencies, and output schemas. Validates the DAG (cycle detection via topological sort), creates pipeline state, and links it to the active task.

| Parameter | Type | Description |
|-----------|------|-------------|
| `steps` | `PipelineStep[]` | Steps with id, task, dependsOn, mode, output schema |
| `maxDurationSeconds` | `number` | Pipeline-level timeout (default: 1800) |

### `pipeline_status`

Show current pipeline execution state — step-by-step status, completion info, what's blocked.

### `pipeline_abort`

Cancel the running pipeline. Running sub-agents finish on their own but results aren't collected.

### `task_create` / `task_list` / `task_switch`

Multi-task management. Create concurrent tasks, list all with status, switch active task per session.

## Hooks

| Hook | When | What |
|------|------|------|
| `before_prompt_build` | Every turn | Inject context, pipeline status, side-conversation detection, recovery |
| `message_sending` | Before delivery | 5-gate outbound enforcement (Gate 4: pipeline self-step) |
| `before_tool_call` | Sub-agent spawn | Auto-inject model + criteria + pipeline output path |
| `llm_input` | Before LLM call | Capture active model for propagation |
| `after_tool_call` | After any tool | Track context, error loops, pipeline spawn→step mapping |
| `tool_result_persist` | Tool result saved | Annotate with eval warnings |
| `subagent_ended` | Sub-agent done | Track outcomes + route to pipeline executor |

## Health Monitor

Background service that probes endpoints every 15 minutes. Alerts are injected into agent context when services go down.

Three probe types:
- **`systemd`** — `systemctl is-active <unit>`
- **`port`** — TCP connect (5s timeout)
- **`http`** — GET request (10s timeout)

Alerts after 2 consecutive failures. Configurable via `getDefaultChecks()`.

## Project Structure

```
zpokenclaw/
├── index.ts                     Entry point — registers everything
├── state.ts                     Task state persistence (+ pipelineId)
├── eval-engine.ts               Layer 2: regex/keyword engine
├── llm-judge.ts                 Layer 3: LLM-as-Judge
├── phase-checks.ts              Layer 1: structural phase checks
├── turn-state.ts                Per-turn flags + repetition detection + pipeline step tracking
├── task-registry.ts             Multi-task registry with file locking
├── memory-search.ts             Zero-LLM memory file search
├── tools/
│   ├── task-eval.ts             task_eval + task_clear tools
│   ├── task-mgmt.ts             task_create, task_list, task_switch
│   └── pipeline-tools.ts        pipeline_define, pipeline_status, pipeline_abort
├── pipeline/
│   ├── pipeline-types.ts        Data model (PipelineStep, PipelineState, StepOutput)
│   ├── pipeline-state.ts        Atomic read/write of .pipeline/{id}/state.json
│   ├── pipeline-data.ts         Output file I/O, schema validation, field-level summaries
│   └── pipeline-executor.ts     Scheduling engine (topological sort, spawn, collect, retry)
├── hooks/
│   ├── before-prompt-build.ts   Context injection + pipeline status + recovery
│   ├── message-sending.ts       Outbound gate (5 gates, incl. pipeline self-step)
│   ├── before-tool-call.ts      Sub-agent criteria + pipeline output path injection
│   ├── llm-input.ts             Model capture
│   ├── after-tool-call.ts       Error loops + pipeline spawn→step mapping
│   ├── tool-result-persist.ts   Result annotation
│   └── subagent-ended.ts        Sub-agent tracking + pipeline step routing
├── commands/
│   └── loop-commands.ts         /loop /stop /retry /skip /pipeline
├── services/
│   └── health-monitor.ts        Background health probing
├── openclaw.plugin.json         Plugin manifest + config schema
├── package.json
├── tsconfig.json
└── LICENSE
```

## Requirements

- [OpenClaw](https://openclaw.ai) v2026.2+
- Node.js 18+ (native `fetch`, `AbortController`, `crypto`)

## Acknowledgments

Built on [OpenClaw](https://openclaw.ai) — the plugin SDK, hook system, agent runtime, and session architecture are what make this level of agent instrumentation possible without forking the runtime.

Layer 3 (LLM-as-Judge) applies the idea from [Judging LLM-as-a-Judge (NeurIPS 2023)](https://arxiv.org/abs/2306.05685) that a separate model can reliably evaluate another model's output. The specific implementation — fail-open, confidence thresholds, content-hash caching, dual API format support — is original to this plugin.

## License

[MIT](LICENSE)
