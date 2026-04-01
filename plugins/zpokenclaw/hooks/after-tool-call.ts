/**
 * after_tool_call hook — tracks context tools, memory_search, and error loops.
 *
 * NOTE: after_tool_call returns void per SDK (line 526 of types.d.ts).
 * It CANNOT modify tool results. Error loop breaking is done via:
 * - tool_result_persist (appends breaker text to persisted result)
 * - before_prompt_build (injects breaker context into next prompt)
 * State flags set here are consumed by those hooks.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  markMemorySearchCalled,
  markContextToolCalled,
  isContextTool,
  recordError,
  isRepeatedError,
  markErrorLoopBroken,
  getPendingPipelineStepId,
  clearPendingPipelineStepId,
} from "../turn-state.js";
import { readState, writeState, addEscalation, recordExecError, clearExecErrors } from "../state.js";
import { recordStepChildSession } from "../pipeline/pipeline-executor.js";

/** Shell commands that indicate context-loading (grep, find, cat, head, etc.) */
const EXEC_CONTEXT_PATTERNS = /\b(grep|rg|find|cat|head|tail|less|ag|ack|fd|fzf|search|read)\b/;

export function registerAfterToolCallHook(api: OpenClawPluginApi) {
  api.on("after_tool_call", (event, ctx) => {
    // Track memory_search specifically
    if (event.toolName === "memory_search") {
      markMemorySearchCalled();
    }

    // Track all context-loading tools
    if (isContextTool(event.toolName)) {
      markContextToolCalled(event.toolName);
    }

    // Track exec commands that look like context search
    if (event.toolName === "exec" && event.params) {
      const cmd = String((event.params as Record<string, unknown>).command ?? "");
      if (EXEC_CONTEXT_PATTERNS.test(cmd)) {
        markContextToolCalled("exec:" + cmd.split(/\s+/)[0]);
      }
    }

    // Track exec errors for loop detection (Gap #3)
    // Uses BOTH turn-state (for within-turn detection) AND persistent state
    // (for cross-turn detection in cron/heartbeat cycles).
    if (event.toolName === "exec" && event.result) {
      const resultStr = typeof event.result === "string" ? event.result : JSON.stringify(event.result);
      const hasError = resultStr.includes("error") || resultStr.includes("Error") ||
                       resultStr.includes("Traceback") || resultStr.includes("exit code");
      if (hasError) {
        recordError(resultStr);

        // ── Turn-state detection (same turn, fast loop) ──
        const rep = isRepeatedError(resultStr);
        if (rep.repeated && rep.count >= 3) {
          markErrorLoopBroken(rep.count);
          api.logger.warn?.(
            `zpokenclaw: ERROR LOOP DETECTED (${rep.count}x) — flagged for breaker injection`
          );
        }

        // ── Persistent state detection (cross-turn, survives cron cycles) ──
        const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
        const state = readState(workspaceDir);
        if (state?.active) {
          const fp = resultStr.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 200);
          const persistentCount = recordExecError(state, fp);

          if (persistentCount >= 3) {
            // 3+ across turns: full breaker
            markErrorLoopBroken(persistentCount);
            addEscalation(state, "error_loop",
              `Same exec error repeated ${persistentCount} times (across turns). Agent forced to change approach.`);
            api.logger.warn?.(
              `zpokenclaw: PERSISTENT ERROR LOOP (${persistentCount}x across turns) — breaker + escalation`
            );
          } else if (persistentCount >= 2) {
            // 2+ across turns: escalate to user (don't just log!)
            const alreadyEscalated = state.pendingEscalations?.some(
              e => e.type === "error_loop" && !e.delivered
            );
            if (!alreadyEscalated) {
              addEscalation(state, "error_loop",
                `Exec error repeated ${persistentCount} times across turns. Likely stuck in a loop — needs attention.`);
              api.logger.warn?.(
                `zpokenclaw: error repeat (${persistentCount}x across turns) — escalated to user`
              );
            }
          }

          writeState(workspaceDir, state);
        }
      } else {
        // Successful exec — clear persistent error counter
        const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
        const state = readState(workspaceDir);
        if (state?.active && state.consecutiveExecErrors > 0) {
          clearExecErrors(state);
          writeState(workspaceDir, state);
        }
      }
    }

    // Pipeline: map childSessionKey → stepId on sessions_spawn result (Phase E)
    if (event.toolName === "sessions_spawn") {
      const pendingStepId = getPendingPipelineStepId();
      const result = event.result as Record<string, unknown> | undefined;
      const childSessionKey = result?.childSessionKey as string | undefined;
      if (pendingStepId && childSessionKey) {
        const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
        const state = readState(workspaceDir);
        if (state?.pipelineId) {
          recordStepChildSession(workspaceDir, state.pipelineId, pendingStepId, childSessionKey);
          api.logger.info?.(`zpokenclaw: pipeline step "${pendingStepId}" mapped to child ${childSessionKey.slice(-12)}`);
        }
        clearPendingPipelineStepId();
      }
    }
  }, { priority: 50 });
}
