/**
 * Daemon bridge — reads OC12 daemon state files for gateway consumption.
 *
 * The daemon (cron-based, /opt/openclaw/) and gateway (persistent, port 18789)
 * are separate processes. This bridge reads daemon files to expose monitoring
 * data to the gateway's slash commands and context injection.
 *
 * Read-only: never writes to /opt/openclaw/.
 */

import { readFileSync, existsSync } from "node:fs";

const DAEMON_STATE = "/opt/openclaw/memory/STATE.md";
const DAEMON_CYCLE_LOG = "/opt/openclaw/logs/cycle_history.jsonl";
const DAEMON_LOG = "/opt/openclaw/logs/daemon.log";

export interface DaemonCycleEntry {
  timestamp: string;
  cycle_number?: number;
  status: string;
  tokens_used?: number;
  actions?: number;
  errors?: number;
  duration_s?: number;
  [key: string]: unknown;
}

export interface DaemonStatus {
  available: boolean;
  lastCycle: DaemonCycleEntry | null;
  recentCycles: DaemonCycleEntry[];
  stateSnippet: string;
  isHealthy: boolean;
  lastError: string | null;
  cyclesSinceError: number;
}

/**
 * Read daemon status from its filesystem state.
 * Safe to call frequently — just reads files, no network.
 */
export function readDaemonStatus(): DaemonStatus {
  const result: DaemonStatus = {
    available: false,
    lastCycle: null,
    recentCycles: [],
    stateSnippet: "",
    isHealthy: false,
    lastError: null,
    cyclesSinceError: 0,
  };

  try {
    // Read last 5 cycles from cycle_history.jsonl
    if (existsSync(DAEMON_CYCLE_LOG)) {
      const raw = readFileSync(DAEMON_CYCLE_LOG, "utf-8").trim();
      const lines = raw.split("\n").filter(Boolean);
      const recent = lines.slice(-5);
      for (const line of recent) {
        try {
          result.recentCycles.push(JSON.parse(line));
        } catch {}
      }
      if (result.recentCycles.length > 0) {
        result.lastCycle = result.recentCycles[result.recentCycles.length - 1];
        result.available = true;
      }
    }

    // Read STATE.md summary (first 20 lines, ~200 tokens max)
    if (existsSync(DAEMON_STATE)) {
      const raw = readFileSync(DAEMON_STATE, "utf-8");
      result.stateSnippet = raw.split("\n").slice(0, 20).join("\n");
    }

    // Determine health
    if (result.lastCycle) {
      const lastTime = new Date(result.lastCycle.timestamp).getTime();
      const age = Date.now() - lastTime;
      const isRecent = age < 20 * 60 * 1000; // within 20 min
      const isSuccess = result.lastCycle.status === "success";
      result.isHealthy = isRecent && isSuccess;

      // Find last error
      let cyclesSince = 0;
      for (let i = result.recentCycles.length - 1; i >= 0; i--) {
        if (result.recentCycles[i].status !== "success") {
          result.lastError = result.recentCycles[i].status;
          result.cyclesSinceError = cyclesSince;
          break;
        }
        cyclesSince++;
      }
    }
  } catch (err) {
    // Daemon files unreadable — not a crash, just unavailable
    result.available = false;
  }

  return result;
}

/**
 * Format daemon status for display (slash commands, context injection).
 * Keeps output under 500 tokens.
 */
export function formatDaemonStatus(): string {
  const s = readDaemonStatus();
  if (!s.available) {
    return "OC12 Daemon: unavailable (no cycle history found)";
  }

  const health = s.isHealthy ? "OK" : "UNHEALTHY";
  const last = s.lastCycle!;
  const age = Math.round((Date.now() - new Date(last.timestamp).getTime()) / 60000);
  const lines = [
    `OC12 Daemon: ${health}`,
    `Last cycle: ${last.timestamp} (${age}m ago) — ${last.status}`,
  ];

  if (last.duration_s) lines.push(`Duration: ${last.duration_s.toFixed(1)}s`);
  if (last.errors) lines.push(`Errors: ${last.errors}`);
  if (s.lastError) lines.push(`Last error: "${s.lastError}" (${s.cyclesSinceError} cycles ago)`);

  return lines.join("\n");
}

/** Keywords that suggest the user is asking about server/daemon health. */
const HEALTH_KEYWORDS = /\b(server|health|status|daemon|monitor|infra|cpu|ram|disk|uptime|cycle|openclaw)\b/i;

/**
 * Check if a user prompt is related to daemon/server health.
 * Used to gate context injection — only inject when relevant.
 */
export function isDaemonRelevant(prompt: string): boolean {
  return HEALTH_KEYWORDS.test(prompt);
}
