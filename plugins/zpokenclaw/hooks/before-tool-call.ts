/**
 * before_tool_call hook — v2 rewrite.
 *
 * Handles two tool types:
 *
 * web_search: Phase-aware mode injection
 *   - Phase 2 (RESEARCH) → mode=deep (full crawl)
 *   - All other phases → mode=quick (snippets only)
 *   - Explicit mode param overrides auto-selection
 *
 * sessions_spawn:
 *   1. Inject captured session model into params
 *   2. Enforce mode: "run"
 *   3. Inject active criteria into task prompt
 *
 * Session-scope aware — only injects for owner session.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, isOwnerSession } from "../state.js";
import { getPendingSpawnStep } from "../pipeline/pipeline-executor.js";
import { setPendingPipelineStepId } from "../turn-state.js";
import { getCapturedModel } from "../turn-state.js";
import { getAgentType, buildTypeInstructions } from "../agent-types.js";

/** Phases where deep search is appropriate */
const DEEP_SEARCH_PHASES = new Set([2]); // Phase 2 = RESEARCH

/** Patterns that suggest the agent is brute-forcing API calls sequentially
 *  when it should use pipeline/sub-agents/checkpointing. */
const SEQUENTIAL_API_PATTERNS = [
  // GitHub API calls in a loop
  /\bfor\b.*\b(gh\s+api|curl.*api\.github)\b/i,
  /\bwhile\b.*\b(gh\s+api|curl.*api)\b/i,
  // Explicit loop over entities
  /\bfor\s+\w+\s+in\b.*\b(gh|curl|wget|fetch)\b/i,
];

/** Detect if an exec command is a sequential API loop that should be pipelined. */
function isSequentialApiLoop(command: string): boolean {
  return SEQUENTIAL_API_PATTERNS.some(p => p.test(command));
}

/** Count how many exec calls have been made this turn without checkpointing. */
let _execCallsWithoutCheckpoint = 0;
const CHECKPOINT_REMINDER_THRESHOLD = 3;

export function resetExecCheckpointCounter(): void {
  _execCallsWithoutCheckpoint = 0;
}

