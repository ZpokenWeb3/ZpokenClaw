/**
 * before_tool_call hook — v2 rewrite.
 *
 * On sessions_spawn:
 * 1. Inject captured session model into params (user's model choice propagates)
 * 2. Enforce mode: "run" (result returns to orchestrator for evaluation)
 * 3. Inject active criteria into task prompt (if not already mentioned)
 *
 * Session-scope aware — only injects criteria from owner session.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, isOwnerSession } from "../state.js";
import { getCapturedModel } from "../turn-state.js";

export function registerBeforeToolCallHook(api: OpenClawPluginApi) {
  api.on("before_tool_call", (event, ctx) => {
    try {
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
          api.logger.info?.(`oc12-eval-loop: injecting session model into spawn: ${params.model}`);
        }
      }

      // =================================================================
      // 2. ENFORCE MODE: "run" — results return to orchestrator
      // =================================================================
      if (params.mode !== "run") {
        params.mode = "run";
        modified = true;
        api.logger.info?.("oc12-eval-loop: enforcing mode=run for sub-agent spawn");
      }

      // =================================================================
      // 3. CRITERIA INJECTION — append output requirements to task prompt
      // =================================================================
      const workspaceDir = api.resolvePath?.(".") ?? process.cwd();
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
                api.logger.info?.(`oc12-eval-loop: injected ${unmetCriteria.length} criteria into spawn task`);
              }
            }
          }
        }
      }

      if (modified) {
        return { params };
      }
    } catch (err) {
      api.logger.warn?.(`oc12-eval-loop: before_tool_call error: ${String(err)}`);
    }
  }, { priority: 50 });
}
