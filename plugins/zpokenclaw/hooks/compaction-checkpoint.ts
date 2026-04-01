/**
 * before_compaction hook — checkpoint task state before context is truncated.
 *
 * When openclaw compacts the session (drops old messages to fit context window),
 * zpokenclaw's injected context (criteria checklists, eval history, error states)
 * would be lost. This hook persists critical state to a checkpoint file so
 * before_prompt_build can restore it after compaction.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { writeFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readState, touchActivity, writeState, type TaskState } from "../state.js";

const CHECKPOINT_FILE = ".task_checkpoint.json";

function checkpointPath(workspaceDir: string): string {
  return join(workspaceDir, CHECKPOINT_FILE);
}

/** Read checkpoint if it exists. Used by before_prompt_build after compaction. */
export function readCheckpoint(workspaceDir: string): TaskState | null {
  const p = checkpointPath(workspaceDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as TaskState;
  } catch {
    return null;
  }
}

/** Clear checkpoint after it's been consumed. */
export function clearCheckpoint(workspaceDir: string): void {
  const p = checkpointPath(workspaceDir);
  try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
}

export function registerCompactionCheckpointHook(api: OpenClawPluginApi) {
  // =========================================================================
  // before_compaction — save full task state before context is truncated
  // =========================================================================
  api.on("before_compaction", (event, ctx) => {
    try {
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const state = readState(workspaceDir);

      if (!state?.active) return;

      // Write full task state as checkpoint
      const p = checkpointPath(workspaceDir);
      writeFileSync(p, JSON.stringify(state, null, 2), "utf-8");

      api.logger.info?.(
        `zpokenclaw: before_compaction — checkpointed task state (phase ${state.phase}, ${state.criteria.length} criteria, ${event.messageCount} msgs being compacted)`
      );
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: before_compaction error: ${String(err)}`);
    }
  }, { priority: 50 });

  // =========================================================================
  // after_compaction — log that compaction happened (state was already saved)
  // =========================================================================
  api.on("after_compaction", (event, ctx) => {
    try {
      const workspaceDir = (ctx as any).workspaceDir ?? api.resolvePath?.(".") ?? process.cwd();
      const state = readState(workspaceDir);

      if (!state?.active) return;

      // Touch activity so stall detection knows we're still alive
      touchActivity(state);
      writeState(workspaceDir, state);

      api.logger.info?.(
        `zpokenclaw: after_compaction — ${event.compactedCount} msgs compacted, task state checkpoint available`
      );
    } catch (err) {
      api.logger.warn?.(`zpokenclaw: after_compaction error: ${String(err)}`);
    }
  }, { priority: 50 });
}
