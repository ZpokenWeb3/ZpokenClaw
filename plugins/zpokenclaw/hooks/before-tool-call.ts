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

export function registerBeforeToolCallHook(api: OpenClawPluginApi) {
  api.on("before_tool_call", (event, ctx) => {
    try {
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
