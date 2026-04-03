/**
 * message_sending hook — v2 rewrite.
 *
 * Final outbound gate. Intercepts messages before delivery to user.
 *
 * Gates:
 * 0. Long response + no task state → soft warning (non-blocking)
 * 1. Memory search enforcement → block/warn if no context loaded
 * 2. Repetition detection → block/warn on loops
 * 3. Task criteria enforcement → REPLACE (not cancel) if criteria unmet
 *    - Skips for side conversations
 *    - Skips for non-owner sessions
 *    - Saves original content in state for recovery
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { quickCheck } from "../eval-engine.js";
import { readState, writeState, isOwnerSession } from "../state.js";
import { getActiveSelfStep, outputFileExists } from "../pipeline/pipeline-executor.js";
import {
  wasContextLoaded,
  getContextSummary,
  recordOutboundMessage,
  isRepetition,
  isSideConversation,
  getProgressMessage,
  setProgressMessage,
  incrementProgressUpdate,
  getProgressSummary,
} from "../turn-state.js";

export type GateMode = "strict" | "soft" | "audit";

/** Messages that should never be gated */
const SKIP_PATTERNS = [
  /^NO_REPLY$/,
  /^HEARTBEAT_OK$/,
  /^\[\[reply_to/,
  /^\[SYSTEM\]/,
  /^⏳/,
  /^🔄/,
  /^♻️/,
  /^🛑/,
  /^⏭/,
];

function isSubstantiveReply(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed.length < 100) return false;
  if (SKIP_PATTERNS.some(p => p.test(trimmed))) return false;
  const progressPatterns = [
    /^(step|phase|working|checking|running|spawning|looking)/i,
    /\.\.\.\s*$/,
    /in progress/i,
  ];
  if (progressPatterns.some(p => p.test(trimmed))) return false;
  return true;
}

/** Longer threshold for Gate 0 — only flag truly substantial responses */
function isLongResponse(content: string): boolean {
  return content.trim().length > 500;
}

export function registerMessageSendingHook(api: OpenClawPluginApi, mode: GateMode) {
  api.on("message_sending", (event, ctx) => {
    try {
      const content = event.content ?? "";
      if (!content.trim()) return;

      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (ctx as any).sessionKey;

      // Skip all gates for non-owner sessions
      if (!isOwnerSession(workspaceDir, sessionKey)) return;

      // Skip all gates for side conversations
      if (isSideConversation()) return;

      // ================================================================
      // Progress Edit-in-Place — edit existing message instead of flooding
      // Only for short progress-like messages. Check for pending escalations
      // first — if escalations exist, skip editing so they get delivered.
      // ================================================================
      const trimmed = content.trim();
      const isProgress = !isSubstantiveReply(content) && trimmed.length > 0 &&
        trimmed.length < 500 && SKIP_PATTERNS.some(p => p.test(trimmed));

      if (isProgress) {
        const state_ = readState(workspaceDir);
        const hasEscalations = state_?.pendingEscalations?.some(
          (e: any) => !e.delivered
        );

        if (!hasEscalations) {
          const progress = getProgressMessage();
          if (progress.messageId && progress.chatId && progress.updateCount < 30) {
            // Edit existing progress message
            try {
              const { editMessageTelegram } = require("openclaw/plugin-sdk");
              if (typeof editMessageTelegram === "function") {
                const summary = getProgressSummary();
                const enriched = summary.lastActivity
                  ? `${trimmed}\n_${summary.lastActivity}_`
                  : trimmed;
                editMessageTelegram(progress.chatId, progress.messageId, enriched);
                incrementProgressUpdate();
                return { cancel: true };
              }
            } catch {
              // editMessageTelegram not available — fall through to normal send
            }
          }
          // First progress message in this turn — let it send normally.
          // We'll capture the messageId in the message_sent hook.
        }
      }

      // ================================================================
      // Escalation Delivery — runs FIRST, before all gates.
      // Escalations MUST reach the user even if Gates 0-2 would block.
      // Appends to content (does not early-return) so gates still run.
      // ================================================================
      const state = readState(workspaceDir);
      let outContent = content;

      if (state?.active && state.pendingEscalations?.length > 0) {
        const undelivered = state.pendingEscalations.filter(e => !e.delivered);
        if (undelivered.length > 0) {
          const escalationLines = undelivered.map(e =>
            `⚠️ [ESCALATION: ${e.type}] ${e.summary}`
          );
          for (const e of undelivered) {
            e.delivered = true;
          }
          if (state.pendingEscalations.length > 10) {
            state.pendingEscalations = state.pendingEscalations.slice(-10);
          }
          writeState(workspaceDir, state);
          outContent = content + `\n\n---\n${escalationLines.join("\n")}`;
        }
      }

      // ================================================================
      // Gate 0: Long response + no task state → soft warning
      // ================================================================
      if (!state?.active && isLongResponse(outContent) && isSubstantiveReply(outContent)) {
        if (mode === "strict" || mode === "soft") {
          const warning = `\n\n💡 _[eval-loop] This response was not validated against success criteria. Consider if task_eval should have been used._`;
          api.logger.info?.("zpokenclaw: Gate 0 — long response without eval state");
          return { content: outContent + warning };
        }
      }

      // ================================================================
      // Gate 1: Context awareness enforcement (always active)
      // ================================================================
      if (isSubstantiveReply(outContent) && !wasContextLoaded()) {
        const warning = `\n\n⚠️ [eval-loop] This reply was sent without loading context first (no memory search, no file reads, no tool-based research). Information may be incomplete or hallucinated.`;

        switch (mode) {
          case "strict":
            api.logger.warn?.("zpokenclaw: Gate 1 BLOCKED — no context loaded (context: " + getContextSummary() + ")");
            // Even when blocking, include escalations if any were appended
            if (outContent !== content) {
              return { content: `⏳ [eval-loop] Loading context before responding...` + `\n\n---\n` + outContent.slice(content.length) };
            }
            return { content: `⏳ [eval-loop] Loading context before responding — search memory, read workspace files, or gather information first...` };
          case "soft":
            api.logger.warn?.("zpokenclaw: Gate 1 WARNING — no context loaded (context: " + getContextSummary() + ")");
            return { content: outContent + warning };
          case "audit":
            api.logger.info?.("zpokenclaw: Gate 1 audit — no context loaded (context: " + getContextSummary() + ")");
            break;
        }
      }

      // ================================================================
      // Gate 2: Repetition detection
      // ================================================================
      if (isSubstantiveReply(outContent)) {
        const rep = isRepetition(outContent);
        if (rep.repeated) {
          const warning = `\n\n⚠️ [eval-loop] REPETITION DETECTED (${rep.count} similar messages). You are looping. Try a different approach or escalate.`;

          switch (mode) {
            case "strict":
              api.logger.warn?.(`zpokenclaw: Gate 2 BLOCKED — repetition (${rep.count}x)`);
              if (outContent !== content) {
                return { content: `🔄 [eval-loop] Loop detected — switching approach...` + `\n\n---\n` + outContent.slice(content.length) };
              }
              return { content: `🔄 [eval-loop] Loop detected — switching approach...` };
            case "soft":
              api.logger.warn?.(`zpokenclaw: Gate 2 WARNING — repetition (${rep.count}x)`);
              return { content: outContent + warning };
            case "audit":
              api.logger.info?.(`zpokenclaw: Gate 2 audit — repetition (${rep.count}x)`);
              break;
          }
        }
        recordOutboundMessage(outContent);
      }

      // ================================================================
      // Gate 2a: REMOVED (v2.10)
      //
      // Previously blocked all substantive messages after session interruption
      // until task_eval passed within 5 minutes. This created a permanent
      // deadlock because clearInterruption() was never called, meaning the
      // interruptedAt flag was write-once. Combined with Gate 3 blocking
      // intermediate messages, the agent could never communicate.
      //
      // The interruption recovery context in before_prompt_build (section 3a)
      // provides sufficient guidance without hard-blocking delivery.
      // ================================================================

      // ================================================================
      // Gate 3a: Pipeline self-step output enforcement (Phase E)
      // (Moved before Gate 3 in v2.10 — was previously Gate 4 and
      // unreachable due to Gate 3's early returns.)
      // ================================================================
      if (state?.active && state?.pipelineId && isSubstantiveReply(outContent)) {
        const pid: string = state.pipelineId;
        const selfStep = getActiveSelfStep(workspaceDir, pid);
        if (selfStep) {
          const sid: string = selfStep!.id;
          if (!outputFileExists(workspaceDir, pid, sid)) {
            api.logger.info?.("zpokenclaw: Gate 3a — self-step output file missing, blocking");
            return {
              content: "[pipeline] Self-step \"" + sid + "\" requires output. Write to .pipeline/" + pid + "/" + sid + ".output.json before responding.",
            };
          }
        }
      }

      // ================================================================
      // Gate 3: Task criteria enforcement (only when task active)
      // ================================================================
      // If escalations were appended but no gates triggered, return modified content
      if (!state?.active || !state.criteria || state.criteria.length === 0) {
        return outContent !== content ? { content: outContent } : undefined;
      }

      // Skip gate override (set by /skip command)
      if (state.skipGate) {
        state.skipGate = false;
        writeState(workspaceDir, state);
        api.logger.info?.("zpokenclaw: Gate 3 — skip override active, passing through");
        return outContent !== content ? { content: outContent } : undefined;
      }

      const unmetCriteria = state.criteria.filter(c => c.status !== "pass");
      if (unmetCriteria.length === 0) {
        return outContent !== content ? { content: outContent } : undefined;
      }

      if (!isSubstantiveReply(outContent)) {
        return outContent !== content ? { content: outContent } : undefined;
      }

      const check = quickCheck(outContent, unmetCriteria);
      if (check.likelyComplete) {
        return outContent !== content ? { content: outContent } : undefined;
      }

      const unmetList = unmetCriteria.map(c => c.text).join("; ");

      // v2.10: Gate 3 is ALWAYS soft — warn, never block.
      //
      // Previously, strict mode REPLACED the agent's message with a retry
      // directive and saved the original to state.lastBlocked. This created
      // an inescapable loop: quickCheck evaluates final-deliverable criteria
      // (all 13 engineer names, date patterns, etc.) against intermediate
      // messages, which can never pass. The agent's output was silently
      // swallowed, recovery context was injected, and the agent rewrote
      // its approach endlessly.
      //
      // Criteria enforcement belongs in task_eval (which runs the full
      // 4-layer evaluation at phase boundaries). Gate 3 now provides
      // informational feedback only — the message always reaches the user.
      api.logger.info?.(
        `zpokenclaw: Gate 3 soft — ${check.unmetCount} unmet: ${unmetList}`
      );
      return {
        content: outContent + `\n\n⚠️ [eval-loop] ${check.unmetCount} criteria may be unmet: ${unmetList}`,
      };

    } catch (err) {
      api.logger.warn?.(`zpokenclaw: message_sending error (failing open): ${String(err)}`);
    }
  }, { priority: 50 });

  // ================================================================
  // message_sent — capture messageId for progress edit-in-place
  // ================================================================
  api.on("message_sent", (event: any) => {
    try {
      const content = (event.content ?? "").trim();
      if (!content) return;

      // If this was a progress-like message, capture its ID for future edits
      const isProgress = content.length < 500 &&
        SKIP_PATTERNS.some(p => p.test(content));

      if (isProgress && event.success) {
        const messageId = (event as any).messageId;
        const chatId = (event as any).chatId ?? event.to;
        if (messageId && chatId) {
          setProgressMessage(String(chatId), Number(messageId));
        }
      }
    } catch {
      // Non-critical — ignore
    }
  });
}
