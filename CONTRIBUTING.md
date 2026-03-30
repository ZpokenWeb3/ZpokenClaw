# Contributing to ZpokenClaw

## Architecture Principles

1. **Single plugin, end-to-end enforcement.** All evaluation logic (phase checks, pattern matching, LLM judge, circuit breakers, outbound gates) lives in this one plugin. Don't split enforcement across plugins — the eval loop must own the full chain from criteria definition to delivery gate.

2. **Hooks are the composability layer.** Every integration point uses OpenClaw's hook system. Hooks fire in plugin load order with explicit priority. New behavior should be a new hook or an extension of an existing one — not a monkey-patch.

3. **Fail-open by default.** If the judge is unreachable, if a hook throws, if state is corrupted — the agent continues. Never block delivery due to infrastructure failure. Make failures visible (circuit breaker, logs, alerts) but don't halt the agent.

4. **File-based state, no database.** Task state, pipeline state, service state — all JSON files in the plugin's `stateDir`. This enables crash recovery (any session can resume), zero dependencies, and easy debugging (`cat .task_state.json`).

5. **Mechanical execution, not LLM orchestration.** The pipeline executor is a scheduler, not a planner. It runs topological sort, spawns steps, collects outputs, validates schemas. The LLM decides *what* to do; the executor decides *when* and *how* to run it.

## Code Conventions

- **TypeScript strict mode.** All code is TypeScript with strict checks enabled.
- **No classes.** Use plain functions and interfaces. State is passed explicitly or read from files.
- **Log prefix.** All log messages start with `zpokenclaw:` or `zpokenclaw-{service}:` for grepability.
- **Hook registration.** Each hook is in its own file under `hooks/`. The file exports a single `register*Hook(api)` function called from `index.ts`.
- **Tools.** Each tool file under `tools/` exports a `register*Tools(api, ...config)` function.
- **Services.** Background services under `services/` export a `register*` function that calls `api.registerService()`.

## Adding a New Feature

1. Decide if it's a **hook extension**, **new tool**, or **new service**.
2. Create the file in the appropriate directory.
3. Export a registration function and wire it in `index.ts`.
4. Add a config toggle in `openclaw.plugin.json` (pattern: `enable<Feature>: boolean, default: true`).
5. Update `CHANGELOG.md` under an `[Unreleased]` section.
6. Update `README.md` if the feature is user-facing.

## Testing

Run the gateway with `mode: "audit"` to observe without blocking. Check logs for `zpokenclaw:` prefixed messages. Use `/loop` in chat to inspect eval state. Use `/pipeline` to inspect pipeline state.

## Commit Messages

Use imperative mood. Lead with the scope:

```
Phase X: Short description of what changed
Fix: What was broken and how it's fixed
Refactor: What was reorganized and why
```

## Security

- Never commit API keys, tokens, or credentials.
- Never hardcode hostnames, ports, or user-specific paths in source code.
- Service checks and endpoints should be configured at runtime via `service-state.json` or plugin config.
