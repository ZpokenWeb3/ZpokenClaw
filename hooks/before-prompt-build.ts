/**
 * before_prompt_build hook — v2 rewrite.
 *
 * Responsibilities:
 * 1. Reset per-turn state
 * 2. Auto-search memory files (keyword extraction, zero LLM cost)
 * 3. Session scope check — only inject task context for owner session
 * 4. Side-conversation detection — new user message during active loop
 * 5. Blocked-message recovery — inject failure context + original content
 * 6. Retry loop injection — if last eval failed
 * 7. Active task context — criteria checklist
 * 8. "Call task_eval" instruction — for non-trivial messages when no state
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readState, isOwnerSession } from "../state.js";
import { resetTurnState, markAutoSearchDone, markSideConversation } from "../turn-state.js";
import { searchMemoryFiles } from "../memory-search.js";
import { readServiceAlerts } from "../services/health-monitor.js";

/** Markers that indicate the message is a sub-agent completion, not a new user question */
const SUBAGENT_MARKERS = [
  "subagent",
  "sub-agent",
  "task completed",
  "task failed",
  "[run completed]",
  "[run failed]",
];

/** Quick check: does this prompt look like it needs an eval loop? */
function looksNonTrivial(prompt: string): boolean {
  if (prompt.length < 30) return false;
  // Very conservative — only flag obvious task patterns
  const taskSignals = [
    /\b(research|deploy|create|build|implement|setup|configure|fix|debug|analyze|compare|migrate|refactor|write|develop|design|test|monitor)\b/i,
    /\b(step[s]?\s*\d|multi.?step|end.?to.?end|e2e|autonomous|full|complete)\b/i,
    /\b(script|service|api|server|database|pipeline|workflow|cron)\b/i,
  ];
  return taskSignals.some(p => p.test(prompt));
}

/** Check if the user's new prompt is about the active task or something unrelated */
function isRelatedToTask(prompt: string, originalRequest: string): boolean {
  if (!originalRequest) return false;
  const promptWords = new Set(
    prompt.toLowerCase().split(/\s+/).filter(w => w.length > 3)
  );
  const taskWords = originalRequest.toLowerCase().split(/\s+/).filter(w => w.length > 3);
  if (taskWords.length === 0) return false;
  const overlap = taskWords.filter(w => promptWords.has(w)).length;
  return overlap / taskWords.length > 0.25;
}