export function registerBeforeToolCallHook(api: OpenClawPluginApi) {
  api.on("before_tool_call", (event, ctx) => {
    try {
      // ═══════════════════════════════════════════════════════════
      // TOOL DENY: Block wasteful exec patterns for data-heavy tasks
      // ═══════════════════════════════════════════════════════════
      if (event.toolName === "exec" || event.toolName === "sandbox_exec") {
        const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
        const state = readState(workspaceDir);
        const cmd = String((event.params as Record<string, unknown>)?.command ?? "");

        if (state?.active && cmd) {
          // Block sequential API loops — should use pipeline/sub-agents
          if (isSequentialApiLoop(cmd) && cmd.length > 200) {
            api.logger.warn?.(
              `zpokenclaw: TOOL BLOCKED — sequential API loop detected, should use pipeline/sub-agents`
            );
            return {
              block: true,
              blockReason: [
                `[zpokenclaw] BLOCKED: This command runs API calls in a sequential loop.`,
                `For data-heavy tasks, you MUST use one of:`,
                `  1. pipeline_define — create parallel steps, one per entity/source`,
                `  2. sessions_spawn — delegate each entity to a sub-agent`,
                `  3. At minimum, write a script that saves results to files incrementally`,
                ``,
                `Sequential API loops in a single exec are fragile:`,
                `  - If the session is interrupted, ALL data is lost`,
                `  - Rate limits cause the entire batch to fail`,
                `  - No checkpointing means no recovery`,
                ``,
                `Rewrite your approach to checkpoint results per entity.`,
              ].join("\n"),
            };
          }

          // Track exec calls without checkpoint writes
          const isCheckpointWrite = />\s*[\w/.-]+\.json|tee\s|cat\s*>|write.*file/i.test(cmd);
          if (isCheckpointWrite) {
            _execCallsWithoutCheckpoint = 0;
          } else {
            _execCallsWithoutCheckpoint++;
          }

          // After N exec calls without checkpointing, warn (not block)
          if (_execCallsWithoutCheckpoint >= CHECKPOINT_REMINDER_THRESHOLD && state.phase >= 2) {
            api.logger.info?.(
              `zpokenclaw: ${_execCallsWithoutCheckpoint} exec calls without checkpoint — reminder will be injected`
            );
          }
        }
      }

      // ═══════════════════════════════════════════════════════════
      // WEB_SEARCH: Phase-aware mode injection
      // ═══════════════════════════════════════════════════════════
      if (event.toolName === "oc_web_search") {
        const params = { ...(event.params ?? {}) } as Record<string, any>;

        // Only inject if mode is not explicitly set by the agent
        if (!params.mode) {
          const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
          const state = readState(workspaceDir);

          if (state?.active) {
            const mode = DEEP_SEARCH_PHASES.has(state.phase) ? "deep" : "quick";
            params.mode = mode;
            api.logger.info?.(`zpokenclaw: web_search mode=${mode} (phase ${state.phase})`);
            return { params };
          }
        }
        return;
      }

      // ═══════════════════════════════════════════════════════════
      // SESSIONS_SPAWN: Model + criteria injection
      // ═══════════════════════════════════════════════════════════
      if (event.toolName !== "sessions_spawn") return;

      const params = { ...(event.params ?? {}) } as Record<string, any>;
      let modified = false;

      // =================================================================
      // 1. MODEL INJECTION — propagate session model to sub-agents
      // =================================================================
      if (!params.model) {
        const { model, provider } = getCapturedModel();
        if (model && provider) {
          params.model = `${provider}/${model}`;
          modified = true;
          api.logger.info?.(`zpokenclaw: injecting session model into spawn: ${params.model}`);
        }
      }

      // =================================================================
      // 2. ENFORCE MODE: "run" — results return to orchestrator
      // =================================================================
      if (params.mode !== "run") {
        params.mode = "run";
        modified = true;
        api.logger.info?.("zpokenclaw: enforcing mode=run for sub-agent spawn");
      }

      // =================================================================
      // 3. AGENT TYPE INJECTION — role-specific tools + behavior rules
      // =================================================================
      if (typeof params.task === "string") {
        const typeMatch = params.task.match(/\[type:(\w+)\]/i);
        if (typeMatch) {
          const typeId = typeMatch[1].toLowerCase();
          const agentType = getAgentType(typeId);
          if (agentType) {
            params.task = params.task.replace(/\[type:\w+\]/i, "").trim();
            params.task += buildTypeInstructions(agentType);
            modified = true;
            api.logger.info?.(`zpokenclaw: injected agent type "${typeId}" (${agentType.tools.length} tools) into spawn`);
          }
        }
      }

      // =================================================================
      // 4. CRITERIA INJECTION — append output requirements to task prompt
      // =================================================================
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (ctx as any).sessionKey;

      // Only inject criteria if this spawn is from the owner session
      if (isOwnerSession(workspaceDir, sessionKey)) {
        const state = readState(workspaceDir);

        if (state?.active && state.criteria?.length > 0) {
          const task = params.task;
          if (typeof task === "string" && task) {
            const unmetCriteria = state.criteria.filter(c => c.status !== "pass");
            if (unmetCriteria.length > 0) {
              // Check if criteria keywords already appear in the task prompt
              const taskLower = task.toLowerCase();
              const alreadyMentioned = unmetCriteria.filter(c => {
                if (c.keywords) {
                  return c.keywords.some(k => taskLower.includes(k.toLowerCase()));
                }
                return taskLower.includes(c.text.toLowerCase());
              });

              // Only inject if most criteria aren't already mentioned
              if (alreadyMentioned.length < unmetCriteria.length * 0.7) {
                const requirements = unmetCriteria
                  .map(c => `- ${c.text}`)
                  .join("\n");

                params.task = `${task}\n\nIMPORTANT — Your output MUST include the following:\n${requirements}\n\nReturn these specific data points in your response. If you cannot find the data, explicitly state what is missing and why.`;
                modified = true;
                api.logger.info?.(`zpokenclaw: injected ${unmetCriteria.length} criteria into spawn task`);
              }
            }
          }

          // Pipeline: inject output path + tag pending step for after_tool_call mapping
          if (state?.pipelineId) {
            const stepCtx = getPendingSpawnStep(workspaceDir, state.pipelineId);
            if (stepCtx) {
              params.task = (params.task ?? "") + "\n\n" + stepCtx.outputInstructions;
              setPendingPipelineStepId(stepCtx.stepId);
              modified = true;
              api.logger.info?.(`zpokenclaw: injected pipeline step "${stepCtx.stepId}" output path into spawn`);
            }
          }
        }
      }

      if (modified) {
        return { params };
      }
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: before_tool_call error: ${String(err)}`);
    }
  }, { priority: 50 });
}
