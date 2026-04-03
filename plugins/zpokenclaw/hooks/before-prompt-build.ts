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
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readState, writeState, isOwnerSession, addEscalation, markInterrupted, clearInterruption, markTurnEnded } from "../state.js";
import { resetTurnState, markAutoSearchDone, markSideConversation } from "../turn-state.js";
import { resetExecCheckpointCounter } from "./before-tool-call.js";
import { searchMemoryFiles } from "../memory-search.js";
import { matchSkills, loadSkillBody } from "../services/skill-loader.js";
import { readServiceAlerts } from "../services/health-monitor.js";
import { formatDaemonStatus, isDaemonRelevant } from "../services/daemon-bridge.js";
import { enqueue, dequeue, looksLikeNewTask, queueStatus } from "../services/message-queue.js";
import { parseApprovalCallback, resolveApproval, getLatestPendingApproval } from "../approval-state.js";
import { buildPipelineContext } from "../pipeline/pipeline-executor.js";
import { readPipelineState } from "../pipeline/pipeline-state.js";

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
  const taskSignals = [
    /\b(research|deploy|create|build|implement|setup|configure|fix|debug|analyze|compare|migrate|refactor|write|develop|design|test|monitor)\b/i,
    /\b(step[s]?\s*\d|multi.?step|end.?to.?end|e2e|autonomous|full|complete)\b/i,
    /\b(script|service|api|server|database|pipeline|workflow|cron)\b/i,
  ];
  return taskSignals.some(p => p.test(prompt));
}

/** Detect tasks that need pipeline/checkpoint strategy instead of brute-force exec. */
function needsExecutionStrategy(prompt: string): boolean {
  if (prompt.length < 40) return false;
  const heavySignals = [
    // Data collection across multiple sources
    /\b(all|every|each|across)\b.{0,40}\b(repos?|orgs?|accounts?|projects?|teams?|engineers?|users?|members?)\b/i,
    // Multi-entity analysis
    /\b(analyze|scan|audit|check|monitor|track|collect|aggregate|compare|report)\b.{0,60}\b(\d+|multiple|several|all|every)\b/i,
    // API-heavy tasks
    /\b(api|endpoint|rate.?limit|paginate|fetch|scrape|crawl)\b.{0,40}\b(all|every|each|multiple)\b/i,
    // Explicit long-running indicators
    /\b(12.?months?|year|quarterly|monthly|historical|over.?time|trending)\b/i,
    // Multi-step data pipeline patterns
    /\b(for each|for every|per.?engineer|per.?user|per.?repo|per.?org)\b/i,
  ];
  return heavySignals.some(p => p.test(prompt));
}