export function registerBeforePromptBuildHook(api: OpenClawPluginApi) {
  api.on("before_prompt_build", (event, ctx) => {
    try {
      // 1. Reset per-turn tracking
      resetTurnState();

      const workspaceDir = ctx.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = ctx.sessionKey;
      const parts: string[] = [];

      // ================================================================
      // 2. AUTO-SEARCH: Search memory files with user prompt keywords
      // ================================================================
      const prompt = event.prompt ?? "";
      if (prompt.length > 10) {
        const memoryContext = searchMemoryFiles(workspaceDir, prompt);
        if (memoryContext) {
          parts.push(memoryContext);
        }
        // Mark auto-search as done, but distinguish whether it found results
        markAutoSearchDone(!!memoryContext);
      }

      // ================================================================
      // 3. SESSION SCOPE: Only inject task context for owner session
      // ================================================================
      const state = readState(workspaceDir);

      if (state?.active && !isOwnerSession(workspaceDir, sessionKey)) {
        // Not the owner session — don't inject task context, don't gate
        if (parts.length === 0) return;
        return { prependContext: parts.join("\n\n") };
      }

      // ================================================================
      // 4. SIDE-CONVERSATION DETECTION
      // ================================================================
      if (state?.active && prompt.length > 0) {
        const isSubagentResult = SUBAGENT_MARKERS.some(m =>
          prompt.toLowerCase().includes(m)
        );
        const isRelated = isRelatedToTask(prompt, state.originalRequest);

        if (!isSubagentResult && !isRelated && prompt.length > 5) {
          // New unrelated message during active loop
          markSideConversation();
          parts.push([
            `[SIDE MESSAGE — NOT PART OF ACTIVE TASK]`,
            `You have an active eval loop running for: "${state.originalRequest}"`,
            `The user just sent a SEPARATE message. Answer it briefly and directly.`,
            `Do NOT apply task criteria to this response. Resume the task loop after.`,
          ].join("\n"));
        }
      }

      // ================================================================
      // 5. BLOCKED-MESSAGE RECOVERY
      // ================================================================
      if (state?.active && state.lastBlocked) {
        const b = state.lastBlocked;
        parts.push([
          `[EVAL LOOP — BLOCKED DELIVERY RECOVERY]`,
          `Your last response was REPLACED by the eval gate (${b.gate}) at ${b.timestamp}.`,
          `The user saw a status message, not your answer.`,
          ``,
          `Original (blocked) content:`,
          `───`,
          b.content.slice(0, 2000),
          `───`,
          ``,
          `Reasons for block:`,
          b.reasons.map(r => `  ❌ ${r}`).join("\n"),
          ``,
          `→ Fix the issues above and deliver a corrected response.`,
          `→ Call task_eval to validate before delivering.`,
        ].join("\n"));
      }

      // ================================================================
      // 6. RETRY LOOP INJECTION (last eval failed)
      // ================================================================
      if (state?.active && state.lastEvalFailed && state.lastEvalFailureReasons?.length) {
        const phaseKey = `phase${state.lastEvalPhase ?? state.phase}`;
        const iteration = state.iterations[phaseKey] ?? 0;
        const remaining = state.maxIterations - iteration;

        const reasonLines = state.lastEvalFailureReasons.map(r => `  ❌ ${r}`).join("\n");

        if (remaining <= 0) {
          parts.push([
            `[EVAL LOOP — ESCALATE REQUIRED]`,
            `Phase ${state.lastEvalPhase ?? state.phase} has exhausted all ${state.maxIterations} retry iterations.`,
            `STOP. Tell the user what failed and why. Do NOT attempt another retry.`,
            `Unmet criteria:`,
            reasonLines,
          ].join("\n"));
        } else {
          parts.push([
            `[EVAL LOOP — RETRY REQUIRED]`,
            `Your last output FAILED evaluation for phase ${state.lastEvalPhase ?? state.phase}.`,
            `${remaining} attempt(s) remaining.`,
            `You MUST address ALL of the following before responding:`,
            reasonLines,
            `→ Fix the above issues, then call task_eval again before sending your reply.`,
          ].join("\n"));
        }
      }

      // ================================================================
      // 7. ACTIVE TASK CONTEXT (criteria checklist)
      // ================================================================
      if (state?.active && state.criteria?.length > 0) {
        const phaseNames: Record<number, string> = {
          0: "CONTEXT SYNC", 1: "PLAN", 2: "RESEARCH",
          3: "EXECUTE", 4: "VALIDATE", 5: "ITERATE", 6: "COMMIT",
        };
        const phaseName = phaseNames[state.phase] ?? `Phase ${state.phase}`;
        const phaseKey = `phase${state.phase}`;
        const iteration = state.iterations[phaseKey] ?? 0;

        const criteriaLines = state.criteria.map(c => {
          const icon = c.status === "pass" ? "✅" : c.status === "fail" ? "❌" : "☐";
          return `  ${icon} [${c.id}] ${c.text}`;
        }).join("\n");

        const unmetCount = state.criteria.filter(c => c.status !== "pass").length;

        parts.push([
          `[ACTIVE TASK — zpokenclaw]`,
          `Original request: "${state.originalRequest}"`,
          `Phase: ${state.phase} (${phaseName}) | Iteration: ${iteration}/${state.maxIterations}`,
          `Criteria (${unmetCount} unmet):`,
          criteriaLines,
          `→ Call task_eval with output summary before delivering to user.`,
          unmetCount > 0
            ? `→ ${unmetCount} criteria still unmet. Address them before delivering.`
            : `→ All criteria met. Validate and deliver.`,
        ].join("\n"));
      }

      // ================================================================
      // 8. "CALL TASK_EVAL" INSTRUCTION (no active state + non-trivial)
      // ================================================================
      if (!state?.active && looksNonTrivial(prompt)) {
        parts.push([
          `[zpokenclaw REMINDER]`,
          `This message looks like a non-trivial task. Before responding:`,
          `1. Define measurable success criteria for the output`,
          `2. Call task_eval(phase=1) with the original request and criteria`,
          `3. Execute the task following The Loop protocol`,
          `4. Call task_eval to validate output before delivering`,
          ``,
          `If this is actually a simple question, respond directly — no eval needed.`,
        ].join("\n"));
      }

      // ================================================================
      // 9. SERVICE ALERTS (inject if any services are down)
      // ================================================================
      try {
        const stateDir = (ctx as any).stateDir ?? workspaceDir;
        const serviceAlerts = readServiceAlerts(stateDir);
        if (serviceAlerts) {
          parts.push(serviceAlerts);
        }
      } catch {
        // Service monitor may not be initialized yet — ignore
      }

      if (parts.length === 0) return;
      return { prependContext: parts.join("\n\n") };
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: before_prompt_build error: ${String(err)}`);
    }
  });
}
