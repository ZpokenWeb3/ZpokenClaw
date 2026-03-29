/**
 * tool_result_persist hook — v2 simplified.
 *
 * No longer the primary sub-agent evaluation gate (that role moved to
 * the orchestrator pattern + subagent_ended hook).
 *
 * Still annotates tool results with eval warnings when criteria are active,
 * for non-subagent tools (exec, web_fetch, etc.) that produce data.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { evaluate } from "../eval-engine.js";
import { readState, isOwnerSession } from "../state.js";
import { getErrorLoopBroken } from "../turn-state.js";

export function registerToolResultPersistHook(api: OpenClawPluginApi) {
  api.on("tool_result_persist", (event, ctx) => {
    try {
      const toolName = event.toolName ?? (ctx as any).toolName ?? "";
      const sessionKey = (ctx as any).sessionKey;
      const workspaceDir = api.resolvePath?.(".") ?? process.cwd();

      // Only annotate for owner session
      if (!isOwnerSession(workspaceDir, sessionKey)) return;

      // Skip our own tools
      if (toolName === "task_eval" || toolName === "task_clear") return;

      // ── Error loop breaker (Gap #3) — append to persisted exec result ──
      const errorLoop = getErrorLoopBroken();
      if (errorLoop.broken && toolName === "exec") {
        const message = event.message;
        if (message) {
          const breakerText = `\n\n[ERROR LOOP BROKEN] Same error ${errorLoop.count} times. You MUST try a COMPLETELY DIFFERENT approach. ` +
            `Do NOT retry the same command. (1) Use a different tool (2) Change the approach entirely ` +
            `(3) Escalate to user with what you've tried.`;
          const content = (message as any).content;
          if (typeof content === "string") {
            return { message: { ...message, content: content + breakerText } as any };
          } else if (Array.isArray(content)) {
            return { message: { ...message, content: [...content, { type: "text", text: breakerText }] } as any };
          }
        }
      }

      const state = readState(workspaceDir);
      if (!state?.active || !state.criteria || state.criteria.length === 0) return;

      // Extract text content from tool result
      const message = event.message;
      if (!message) return;

      let resultText = "";
      const content = (message as any).content;
      if (typeof content === "string") {
        resultText = content;
      } else if (Array.isArray(content)) {
        resultText = content
          .filter((block: any) => block?.type === "text" || block?.type === "tool_result")
          .map((block: any) => block.text ?? block.content ?? "")
          .join("\n");
      }

      if (!resultText || resultText.length < 50) return;

      // Evaluate against active criteria
      const result = evaluate(resultText, state.criteria);
      if (result.verdict === "PASS") return;

      // Append warning
      const warning = `\n\n⚠️ EVAL NOTE: Tool output evaluated against task criteria — ${result.failures.length} unmet: ${result.failures.join("; ")}. Verify before using this output as your final answer.`;

      if (typeof content === "string") {
        return { message: { ...message, content: content + warning } as any };
      } else if (Array.isArray(content)) {
        return {
          message: {
            ...message,
            content: [...content, { type: "text", text: warning }],
          } as any,
        };
      }
    } catch (err) {
      api.logger.warn?.(`oc12-eval-loop: tool_result_persist error: ${String(err)}`);
    }
  }, { priority: 50 });
}
