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
      // Gate 2a: Stale-delivery guard — block delivery after session gap
      // without a recent eval PASS. Prevents the false-completion pattern:
      // task active → abort/gap → resume → deliver partial results.
      // ================================================================
      if (state?.active && state.interruptedAt && isSubstantiveReply(outContent)) {
        const lastEvalPassedRecently = state.lastEvalAt
          && !state.lastEvalFailed
          && (Date.now() - new Date(state.lastEvalAt).getTime()) < 5 * 60 * 1000;

        if (!lastEvalPassedRecently) {
          const unmetCount = state.criteria.filter(c => c.status !== "pass").length;

          switch (mode) {
            case "strict":
              api.logger.warn?.(
                `zpokenclaw: Gate 2a BLOCKED — stale delivery after interruption (${unmetCount} unmet, interrupted at ${state.interruptedAt})`
              );
              if (outContent !== content) {
                return { content: `🛑 [eval-loop] Task was interrupted — must verify and call task_eval before delivering.` + `\n\n---\n` + outContent.slice(content.length) };
              }
              return { content: `🛑 [eval-loop] Task was interrupted at ${state.interruptedAt}. Cannot deliver without verifying completeness — call task_eval first.` };
            case "soft":
              api.logger.warn?.(
                `zpokenclaw: Gate 2a WARNING — stale delivery after interruption`
              );
              return { content: outContent + `\n\n🛑 [eval-loop] WARNING: This task was interrupted. Results may be incomplete. Call task_eval to verify.` };
            case "audit":
              api.logger.info?.(`zpokenclaw: Gate 2a audit — stale delivery after interruption`);
              break;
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

          // Even when replacing, include escalation notices
          const replaceMsg = `⏳ [eval-loop] Validating response against ${unmetCriteria.length} criteria — retrying to meet requirements...`;
          if (outContent !== content) {
            return { content: replaceMsg + `\n\n---\n` + outContent.slice(content.length) };
          }
          return { content: replaceMsg };
        }
        case "soft":
          api.logger.warn?.(
            `zpokenclaw: Gate 3 WARNING — ${check.unmetCount} unmet: ${unmetList}`
          );
          return {
            content: outContent + `\n\n⚠️ [eval-loop] ${check.unmetCount} criteria may be unmet: ${unmetList}`,
          };
        case "audit":
          api.logger.info?.(
            `zpokenclaw: Gate 3 audit — ${check.unmetCount} unmet: ${unmetList}`
          );
          return outContent !== content ? { content: outContent } : undefined;
      }
      // ================================================================
      // Gate 4: Pipeline self-step output enforcement (Phase E)
      // ================================================================
      if (state?.pipelineId && isSubstantiveReply(outContent)) {
        const pid: string = state.pipelineId;
        const selfStep = getActiveSelfStep(workspaceDir, pid);
        if (selfStep) {
          const sid: string = selfStep!.id;
          if (!outputFileExists(workspaceDir, pid, sid)) {
            api.logger.info?.("zpokenclaw: Gate 4 — self-step output file missing, blocking");
            return {
              content: "[pipeline] Self-step \"" + sid + "\" requires output. Write to .pipeline/" + pid + "/" + sid + ".output.json before responding.",
            };
          }
        }
      }

    } catch (err) {
      api.logger.warn?.(`zpokenclaw: message_sending error (failing open): ${String(err)}`);
    }
  }, { priority: 50 });
}