/** Detect heartbeat/systemEvent prompts */
function isHeartbeatPrompt(prompt: string): boolean {
  return /heartbeat|HEARTBEAT/i.test(prompt) ||
    /^\s*Read HEARTBEAT/i.test(prompt) ||
    prompt.trim().length < 20;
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
      resetExecCheckpointCounter();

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

        // Skill matching — inject best matching skill's instructions
        const skillMatches = matchSkills(prompt, 3);
        if (skillMatches.length > 0) {
          const best = skillMatches[0];
          const loaded = loadSkillBody(best.skill);
          if (loaded.body) {
            parts.push(`[SKILL: ${loaded.name}]\n${loaded.body}`);
            api.logger.info?.(`zpokenclaw: auto-matched skill "${loaded.name}" (score: ${best.score})`);
          }
        }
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
      // 3a. SESSION GAP DETECTION — prevents false completion after abort
      // If the task was active and there's a long gap since last activity,
      // the session was likely aborted/timed out. Mark as interrupted and
      // inject strong anti-hallucination context.
      // ================================================================
      if (state?.active) {
        const lastRef = state.lastTurnEndedAt ?? state.lastActivityAt;
        const gapMs = Date.now() - new Date(lastRef).getTime();
        const gapMin = gapMs / 60000;

        // Gap > 5 min = session was interrupted (abort, timeout, crash)
        if (gapMin > 5 && !state.interruptedAt) {
          markInterrupted(state, `Session gap of ${Math.round(gapMin)} min detected (last activity: ${lastRef})`);

          const alreadyEscalated = state.pendingEscalations?.some(
            e => e.type === "task_interrupted" && !e.delivered
          );
          if (!alreadyEscalated) {
            addEscalation(state, "task_interrupted",
              `Task "${state.originalRequest}" was interrupted — ${Math.round(gapMin)} min gap. Agent must verify before continuing.`);
          }
          writeState(workspaceDir, state);

          // Write to HEARTBEAT.md so the autonomous-cycle picks it up
          try {
            const heartbeatPath = join(workspaceDir, "HEARTBEAT.md");
            const heartbeatContent = [
              `TASK_INTERRUPTED`,
              `Task: ${state.originalRequest}`,
              `Phase: ${state.phase}`,
              `Interrupted: ${state.interruptedAt}`,
              `Unmet: ${state.criteria.filter(c => c.status !== "pass").map(c => c.text).join("; ")}`,
              `Action: Notify user and ask whether to resume, retry, or abandon.`,
            ].join("\n");
            writeFileSync(heartbeatPath, heartbeatContent, "utf-8");
          } catch {
            // Non-critical — heartbeat override in section 8b handles this too
          }

          api.logger.warn?.(
            `zpokenclaw: SESSION GAP DETECTED (${Math.round(gapMin)} min) — task marked interrupted`
          );
        }

        // Inject recovery context if task was interrupted
        if (state.interruptedAt) {
          const unmetCount = state.criteria.filter(c => c.status !== "pass").length;
          const lastEvalInfo = state.lastEvalAt
            ? `Last eval: ${state.lastEvalAt} (phase ${state.lastEvalPhase ?? "?"})`
            : "No eval was completed";
          const lastEvalPassed = state.lastEvalFailed === false;

          parts.push([
            `[SESSION RECOVERED — TASK WAS INTERRUPTED]`,
            `⚠️ Your previous session was interrupted at ${state.interruptedAt}.`,
            `Reason: ${state.interruptedReason ?? "unknown (abort/timeout/crash)"}`,
            ``,
            `Task: "${state.originalRequest}"`,
            `Phase: ${state.phase} | ${lastEvalInfo}`,
            `Criteria: ${unmetCount} of ${state.criteria.length} still unmet`,
            ``,
            `🛑 CRITICAL RULES FOR RECOVERY:`,
            `1. Do NOT assume work is complete. Your previous run was KILLED mid-execution.`,
            `2. Do NOT deliver results without FIRST verifying all data is actually collected.`,
            `3. You MUST call task_eval to validate before delivering anything.`,
            `4. If you cannot verify completeness, TELL THE USER what was interrupted and what's missing.`,
            `5. Do NOT call task_clear unless the user explicitly says to abandon the task.`,
            ...(lastEvalPassed ? [] : [
              ``,
              `Your last eval FAILED. Unmet criteria:`,
              ...(state.lastEvalFailureReasons?.map(r => `  ❌ ${r}`) ?? []),
            ]),
          ].join("\n"));
        }
      }

      // ================================================================
      // 3c. APPROVAL CALLBACK — resolve pending permission approvals
      // ================================================================
      if (prompt.length > 0) {
        const approval = parseApprovalCallback(prompt.trim());
        if (approval) {
          const resolved = resolveApproval(workspaceDir, approval.id, approval.action);
          if (resolved) {
            if (approval.action === "approved") {
              parts.push([
                `[PERMISSION APPROVED]`,
                `The user approved: ${resolved.paramsSummary}`,
                `You may now proceed with this operation.`,
              ].join("\n"));
            } else {
              parts.push([
                `[PERMISSION DENIED]`,
                `The user denied: ${resolved.paramsSummary}`,
                `Do NOT retry this operation. Find an alternative approach or ask the user.`,
              ].join("\n"));
            }
          }
        } else {
          // Check if there's a text-based approval ("approve" / "deny")
          const lowerPrompt = prompt.trim().toLowerCase();
          if (lowerPrompt === "approve" || lowerPrompt === "yes, approve") {
            const pending = getLatestPendingApproval(workspaceDir);
            if (pending) {
              resolveApproval(workspaceDir, pending.id, "approved");
              parts.push([
                `[PERMISSION APPROVED]`,
                `The user approved: ${pending.paramsSummary}`,
                `You may now proceed with this operation.`,
              ].join("\n"));
            }
          } else if (lowerPrompt === "deny" || lowerPrompt === "no, deny") {
            const pending = getLatestPendingApproval(workspaceDir);
            if (pending) {
              resolveApproval(workspaceDir, pending.id, "denied");
              parts.push([
                `[PERMISSION DENIED]`,
                `The user denied: ${pending.paramsSummary}`,
                `Do NOT retry this operation. Find an alternative approach.`,
              ].join("\n"));
            }
          }
        }
      }

      // ================================================================
      // 4. SIDE-CONVERSATION DETECTION + MESSAGE QUEUE
      // ================================================================
      if (state?.active && prompt.length > 0) {
        const isSubagentResult = SUBAGENT_MARKERS.some(m =>
          prompt.toLowerCase().includes(m)
        );
        const isRelated = isRelatedToTask(prompt, state.originalRequest);

        if (!isSubagentResult && !isRelated && prompt.length > 5) {
          if (looksLikeNewTask(prompt)) {
            // Substantial new request → queue it, tell agent to acknowledge
            enqueue(workspaceDir, prompt, "next", "telegram");
            const qs = queueStatus(workspaceDir);
            markSideConversation();
            parts.push([
              `[QUEUED MESSAGE — DO NOT PROCESS AS TASK]`,
              `You have an active eval loop for: "${state.originalRequest}"`,
              `The user sent a NEW request that has been queued (${qs.total} in queue).`,
              `Briefly acknowledge it was queued. Do NOT start working on it.`,
              `Continue your current task. Queued items will be processed after completion.`,
            ].join("\n"));
          } else {
            // Short question / side conversation → answer briefly
            markSideConversation();
            parts.push([
              `[SIDE MESSAGE — NOT PART OF ACTIVE TASK]`,
              `You have an active eval loop running for: "${state.originalRequest}"`,
              `The user just sent a SEPARATE message. Answer it briefly and directly.`,
              `Do NOT apply task criteria to this response. Resume the task loop after.`,
            ].join("\n"));
          }
        }
      }

      // ================================================================
      // 4b. QUEUE DRAIN — inject queued messages when no active task
      // ================================================================
      if (!state?.active) {
        const next = dequeue(workspaceDir);
        if (next) {
          const qs = queueStatus(workspaceDir);
          const remaining = qs.total > 0 ? ` (${qs.total} more in queue)` : "";
          parts.push([
            `[QUEUED REQUEST — AUTO-PICKED UP${remaining}]`,
            `This request was queued while a previous task was running:`,
            `"${next.text}"`,
            `Process it now as a new task.`,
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
      // 6a. SUB-AGENT FAILURE RETRY INJECTION (Gap #2)
      // ================================================================
      if (state?.active && state.lastSubagentFailure) {
        const f = state.lastSubagentFailure;
        if (f.retryCount < 2) {
          parts.push([
            `[SUB-AGENT FAILED — ACTION REQUIRED]`,
            `Sub-agent ${f.childSessionKey} ended with ${f.outcome}${f.reason ? `: ${f.reason}` : ""}.`,
            `Retry ${f.retryCount}/2. Spawn a new sub-agent with a different approach, or escalate to user.`,
          ].join("\n"));
        } else {
          parts.push([
            `[SUB-AGENT FAILED — ESCALATE]`,
            `Sub-agent ${f.childSessionKey} failed ${f.retryCount} times (${f.outcome}).`,
            `Do NOT retry. Escalate to the user with what was attempted and why it failed.`,
          ].join("\n"));
        }
      }

      // ================================================================
      // 6b. JUDGE CIRCUIT BREAKER WARNING (Gap #1)
      // ================================================================
      if (state?.active && state.judgeCircuit?.circuitOpen) {
        const halfOpen = state.judgeCircuit.halfOpenAfter;
        const canRetry = halfOpen && new Date(halfOpen) <= new Date();
        if (canRetry) {
          parts.push([
            `[JUDGE RECOVERING — half-open]`,
            `LLM judge circuit breaker is half-open. Next task_eval will retry the judge.`,
          ].join("\n"));
        } else {
          parts.push([
            `[JUDGE UNRELIABLE — ${state.judgeCircuit.consecutiveFailures}+ consecutive failures]`,
            `Semantic criteria (semantic: true) are NOT being validated.`,
            `Escalate to user if semantic accuracy is critical for this task.`,
            `Judge will retry automatically in 5 minutes.`,
          ].join("\n"));
        }
      }

      // ================================================================
      // 6c. TASK STALL DETECTION — checks lastEvalAt, not lastActivityAt.
      // An agent can be busy (calling tools, touching activity) but never
      // validating via task_eval — THAT is a stall.
      // ================================================================
      if (state?.active) {
        const evalRef = state.lastEvalAt ?? state.createdAt;
        if (evalRef) {
          const sinceEvalMs = Date.now() - new Date(evalRef).getTime();
          const sinceEvalMin = sinceEvalMs / 60000;
          if (sinceEvalMin > 20) {
            // Create escalation record so it reaches user via message_sending gate
            const alreadyEscalated = state.pendingEscalations?.some(
              e => e.type === "task_stalled" && !e.delivered
            );
            if (!alreadyEscalated) {
              addEscalation(state, "task_stalled",
                `Task "${state.originalRequest}" stalled — no task_eval for ${Math.round(sinceEvalMin)} min (phase ${state.phase}).`);
              writeState(workspaceDir, state);
            }
            parts.push([
              `[TASK STALLED — ESCALATE]`,
              `Task "${state.originalRequest}" — no task_eval call for ${Math.round(sinceEvalMin)} minutes (phase ${state.phase}).`,
              `Escalate to user immediately. Do NOT continue silently.`,
            ].join("\n"));
          } else if (sinceEvalMin > 10) {
            parts.push([
              `[TASK STALL WARNING]`,
              `Task "${state.originalRequest}" — no task_eval call for ${Math.round(sinceEvalMin)} minutes (phase ${state.phase}).`,
              `Call task_eval to validate progress, or escalate if stuck.`,
            ].join("\n"));
          }
        }
      }

      // ================================================================
      // 6d. ERROR LOOP BREAKER INJECTION (Gap #3)
      // Checks state (not turn-state) so it persists across turns.
      // ================================================================
      if (state?.active && state.pendingEscalations?.length > 0) {
        const recentErrorLoop = state.pendingEscalations.find(
          e => e.type === "error_loop" && !e.delivered
        );
        if (recentErrorLoop) {
          parts.push([
            `[ERROR LOOP BREAKER — APPROACH CHANGE REQUIRED]`,
            recentErrorLoop.summary,
            `You MUST NOT retry the same approach. Options:`,
            `  1. Use a completely different tool or command`,
            `  2. Change the approach entirely`,
            `  3. Escalate to user with what you've tried and why it failed`,
          ].join("\n"));
        }
      }

      // ================================================================
      // 6e. PIPELINE CONTEXT INJECTION (Phase E)
      // ================================================================

      // Check for orphaned pipeline (no activity for 30+ min)
      if (state?.pipelineId) {
        const pipeline = readPipelineState(workspaceDir, state.pipelineId);
        if (pipeline?.status === "running") {
          const lastActivity = new Date(state.lastActivityAt).getTime();
          const minsSinceActivity = (Date.now() - lastActivity) / 60000;
          if (minsSinceActivity > 30) {
            parts.push("[PIPELINE RECOVERY] Pipeline appears stalled since session restart. Check /pipeline and resume or abort.");
          }
        }
      }

      if (state?.pipelineId) {
        const pipelineCtx = buildPipelineContext(workspaceDir, state);
        if (pipelineCtx) {
          parts.push(pipelineCtx);
          // Write state in case pipeline executor added escalations
          writeState(workspaceDir, state);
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
      // 8. "CALL TASK_EVAL" INSTRUCTION + EXECUTION STRATEGY INJECTION
      // ================================================================
      if (!state?.active && looksNonTrivial(prompt)) {
        const heavy = needsExecutionStrategy(prompt);

        if (heavy) {
          // ── Complex data task: inject pipeline + checkpoint strategy ──
          parts.push([
            `[zpokenclaw — COMPLEX TASK DETECTED]`,
            `This task involves data collection across multiple entities/sources.`,
            `DO NOT execute this as sequential raw exec commands in a single turn.`,
            ``,
            `MANDATORY EXECUTION STRATEGY:`,
            ``,
            `0. CONFIRM PLAN WITH USER FIRST. Share your assumptions, scope, and approach.`,
            `   Ask: "Here's my plan and assumptions — confirm before I start?"`,
            `   Do NOT start execution until the user confirms.`,
            ``,
            `1. PLAN: Call task_eval(phase=1) with criteria. Break work into independent units.`,
            ``,
            `2. USE PIPELINE OR CHECKPOINTS — pick one:`,
            `   a) pipeline_define: Create a DAG with one step per data source/entity.`,
            `      Each step runs as a sub-agent, writes results to .pipeline/{id}/{step}.output.json.`,
            `      A final "synthesize" step depends on all data steps.`,
            `   b) Manual checkpoints: After EACH significant exec result, IMMEDIATELY write`,
            `      the collected data to a workspace file (e.g., workspace/task-data/{entity}.json).`,
            `      This way, if the session is interrupted, data survives on disk.`,
            ``,
            `3. NEVER hold all collected data only in the conversation context.`,
            `   If your session is aborted, everything in context is LOST.`,
            `   Write intermediate results to files as you go.`,
            ``,
            `4. For API-heavy work (GitHub, web scraping, etc.):`,
            `   - Spawn sub-agents for parallel data collection when possible`,
            `   - Respect rate limits — add delays between API calls`,
            `   - Write partial results after each batch, not at the end`,
            ``,
            `5. Call task_eval at each phase boundary. Deliver only after PASS.`,
          ].join("\n"));
        } else {
          // ── Standard non-trivial task ──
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
      }

      // ================================================================
      // 8a. ACTIVE TASK + EXECUTION PHASE: checkpoint reminder
      // ================================================================
      if (state?.active && (state.phase === 3 || state.phase === 2)) {
        const heavy = needsExecutionStrategy(state.originalRequest);
        if (heavy) {
          parts.push([
            `[CHECKPOINT REMINDER]`,
            `You are executing a data-heavy task. After EACH significant data collection step:`,
            `  → Write results to a file (exec: "cat > workspace/task-data/ENTITY.json << 'EOF'...")`,
            `  → This protects against session interruption — data on disk survives, context doesn't.`,
          ].join("\n"));
        }
      }

      // ================================================================
      // 8b. HEARTBEAT OVERRIDE — make heartbeat task-aware
      // When the autonomous-cycle fires and there's an interrupted/stale task,
      // override the "stay silent" instruction with a report directive.
      // ================================================================
      if (state?.active && isHeartbeatPrompt(prompt)) {
        const unmetCount = state.criteria.filter(c => c.status !== "pass").length;
        const isInterrupted = !!state.interruptedAt;
        const evalRef = state.lastEvalAt ?? state.createdAt;
        const sinceEvalMin = evalRef ? (Date.now() - new Date(evalRef).getTime()) / 60000 : 0;
        const isStale = sinceEvalMin > 30;

        if (isInterrupted || isStale) {
          parts.push([
            `[HEARTBEAT OVERRIDE — TASK NEEDS ATTENTION]`,
            `Do NOT reply with HEARTBEAT_OK. There is an active task that needs attention:`,
            ``,
            `Task: "${state.originalRequest}"`,
            `Phase: ${state.phase} | ${unmetCount} criteria unmet`,
            isInterrupted ? `⚠️ INTERRUPTED at ${state.interruptedAt}: ${state.interruptedReason}` : "",
            isStale ? `⚠️ STALE: no task_eval for ${Math.round(sinceEvalMin)} min` : "",
            ``,
            `You MUST notify the user about this interrupted/stale task.`,
            `Tell them: what the task was, where it stopped, and what's still missing.`,
            `Ask if they want to resume, retry, or abandon it.`,
          ].filter(Boolean).join("\n"));
        }
      }

      // ================================================================
      // 9. SERVICE ALERTS (inject if any services are down)
      // Also creates service_down escalation records so they reach user
      // via the escalation delivery gate, not just as ignorable prompt text.
      // ================================================================
      try {
        const stateDir = (ctx as any).stateDir ?? workspaceDir;
        const serviceAlerts = readServiceAlerts(stateDir);
        if (serviceAlerts) {
          parts.push(serviceAlerts);
          // Create escalation record if active task and not already escalated
          if (state?.active) {
            const alreadyEscalated = state.pendingEscalations?.some(
              e => e.type === "service_down" && !e.delivered
            );
            if (!alreadyEscalated) {
              addEscalation(state, "service_down", serviceAlerts.split("\n")[0]);
              writeState(workspaceDir, state);
            }
          }
        }
      } catch {
        // Service monitor may not be initialized yet — ignore
      }

      // ================================================================
      // 9b. DAEMON BRIDGE — inject OC12 daemon status when relevant
      // Only when user asks about server/health/monitoring (keyword-gated)
      // ================================================================
      try {
        const userText = Array.isArray(event.prompt)
          ? event.prompt.map((m: any) => typeof m === "string" ? m : m.content ?? "").join(" ")
          : String(event.prompt ?? "");
        if (isDaemonRelevant(userText)) {
          const daemonInfo = formatDaemonStatus();
          if (daemonInfo) {
            parts.push(`[DAEMON STATUS]\n${daemonInfo}`);
          }
        }
      } catch {
        // Daemon bridge is optional — ignore errors
      }

      // ================================================================
      // 10. MARK TURN START — persist timestamp for session gap detection
      // ================================================================
      if (state?.active) {
        markTurnEnded(state);  // "ended" = end of prompt build = start of new turn
        writeState(workspaceDir, state);
      }

      if (parts.length === 0) return;
      return { prependContext: parts.join("\n\n") };
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: before_prompt_build error: ${String(err)}`);
    }
  }, { priority: 50 });
}
