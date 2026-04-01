/**
 * session_start + session_end hooks — proper session lifecycle tracking.
 *
 * Replaces the timestamp-gap-based abort detection with clean lifecycle events:
 * - session_end: persist task state, mark lastTurnEndedAt, write HEARTBEAT.md
 * - session_start: detect interrupted tasks from prior session, inject recovery
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readState, writeState, markInterrupted, markTurnEnded, addEscalation } from "../state.js";

export function registerSessionLifecycleHooks(api: OpenClawPluginApi) {
  // =========================================================================
  // session_end — fires when a session completes or is terminated
  // =========================================================================
  api.on("session_end", (event, ctx) => {
    try {
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const state = readState(workspaceDir);

      if (!state?.active) return;

      // Persist the timestamp so session gap detection has an accurate reference
      markTurnEnded(state);
      writeState(workspaceDir, state);

      api.logger.info?.(
        `zpokenclaw: session_end — task "${state.originalRequest}" state persisted (phase ${state.phase}, ${state.criteria.filter(c => c.status !== "pass").length} unmet)`
      );
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: session_end error: ${String(err)}`);
    }
  }, { priority: 50 });

  // =========================================================================
  // session_start — fires when a new session begins (or resumes)
  // =========================================================================
  api.on("session_start", (event, ctx) => {
    try {
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const state = readState(workspaceDir);

      if (!state?.active) return;

      // Check if this session is resuming from a prior session
      const lastRef = state.lastTurnEndedAt ?? state.lastActivityAt;
      const gapMs = Date.now() - new Date(lastRef).getTime();
      const gapMin = gapMs / 60000;

      // If significant gap since last activity AND task wasn't already marked interrupted
      if (gapMin > 5 && !state.interruptedAt) {
        markInterrupted(state, `Session ended with active task — ${Math.round(gapMin)} min gap (session_start lifecycle)`);

        const alreadyEscalated = state.pendingEscalations?.some(
          e => e.type === "task_interrupted" && !e.delivered
        );
        if (!alreadyEscalated) {
          addEscalation(state, "task_interrupted",
            `Task "${state.originalRequest}" was interrupted — ${Math.round(gapMin)} min since last activity.`);
        }

        // Write HEARTBEAT.md for the autonomous-cycle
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
          // Non-critical
        }

        writeState(workspaceDir, state);

        api.logger.warn?.(
          `zpokenclaw: session_start — task interrupted (${Math.round(gapMin)} min gap since session_end)`
        );
      } else if (state.interruptedAt) {
        api.logger.info?.(
          `zpokenclaw: session_start — resuming interrupted task "${state.originalRequest}"`
        );
      }
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: session_start error: ${String(err)}`);
    }
  }, { priority: 50 });
}
