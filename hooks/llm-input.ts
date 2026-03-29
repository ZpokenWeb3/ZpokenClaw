/**
 * llm_input hook — captures the active model and provider.
 *
 * Fires before each LLM call with the resolved model info.
 * Stores in turn-state for use by before_tool_call (model injection into sub-agents).
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { setCapturedModel } from "../turn-state.js";

export function registerLlmInputHook(api: OpenClawPluginApi) {
  api.on("llm_input", (event, ctx) => {
    try {
      const model = (event as any).model;
      const provider = (event as any).provider;

      if (model && provider) {
        setCapturedModel(String(model), String(provider));
      }
    } catch (err) {
      api.logger.warn?.(`oc12-eval-loop: llm_input error: ${String(err)}`);
    }
  }, { priority: 50 });
}
