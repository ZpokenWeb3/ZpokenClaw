/**
 * subagent_ended hook — tracks sub-agent completion outcomes.
 *
 * Records outcome (ok/error/timeout/killed) in task state so the orchestrator
 * can see what happened when it evaluates the sub-agent's result.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, writeState, addEscalation, touchActivity, type SubagentOutcome } from "../state.js";
import { onStepSubagentEnded } from "../pipeline/pipeline-executor.js";

export function registerSubagentEndedHook(api: OpenClawPluginApi) {
  api.on("subagent_ended", (event, ctx) => {
    try {
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const state = readState(workspaceDir);

      if (!state?.active) return;

      const childKey = (event as any).childSessionKey
        ?? (ctx as any).childSessionKey
        ?? "unknown";
      const outcome = (event as any).outcome ?? (event as any).reason ?? "unknown";
      const reason = (event as any).reason;
      const duration = (event as any).durationMs ?? (event as any).duration;

      const result: SubagentOutcome = {
        childSessionKey: String(childKey),
        outcome: String(outcome),
        reason: reason ? String(reason) : undefined,
        duration: typeof duration === "number" ? duration : undefined,
        timestamp: new Date().toISOString(),
      };

      state.subagentResults[result.childSessionKey] = result;

      // Cap subagentResults at 20 entries
      const MAX_SUBAGENT_RESULTS = 20;
      const keys = Object.keys(state.subagentResults);
      if (keys.length > MAX_SUBAGENT_RESULTS) {
        // Sort by timestamp, drop oldest
        const sorted = keys.sort((a, b) => {
          const ta = state.subagentResults[a].timestamp ?? "";
          const tb = state.subagentResults[b].timestamp ?? "";
          return ta.localeCompare(tb);
        });
        const toDrop = sorted.slice(0, keys.length - MAX_SUBAGENT_RESULTS);
        for (const k of toDrop) delete state.subagentResults[k];
      }

      touchActivity(state);

      // Pipeline step completion tracking (Phase E)
      if (state.pipelineId) {
        onStepSubagentEnded(workspaceDir, state, String(childKey), String(outcome), reason ? String(reason) : undefined);
      }

      if (outcome === "error" || outcome === "timeout" || outcome === "killed") {
        // Track failure with retry count PER OPERATION (Gap #2)
        // Reset count if a different sub-agent failed (different operation)
        const prev = state.lastSubagentFailure;
        const isSameOperation = prev && prev.childSessionKey === String(childKey);
        const retryCount = isSameOperation ? prev.retryCount + 1 : 1;

        state.lastSubagentFailure = {
          childSessionKey: String(childKey),
          outcome: String(outcome),
          reason: reason ? String(reason) : undefined,
          retryCount,
          timestamp: new Date().toISOString(),
        };

        // After 2 retries of the SAME operation, escalate
        if (retryCount >= 2) {
          addEscalation(state, "subagent_failed",
            `Sub-agent ${childKey} failed ${retryCount} times (${outcome}). Manual intervention needed.`);
        }

        api.logger.warn?.(
          `zpokenclaw: sub-agent ${childKey} ended with ${outcome} (retry ${retryCount})` +
          (reason ? `: ${reason}` : "")
        );
      } else {
        // Clear failure tracking on success
        if (state.lastSubagentFailure) {
          state.lastSubagentFailure = undefined;
        }
        api.logger.info?.(
          `zpokenclaw: sub-agent ${childKey} completed (${outcome})` +
          (duration ? ` in ${duration}ms` : "")
        );
      }

      writeState(workspaceDir, state);
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: subagent_ended error: ${String(err)}`);
    }
  }, { priority: 50 });
}
