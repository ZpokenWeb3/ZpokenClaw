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
import { readState, writeState, addEscalation } from "../state.js";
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
    // Sets turn-state flag consumed by tool_result_persist + before_prompt_build
    if (event.toolName === "exec" && event.result) {
      const resultStr = typeof event.result === "string" ? event.result : JSON.stringify(event.result);
      const hasError = resultStr.includes("error") || resultStr.includes("Error") ||
                       resultStr.includes("Traceback") || resultStr.includes("exit code");
      if (hasError) {
        recordError(resultStr);
        const rep = isRepeatedError(resultStr);
        if (rep.repeated && rep.count >= 3) {
          // Flag for tool_result_persist + before_prompt_build to act on
          markErrorLoopBroken(rep.count);

          api.logger.warn?.(
            `oc12-eval-loop: ERROR LOOP DETECTED (${rep.count}x) — flagged for breaker injection`
          );

          // Add escalation to state
          const workspaceDir = api.resolvePath?.(".") ?? process.cwd();
          const state = readState(workspaceDir);
          if (state?.active) {
            addEscalation(state, "error_loop",
              `Same exec error repeated ${rep.count} times. Agent forced to change approach.`);
            writeState(workspaceDir, state);
          }
        } else if (rep.repeated) {
          api.logger.warn?.(
            `oc12-eval-loop: error repeat detected (${rep.count}x) — approaching loop threshold`
          );
        }
      }
    }

    // Pipeline: map childSessionKey → stepId on sessions_spawn result (Phase E)
    if (event.toolName === "sessions_spawn") {
      const pendingStepId = getPendingPipelineStepId();
      const result = event.result as Record<string, unknown> | undefined;
      const childSessionKey = result?.childSessionKey as string | undefined;
      if (pendingStepId && childSessionKey) {
        const workspaceDir = api.resolvePath?.(".") ?? process.cwd();
        const state = readState(workspaceDir);
        if (state?.pipelineId) {
          recordStepChildSession(workspaceDir, state.pipelineId, pendingStepId, childSessionKey);
          api.logger.info?.(`oc12-eval-loop: pipeline step "${pendingStepId}" mapped to child ${childSessionKey.slice(-12)}`);
        }
        clearPendingPipelineStepId();
      }
    }
  }, { priority: 50 });
}
