/**
 * subagent_ended hook — tracks sub-agent completion outcomes.
 *
 * Records outcome (ok/error/timeout/killed) in task state so the orchestrator
 * can see what happened when it evaluates the sub-agent's result.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, writeState, type SubagentOutcome } from "../state.js";

export function registerSubagentEndedHook(api: OpenClawPluginApi) {
  api.on("subagent_ended", (event, ctx) => {
    try {
      const workspaceDir = api.resolvePath?.(".") ?? process.cwd();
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
      writeState(workspaceDir, state);

      if (outcome === "error" || outcome === "timeout" || outcome === "killed") {
        api.logger.warn?.(
          `oc12-eval-loop: sub-agent ${childKey} ended with ${outcome}` +
          (reason ? `: ${reason}` : "")
        );
      } else {
        api.logger.info?.(
          `oc12-eval-loop: sub-agent ${childKey} completed (${outcome})` +
          (duration ? ` in ${duration}ms` : "")
        );
      }
    } catch (err) {
      api.logger.warn?.(`oc12-eval-loop: subagent_ended error: ${String(err)}`);
    }
  });
}
