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
import {
  wasContextLoaded,
  getContextSummary,
  recordOutboundMessage,
  isRepetition,
  isSideConversation,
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

      const workspaceDir = api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (ctx as any).sessionKey;

      // Skip all gates for non-owner sessions
      if (!isOwnerSession(workspaceDir, sessionKey)) return;

      // Skip all gates for side conversations
      if (isSideConversation()) return;

      // ================================================================
      // Gate 0: Long response + no task state → soft warning
      // ================================================================
      const state = readState(workspaceDir);

      if (!state?.active && isLongResponse(content) && isSubstantiveReply(content)) {
        // No active eval loop for a substantial response — append soft warning
        if (mode === "strict" || mode === "soft") {
          const warning = `\n\n💡 _[eval-loop] This response was not validated against success criteria. Consider if task_eval should have been used._`;
          api.logger.info?.("zpokenclaw: Gate 0 — long response without eval state");
          return { content: content + warning };
        }
      }

      // ================================================================
      // Gate 1: Context awareness enforcement (always active)
      // ================================================================
      if (isSubstantiveReply(content) && !wasContextLoaded()) {
        const warning = `\n\n⚠️ [eval-loop] This reply was sent without loading context first (no memory search, no file reads, no tool-based research). Information may be incomplete or hallucinated.`;

        switch (mode) {
          case "strict":
            api.logger.warn?.("zpokenclaw: Gate 1 BLOCKED — no context loaded (context: " + getContextSummary() + ")");
            return { content: `⏳ [eval-loop] Loading context before responding — search memory, read workspace files, or gather information first...` };
          case "soft":
            api.logger.warn?.("zpokenclaw: Gate 1 WARNING — no context loaded (context: " + getContextSummary() + ")");
            return { content: content + warning };
          case "audit":
            api.logger.info?.("zpokenclaw: Gate 1 audit — no context loaded (context: " + getContextSummary() + ")");
            break;
        }
      }

      // ================================================================
      // Gate 2: Repetition detection
      // ================================================================
      if (isSubstantiveReply(content)) {
        const rep = isRepetition(content);
        if (rep.repeated) {
          const warning = `\n\n⚠️ [eval-loop] REPETITION DETECTED (${rep.count} similar messages). You are looping. Try a different approach or escalate.`;

          switch (mode) {
            case "strict":
              api.logger.warn?.(`zpokenclaw: Gate 2 BLOCKED — repetition (${rep.count}x)`);
              return { content: `🔄 [eval-loop] Loop detected — switching approach...` };
            case "soft":
              api.logger.warn?.(`zpokenclaw: Gate 2 WARNING — repetition (${rep.count}x)`);
              return { content: content + warning };
            case "audit":
              api.logger.info?.(`zpokenclaw: Gate 2 audit — repetition (${rep.count}x)`);
              break;
          }
        }
        recordOutboundMessage(content);
      }

      // ================================================================
      // Gate 3: Task criteria enforcement (only when task active)
      // ================================================================
      if (!state?.active || !state.criteria || state.criteria.length === 0) return;

      // Skip gate override (set by /skip command)
      if (state.skipGate) {
        state.skipGate = false;
        writeState(workspaceDir, state);
        api.logger.info?.("zpokenclaw: Gate 3 — skip override active, passing through");
        return;
      }

      const unmetCriteria = state.criteria.filter(c => c.status !== "pass");
      if (unmetCriteria.length === 0) return;

      if (!isSubstantiveReply(content)) return;

      const check = quickCheck(content, unmetCriteria);
      if (check.likelyComplete) return;

      const unmetList = unmetCriteria.map(c => c.text).join("; ");

      switch (mode) {
        case "strict": {
          // REPLACE, don't cancel — save original for recovery
          api.logger.warn?.(
            `zpokenclaw: Gate 3 REPLACE — ${check.unmetCount} unmet: ${unmetList}`
          );
          state.lastBlocked = {
            content: content.slice(0, 5000), // Cap at 5KB
            reasons: unmetCriteria.map(c => c.text),
            gate: "criteria",
            timestamp: new Date().toISOString(),
          };
          writeState(workspaceDir, state);

          return {
            content: `⏳ [eval-loop] Validating response against ${unmetCriteria.length} criteria — retrying to meet requirements...`,
          };
        }
        case "soft":
          api.logger.warn?.(
            `zpokenclaw: Gate 3 WARNING — ${check.unmetCount} unmet: ${unmetList}`
          );
          return {
            content: content + `\n\n⚠️ [eval-loop] ${check.unmetCount} criteria may be unmet: ${unmetList}`,
          };
        case "audit":
          api.logger.info?.(
            `zpokenclaw: Gate 3 audit — ${check.unmetCount} unmet: ${unmetList}`
          );
          return;
      }
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: message_sending error (failing open): ${String(err)}`);
    }
  });
}
