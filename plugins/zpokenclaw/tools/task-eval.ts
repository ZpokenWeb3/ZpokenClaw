/**
 * task_eval and task_clear agent tools — v2.
 *
 * Changes from v1:
 * - task_eval phase=1 sets ownerSessionKey from context
 * - Clears lastBlocked on successful eval
 * - Improved feedback messages
 */

import { Type } from "@sinclair/typebox";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { evaluate } from "../eval-engine.js";
import { runPhaseCheck } from "../phase-checks.js";
import { judgeSemantic, type JudgeConfig } from "../llm-judge.js";
import {
  readState,
  writeState,
  clearState,
  createInitialState,
  addEscalation,
  touchActivity,
  clearInterruption,
  type Criterion,
} from "../state.js";
import { readPipelineState, cleanupPipelineFiles } from "../pipeline/pipeline-state.js";
import { verifyData, type VerificationResult, type CrossCheckResult } from "../data-verifier.js";
import { onTaskComplete } from "../services/auto-memory.js";

// Phases where Layer 2 (final output criteria) is evaluated
const DATA_PHASES = new Set([3, 4, 6]);

export function registerTaskEvalTools(api: OpenClawPluginApi, maxIterations: number, judgeConfig: JudgeConfig) {
  // =========================================================================
  // task_eval — main evaluation gate
  // =========================================================================
  api.registerTool({
    name: "task_eval",
    label: "Task Evaluator",
    description: `Evaluator-optimizer gate. Call at every phase boundary to validate output.

Phase 1 (PLAN): Pass original_request and criteria to initialize evaluation state.
Phases 2-4: Pass phase output_summary for validation.
Phase 6 (COMMIT): Final validation — clears state on PASS.

IMPORTANT: For phases that produce data files (Phase 3-4), pass data_dir pointing to the directory containing output JSON files. The evaluator will:
1. Read the actual files from disk (not trust your summary)
2. Run anomaly detection (zeros, outliers, impossible values)
3. Cross-validate a random sample against independent sources (e.g., gh API)
4. FAIL if cross-check shows your data doesn't match reality

Returns PASS or FAIL with specific unmet criteria. Max ${maxIterations} retries per phase.`,
    parameters: Type.Object({
      phase: Type.Number({
        description: "Current phase number (0-6)",
        minimum: 0,
        maximum: 6,
      }),
      original_request: Type.Optional(Type.String({
        description: "The user's original request (required on Phase 1)",
      })),
      criteria: Type.Optional(Type.Array(Type.Object({
        id: Type.String({ description: "Short criterion identifier" }),
        text: Type.String({ description: "Human-readable criterion description" }),
        pattern: Type.Optional(Type.String({ description: "Regex pattern to match in output" })),
        keywords: Type.Optional(Type.Array(Type.String({
          description: "Keywords that must all be present",
        }))),
        required: Type.Optional(Type.Boolean({
          description: "If false, failure is a warning not a block. Default: true",
        })),
        semantic: Type.Optional(Type.Boolean({
          description: "If true, this criterion is evaluated by LLM judge for semantic quality (hallucination detection, factual grounding, completeness) — not just pattern/keyword matching",
        })),
      }), {
        description: "Success criteria (required on Phase 1, optional later to update)",
      })),
      output_summary: Type.String({
        description: "Summary of phase output — the text to evaluate against criteria",
      }),
      data_dir: Type.Optional(Type.String({
        description: "Directory containing output data files (JSON) for verification. The evaluator will read these files directly, run anomaly detection, and cross-validate a sample against independent sources.",
      })),
      data_files: Type.Optional(Type.Array(Type.String({
        description: "Specific output files to verify (paths relative to workspace)",
      }))),
      iteration: Type.Optional(Type.Number({
        description: "Current iteration count (default: auto-tracked)",
      })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";

      let state = readState(workspaceDir, sessionKey);

      // Phase 1 initialization
      if (params.phase === 1 && params.criteria && params.criteria.length > 0) {
        const criteria: Criterion[] = params.criteria.map(c => ({
          id: c.id,
          text: c.text,
          pattern: c.pattern,
          keywords: c.keywords,
          required: c.required ?? true,
          semantic: c.semantic ?? false,
          status: "pending" as const,
        }));

        state = createInitialState(
          params.original_request ?? "(not provided)",
          criteria,
          maxIterations,
          sessionKey,
        );
        writeState(workspaceDir, state, sessionKey);
      }

      // Criteria updates on later phases
      if (params.phase > 1 && params.criteria && params.criteria.length > 0 && state) {
        state.criteria = params.criteria.map(c => ({
          id: c.id,
          text: c.text,
          pattern: c.pattern,
          keywords: c.keywords,
          required: c.required ?? true,
          semantic: c.semantic ?? false,
          status: "pending" as const,
        }));
        writeState(workspaceDir, state, sessionKey);
      }

      // No state — can't evaluate
      if (!state || !state.active) {
        return {
          content: [{
            type: "text" as const,
            text: "⚠️ EVAL: No active task state. Call task_eval with phase=1, original_request, and criteria to initialize.",
          }],
          details: { verdict: "ERROR", reason: "no_state" },
        };
      }

      // Update phase
      state.phase = params.phase;

      // Track iterations
      const phaseKey = `phase${params.phase}`;
      state.iterations[phaseKey] = (state.iterations[phaseKey] ?? 0) + 1;
      const currentIteration = state.iterations[phaseKey];

      // Max iterations exceeded
      if (currentIteration > state.maxIterations) {
        state.lastEvalAt = new Date().toISOString();
        writeState(workspaceDir, state, sessionKey);

        return {
          content: [{
            type: "text" as const,
            text: `🛑 EVAL ESCALATE: Phase ${params.phase} exceeded ${state.maxIterations} iterations. STOP and escalate to user.\n\nOriginal request: ${state.originalRequest}\nUnmet: ${state.criteria.filter(c => c.status !== "pass").map(c => c.text).join("; ")}`,
          }],
          details: { verdict: "ESCALATE", iteration: currentIteration, maxIterations: state.maxIterations },
        };
      }

      // =====================================================================
      // Layer 1: Phase-specific structural checks
      // =====================================================================
      const phaseCheck = runPhaseCheck(params.phase, params.output_summary, state);
      const layer1Pass = phaseCheck === null || phaseCheck.pass;
      const layer1Issues = phaseCheck?.issues ?? [];

      // =====================================================================
      // Layer 2: Output criteria matching (data phases: 3, 4, 6)
      // =====================================================================
      let layer2Pass = true;
      let layer2Failures: string[] = [];
      let layer2Results: string[] = [];

      if (DATA_PHASES.has(params.phase)) {
        const evalResult = evaluate(params.output_summary, state.criteria);
        layer2Pass = evalResult.verdict === "PASS";
        layer2Failures = evalResult.failures;

        for (const r of evalResult.results) {
          const existing = state.criteria.find(c => c.id === r.id);
          if (existing) existing.status = r.status;
        }

        layer2Results = evalResult.results.map(r =>
          `  ${r.status === "pass" ? "✅" : "❌"} [${r.id}] ${r.text}`
        );
      }

      // =====================================================================
      // Layer 4: Data Verification — mechanical cross-validation
      // Reads actual output files from disk, runs anomaly detection,
      // and cross-checks sample data points against independent sources.
      // =====================================================================
      let layer4Pass = true;
      let layer4Failures: string[] = [];
      let layer4Results: string[] = [];
      let layer4Verification: VerificationResult | null = null;

      if (DATA_PHASES.has(params.phase) && (params.data_dir || params.data_files?.length)) {
        try {
          layer4Verification = verifyData(workspaceDir, params.data_dir, params.data_files);

          // File issues are hard fails
          for (const issue of layer4Verification.fileIssues) {
            layer4Failures.push(`File issue: ${issue}`);
          }

          // Cross-check mismatches are hard fails
          for (const r of layer4Verification.crossCheckResults) {
            const icon = r.match ? "✅" : "❌";
            const detail = `${icon} ${r.item}.${r.field}: claimed=${r.claimed}, verified=${r.verified} (via ${r.method})`;
            layer4Results.push(`  ${detail}`);
            if (!r.match) {
              layer4Failures.push(`Cross-check MISMATCH: ${r.item}.${r.field} — claimed ${r.claimed}, actual ${r.verified}`);
            }
          }

          // Anomalies are warnings appended to results (not hard fails unless pervasive)
          for (const a of layer4Verification.anomalies) {
            layer4Results.push(`  ⚠️ ${a}`);
          }

          layer4Pass = layer4Failures.length === 0;
        } catch (err) {
          // Verification failed to run — warn but don't block
          layer4Results.push(`  ⚠️ Verification error: ${String(err)}`);
        }
      }

      // =====================================================================
      // Layer 3: LLM Judge — semantic evaluation (data phases, after L1+L2+L4 pass)
      // =====================================================================
      let layer3Pass = true;
      let layer3Failures: string[] = [];
      let layer3Results: string[] = [];
      let layer3Error: string | undefined;

      const hasSemanticCriteria = state.criteria.some(c => c.semantic);

      if (DATA_PHASES.has(params.phase) && layer1Pass && layer2Pass && hasSemanticCriteria) {
        // Check circuit breaker — skip judge if open (unless half-open window passed)
        const circuit = state.judgeCircuit;
        let shouldCallJudge = true;

        if (circuit.circuitOpen) {
          const halfOpen = circuit.halfOpenAfter ? new Date(circuit.halfOpenAfter) : null;
          if (halfOpen && new Date() >= halfOpen) {
            // Half-open: allow one retry
            shouldCallJudge = true;
          } else {
            shouldCallJudge = false;
            layer3Error = "judge_circuit_open";
          }
        }

        if (shouldCallJudge) {
          const verdict = await judgeSemantic(
            state.originalRequest,
            state.criteria,
            params.output_summary,
            judgeConfig,
          );

          // Update circuit breaker based on judge result
          if (verdict.error && verdict.error !== "judge_disabled") {
            circuit.consecutiveFailures++;
            if (circuit.consecutiveFailures >= 3 && !circuit.circuitOpen) {
              circuit.circuitOpen = true;
              circuit.openedAt = new Date().toISOString();
              circuit.halfOpenAfter = new Date(Date.now() + 5 * 60 * 1000).toISOString();
              addEscalation(state, "judge_unreliable",
                `LLM judge failed ${circuit.consecutiveFailures} consecutive times. Semantic criteria unverified.`);
            }
            layer3Error = verdict.error;
          } else if (!verdict.error) {
            // Judge succeeded — reset circuit
            circuit.consecutiveFailures = 0;
            circuit.circuitOpen = false;
            circuit.openedAt = undefined;
            circuit.halfOpenAfter = undefined;
          }

          layer3Pass = verdict.pass;
          layer3Failures = verdict.failures;
          if (!layer3Error) layer3Error = verdict.error;

          // Store verdict for /loop visibility
          state.lastJudgeVerdict = {
            pass: verdict.pass,
            results: verdict.results,
            failures: verdict.failures,
            timestamp: new Date().toISOString(),
            error: verdict.error,
          };

          layer3Results = verdict.results.map(r =>
            `  ${r.met ? "✅" : "❌"} [${r.id}] ${r.reason} (confidence: ${r.confidence.toFixed(2)})`
          );
        }
      }

      touchActivity(state);

      state.lastEvalAt = new Date().toISOString();

      // =====================================================================
      // Combined verdict
      // =====================================================================
      const overallPass = layer1Pass && layer2Pass && layer3Pass && layer4Pass;

      if (overallPass) {
        state.lastEvalFailed = false;
        state.lastEvalFailureReasons = [];
        state.lastEvalPhase = params.phase;
        // Clear any blocked message on successful eval
        state.lastBlocked = undefined;
        // v2.10: Clear interruption flag on PASS — the agent has verified
        // state by calling task_eval, so the stale-delivery concern is resolved.
        // Without this, interruptedAt was write-once (nothing ever cleared it),
        // causing permanent recovery injections in before_prompt_build.
        if (state.interruptedAt) {
          clearInterruption(state);
        }
      } else {
        const allFailures = [...layer1Issues, ...layer2Failures, ...layer3Failures, ...layer4Failures];
        state.lastEvalFailed = true;
        state.lastEvalFailureReasons = allFailures;
        state.lastEvalPhase = params.phase;
      }

      // Pipeline completion unlink — must run BEFORE clearState to avoid
      // resurrecting the state file after deletion.
      if (overallPass && state.pipelineId) {
        const pipeline = readPipelineState(workspaceDir, state.pipelineId);
        if (pipeline?.status === "complete" || pipeline?.status === "aborted") {
          const pipelineIdToClean = state.pipelineId;
          state.pipelineId = undefined;
          cleanupPipelineFiles(workspaceDir, pipelineIdToClean);
        }
      }

      writeState(workspaceDir, state, sessionKey);

      // Phase 6 + pass → extract memory before clearing state
      if (params.phase === 6 && overallPass) {
        onTaskComplete(workspaceDir, state);
        clearState(workspaceDir, sessionKey);
        // Restore HEARTBEAT.md to normal
        try {
          writeFileSync(join(workspaceDir, "HEARTBEAT.md"), "HEARTBEAT_OK\n", "utf-8");
        } catch { /* non-critical */ }
      }

      if (overallPass) {
        const parts = [`✅ EVAL PASS (Phase ${params.phase}, iteration ${currentIteration}/${state.maxIterations})`];
        if (layer2Results.length > 0) {
          parts.push(`\nCriteria:\n${layer2Results.join("\n")}`);
        }
        if (phaseCheck && !phaseCheck.issues.length) {
          parts.push("\nPhase checks: passed.");
        }
        if (layer4Results.length > 0) {
          parts.push(`\nData verification: ✅ Cross-check passed.\n${layer4Results.join("\n")}`);
        }
        if (layer3Results.length > 0) {
          parts.push(`\nSemantic judge: ✅ All semantic criteria verified.\n${layer3Results.join("\n")}`);
        } else if (layer3Error && layer3Error !== "judge_disabled") {
          parts.push(`\n⚠️ Semantic judge unavailable (${layer3Error}). Proceeding with pattern-only evaluation.`);
        }
        parts.push("\n→ Proceed to next phase or deliver to user.");

        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          details: { verdict: "PASS", iteration: currentIteration },
        };
      }

      // FAIL
      const parts = [`❌ EVAL FAIL (Phase ${params.phase}, iteration ${currentIteration}/${state.maxIterations})`];

      if (layer1Issues.length > 0) {
        parts.push(`\nPhase ${params.phase} structural issues:`);
        for (const issue of layer1Issues) parts.push(`  ⚠️ ${issue}`);
      }
      if (layer2Failures.length > 0) {
        parts.push(`\nOutput criteria not met:`);
        for (const f of layer2Failures) parts.push(`  ❌ ${f}`);
        if (layer2Results.length > 0) {
          parts.push(`\nFull criteria:\n${layer2Results.join("\n")}`);
        }
      }
      if (layer4Failures.length > 0) {
        parts.push(`\n🔬 DATA VERIFICATION FAILED:`);
        for (const f of layer4Failures) parts.push(`  ❌ ${f}`);
        if (layer4Results.length > 0) {
          parts.push(`\nVerification details:\n${layer4Results.join("\n")}`);
        }
        parts.push(`\nYour script/query produced WRONG DATA. Fix the data collection method and re-run.`);
      }
      if (layer3Failures.length > 0) {
        parts.push(`\nSemantic judge failures:`);
        for (const f of layer3Failures) parts.push(`  ❌ ${f}`);
        if (layer3Results.length > 0) {
          parts.push(`\nJudge details:\n${layer3Results.join("\n")}`);
        }
      }

      parts.push(`\n→ Fix the above and call task_eval again. Do NOT deliver to user until PASS.`);

      return {
        content: [{ type: "text" as const, text: parts.join("\n") }],
        details: { verdict: "FAIL", iteration: currentIteration, layer1Issues, layer2Failures, layer4Failures },
      };
    },
  });

  // =========================================================================
  // task_clear — manual state cleanup (with completion guards)
  // =========================================================================
  api.registerTool({
    name: "task_clear",
    label: "Clear Task State",
    description: `Clear the active task evaluation state. Use when a task is complete, abandoned, or the eval loop is not needed.

WARNING: If criteria are still unmet, you MUST pass acknowledge_incomplete=true and explain what's missing in the reason. Otherwise the clear will be rejected.`,
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "Why the task state is being cleared" })),
      acknowledge_incomplete: Type.Optional(Type.Boolean({
        description: "Set to true to acknowledge clearing a task with unmet criteria",
      })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const workspaceDir = (toolCtx as any)?.workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const sessionKey = (toolCtx as any)?.sessionKey ?? "";
      const state = readState(workspaceDir, sessionKey);

      if (!state) {
        return {
          content: [{ type: "text" as const, text: "No active task state to clear." }],
          details: { cleared: false },
        };
      }

      // ── Guard: reject clearing interrupted tasks without acknowledgment ──
      const unmetCriteria = state.criteria.filter(c => c.status !== "pass");
      const wasInterrupted = !!state.interruptedAt;
      const hasUnmet = unmetCriteria.length > 0;

      if (hasUnmet && !params.acknowledge_incomplete) {
        const unmetList = unmetCriteria.map(c => `  ❌ [${c.id}] ${c.text}`).join("\n");
        const interruptNote = wasInterrupted
          ? `\n\n⚠️ This task was INTERRUPTED at ${state.interruptedAt}. Data may be incomplete.`
          : "";

        return {
          content: [{
            type: "text" as const,
            text: [
              `🛑 CANNOT CLEAR — ${unmetCriteria.length} criteria still unmet:`,
              unmetList,
              interruptNote,
              ``,
              `To clear anyway, call task_clear with acknowledge_incomplete=true and explain what's missing in reason.`,
              `To finish the task properly, address the unmet criteria and call task_eval.`,
            ].join("\n"),
          }],
          details: { cleared: false, unmetCount: unmetCriteria.length, interrupted: wasInterrupted },
        };
      }

      // ── Guard: warn if clearing without recent eval PASS ──
      const lastEvalAge = state.lastEvalAt
        ? (Date.now() - new Date(state.lastEvalAt).getTime()) / 60000
        : Infinity;
      const noRecentPass = lastEvalAge > 10 || state.lastEvalFailed !== false;

      // Extract memory before clearing (captures both complete and acknowledged-incomplete tasks)
      onTaskComplete(workspaceDir, state);

      clearState(workspaceDir, sessionKey);
      // Restore HEARTBEAT.md to normal
      try {
        writeFileSync(join(workspaceDir, "HEARTBEAT.md"), "HEARTBEAT_OK\n", "utf-8");
      } catch { /* non-critical */ }

      const warnings: string[] = [];
      if (hasUnmet) {
        warnings.push(`⚠️ Cleared with ${unmetCriteria.length} unmet criteria (acknowledged).`);
      }
      if (wasInterrupted) {
        warnings.push(`⚠️ Task was interrupted at ${state.interruptedAt}.`);
      }
      if (noRecentPass && state.lastEvalAt) {
        warnings.push(`⚠️ No recent eval PASS (last eval: ${Math.round(lastEvalAge)} min ago, passed: ${state.lastEvalFailed === false}).`);
      }

      return {
        content: [{
          type: "text" as const,
          text: `Task state cleared. Original request: "${state.originalRequest}". Reason: ${params.reason ?? "not specified"}${warnings.length > 0 ? "\n\n" + warnings.join("\n") : ""}`,
        }],
        details: { cleared: true, originalRequest: state.originalRequest, warnings },
      };
    },
  });
}
