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
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();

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

      const appendices: string[] = [];

      // ── Checkpoint reminder for large exec results during data phases ──
      if (toolName === "exec" && resultText.length > 1000 && (state.phase === 2 || state.phase === 3)) {
        appendices.push(
          `\n\n📌 CHECKPOINT: This exec produced ${resultText.length} chars of data. ` +
          `SAVE this to a file NOW (e.g., exec: cat > workspace/task-data/STEP.json << 'CHECKPOINT'...) ` +
          `before proceeding. If your session is interrupted, unsaved context data is LOST.`
        );
      }

      // Evaluate against active criteria — only during validate+ phases (4+).
      // v2.10: During earlier phases (PLAN/RESEARCH/EXECUTE), tool results
      // can't possibly match final-deliverable criteria (e.g., a gh api
      // response won't contain all 13 engineer names). Annotating every exec
      // result with "6 criteria unmet" is misleading noise that causes the
      // agent to think its approach is wrong and rewrite endlessly.
      if (state.phase >= 4) {
        const result = evaluate(resultText, state.criteria);
        if (result.verdict !== "PASS") {
          appendices.push(
            `\n\n⚠️ EVAL NOTE: Tool output evaluated against task criteria — ${result.failures.length} unmet: ${result.failures.join("; ")}. Verify before using this output as your final answer.`
          );
        }
      }

      if (appendices.length === 0) return;

      const suffix = appendices.join("");
      if (typeof content === "string") {
        return { message: { ...message, content: content + suffix } as any };
      } else if (Array.isArray(content)) {
        return {
          message: {
            ...message,
            content: [...content, { type: "text", text: suffix }],
          } as any,
        };
      }
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: tool_result_persist error: ${String(err)}`);
    }
  }, { priority: 50 });
}
