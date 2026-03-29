/**
 * Service health monitor — background service via registerService().
 *
 * Probes managed services every 15 minutes:
 * - systemd unit status
 * - TCP port probes
 * - HTTP health endpoints
 *
 * Results written to service-state.json.
 * before_prompt_build reads alerts on heartbeat turns.
 */

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

export interface ServiceCheck {
  id: string;
  name: string;
  type: "systemd" | "port" | "http";
  /** For systemd: unit name. For port: "host:port". For http: URL */
  target: string;
  /** Last check result */
  status: "ok" | "down" | "unknown";
  message?: string;
  lastChecked: string;
  /** Consecutive failures */
  failCount: number;
  /** Was the user already alerted for this outage? */
  alerted: boolean;
}

export interface ServiceState {
  checks: ServiceCheck[];
  lastRunAt: string;
}

const STATE_FILE = "service-state.json";
const CHECK_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes (was 15 min — Gap #4)
const MAX_ALERT_FAILURES = 2; // Alert after 2 consecutive failures

/** Default services to monitor (based on known OpenClaw infrastructure) */
function getDefaultChecks(): ServiceCheck[] {
  return [
    {
      id: "openclaw-gateway",
      name: "OpenClaw Gateway",
      type: "port",
      target: "127.0.0.1:18789",
      status: "unknown",
      lastChecked: "",
      failCount: 0,
      alerted: false,
    },
    {
      id: "claude-proxy",
      name: "Claude Code Proxy",
      type: "port",
      target: "127.0.0.1:42069",
      status: "unknown",
      lastChecked: "",
      failCount: 0,
      alerted: false,
    },
  ];
}

function statePath(stateDir: string): string {
  return join(stateDir, STATE_FILE);
}

function readServiceState(stateDir: string): ServiceState {
  const p = statePath(stateDir);
  if (!existsSync(p)) {
    return { checks: getDefaultChecks(), lastRunAt: "" };
  }
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as ServiceState;
  } catch {
    return { checks: getDefaultChecks(), lastRunAt: "" };
  }
}

function writeServiceState(stateDir: string, state: ServiceState): void {
  writeFileSync(statePath(stateDir), JSON.stringify(state, null, 2), "utf-8");
}

/** Read service state for injection by before_prompt_build */
export function readServiceAlerts(stateDir: string): string | null {
  const state = readServiceState(stateDir);
  const down = state.checks.filter(c => c.status === "down" && c.failCount >= MAX_ALERT_FAILURES);
  if (down.length === 0) return null;

  const lines = down.map(c =>
    `  🔴 ${c.name} (${c.type}:${c.target}) — down since ${c.lastChecked}` +
    (c.message ? `: ${c.message}` : "")
  );

  return [
    `[SERVICE ALERT — ${down.length} service(s) down]`,
    ...lines,
    ``,
    `→ Investigate and attempt auto-restart if safe. Escalate to user if restart fails.`,
  ].join("\n");
}

// ── Probe functions ─────────────────────────────────────────────────

function probeSystemd(unit: string): { ok: boolean; message: string } {
  try {
    const result = execSync(
      `systemctl --user is-active ${unit} 2>/dev/null || systemctl is-active ${unit} 2>/dev/null`,
      { encoding: "utf-8", timeout: 5000 }
    ).trim();
    return { ok: result === "active", message: result };
  } catch {
    return { ok: false, message: "unit not found or inactive" };
  }
}

function probePort(target: string): Promise<{ ok: boolean; message: string }> {
  return new Promise(resolve => {
    const [host, portStr] = target.split(":");
    const port = parseInt(portStr, 10);
    if (!host || isNaN(port)) {
      resolve({ ok: false, message: "invalid target" });
      return;
    }

    const socket = createConnection({ host, port, timeout: 5000 });
    socket.on("connect", () => {
      socket.destroy();
      resolve({ ok: true, message: "connected" });
    });
    socket.on("error", (err) => {
      socket.destroy();
      resolve({ ok: false, message: err.message });
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve({ ok: false, message: "timeout" });
    });
  });
}

async function probeHttp(url: string): Promise<{ ok: boolean; message: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    return { ok: res.ok, message: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, message: String(err) };
  }
}

// ── Service registration ────────────────────────────────────────────

export function registerHealthMonitor(api: OpenClawPluginApi) {
  let intervalHandle: ReturnType<typeof setInterval> | null = null;

  api.registerService({
    id: "oc12-eval-loop-health-monitor",

    async start(svcCtx) {
      const stateDir = svcCtx.stateDir;

      // Defer to oc12-service-registry if it's running (it handles 60s probes + auto-restart)
      const registryStatePath = join(stateDir, "..", "service-registry.json");
      if (existsSync(registryStatePath)) {
        svcCtx.logger.info?.(
          "oc12-eval-loop-health-monitor: deferring to oc12-service-registry (detected service-registry.json)"
        );
        return;
      }

      svcCtx.logger.info?.("oc12-eval-loop-health-monitor: starting (interval: 2min)");

      async function runChecks() {
        const state = readServiceState(stateDir);
        const now = new Date().toISOString();

        for (const check of state.checks) {
          let result: { ok: boolean; message: string };

          switch (check.type) {
            case "systemd":
              result = probeSystemd(check.target);
              break;
            case "port":
              result = await probePort(check.target);
              break;
            case "http":
              result = await probeHttp(check.target);
              break;
            default:
              result = { ok: false, message: "unknown check type" };
          }

          check.lastChecked = now;
          if (result.ok) {
            check.status = "ok";
            check.failCount = 0;
            check.alerted = false;
            check.message = undefined;
          } else {
            check.status = "down";
            check.failCount++;
            check.message = result.message;
          }
        }

        state.lastRunAt = now;
        writeServiceState(stateDir, state);

        const down = state.checks.filter(c => c.status === "down");
        if (down.length > 0) {
          svcCtx.logger.warn?.(
            `oc12-eval-loop-health-monitor: ${down.length} service(s) down: ` +
            down.map(c => `${c.name}(${c.message})`).join(", ")
          );
        }
      }

      // Run immediately on start
      await runChecks().catch(err =>
        svcCtx.logger.warn?.(`oc12-eval-loop-health-monitor: check error: ${err}`)
      );

      // Then every 15 minutes
      intervalHandle = setInterval(() => {
        runChecks().catch(err =>
          svcCtx.logger.warn?.(`oc12-eval-loop-health-monitor: check error: ${err}`)
        );
      }, CHECK_INTERVAL_MS);
    },

    stop(svcCtx) {
      if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
      }
      svcCtx.logger.info?.("oc12-eval-loop-health-monitor: stopped");
    },
  });
}
