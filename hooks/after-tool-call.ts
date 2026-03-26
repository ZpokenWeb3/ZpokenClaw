/**
 * after_tool_call hook — tracks memory_search usage + error loop detection.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  markMemorySearchCalled,
  markContextToolCalled,
  isContextTool,
  recordError,
  isRepeatedError,
} from "../turn-state.js";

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

    // Track exec errors for loop detection
    if (event.toolName === "exec" && event.result) {
      const resultStr = typeof event.result === "string" ? event.result : JSON.stringify(event.result);
      const hasError = resultStr.includes("error") || resultStr.includes("Error") ||
                       resultStr.includes("Traceback") || resultStr.includes("exit code");
      if (hasError) {
        recordError(resultStr);
        const rep = isRepeatedError(resultStr);
        if (rep.repeated) {
          api.logger.warn?.(
            `zpokenclaw: ERROR LOOP DETECTED — same error seen ${rep.count} times. ` +
            `Agent should try a different approach or escalate.`
          );
        }
      }
    }
  });
}
