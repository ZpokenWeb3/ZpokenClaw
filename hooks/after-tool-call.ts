/**
 * after_tool_call hook — tracks memory_search usage + error loop detection.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { markMemorySearchCalled, recordError, isRepeatedError } from "../turn-state.js";

export function registerAfterToolCallHook(api: OpenClawPluginApi) {
  api.on("after_tool_call", (event, ctx) => {
    if (event.toolName === "memory_search") {
      markMemorySearchCalled();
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
            `oc12-eval-loop: ERROR LOOP DETECTED — same error seen ${rep.count} times. ` +
            `Agent should try a different approach or escalate.`
          );
        }
      }
    }
  });
}
