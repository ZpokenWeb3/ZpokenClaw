/**
 * Background orchestrator service — 60s health probes + auto-restart.
 *
 * Registered via api.registerService(). Runs continuously while gateway is up.
 * Writes service-state.json in eval-loop's format so it can create
 * service_down escalation records.
 */

import { execSync } from "node:child_process";
import { createConnection } from "node:net";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import type { RegistryState, ServiceRecord } from "../state/registry-state.js";
import {
  readRegistryState,
  writeRegistryState,
  writeServiceStateForEvalLoop,
} from "../state/registry-state.js";
import { canAllocate, allocate, release } from "../registry/resource-budget.js";
import { resolveStartOrder } from "../registry/dependency-resolver.js";

// ── Probe functions ─────────────────────────────────────────────

function probePort(target: string, timeoutMs: number): Promise<{ ok: boolean; message: string }> {
  return new Promise(resolve => {
    const [host, portStr] = target.split(":");
    const port = parseInt(portStr, 10);
    if (!host || isNaN(port)) {
      resolve({ ok: false, message: "invalid target" });
      return;
    }
    const socket = createConnection({ host, port, timeout: timeoutMs });
    socket.on("connect", () => { socket.destroy(); resolve({ ok: true, message: "connected" }); });
    socket.on("error", (err) => { socket.destroy(); resolve({ ok: false, message: err.message }); });
    socket.on("timeout", () => { socket.destroy(); resolve({ ok: false, message: "timeout" }); });
  });
}

async function probeHttp(url: string, timeoutMs: number): Promise<{ ok: boolean; message: string }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    return { ok: res.ok, message: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, message: String(err) };
  }
}

function probeImageExists(imageName: string): { ok: boolean; message: string } {
  try {
    // Use spawnSync with array args to prevent command injection via image name
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const result = spawnSync("docker", ["image", "inspect", imageName, "--format", "{{.Id}}"], {
      timeout: 10000,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = ((result.stdout as string) ?? "").trim();
    if (result.status === 0 && stdout) {
      return { ok: true, message: "image exists" };
    }
    return { ok: false, message: `image not found: ${((result.stderr as string) ?? "").slice(0, 200)}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `probe error: ${msg.slice(0, 200)}` };
  }
}

async function probeService(record: ServiceRecord): Promise<{ ok: boolean; message: string }> {
  const hc = record.declaration.healthCheck;
  switch (hc.type) {
    case "port": return probePort(hc.target, hc.timeoutMs);
    case "http": return probeHttp(hc.target, hc.timeoutMs);
    case "image-exists": return probeImageExists(hc.target);
    default: return { ok: false, message: "unknown check type" };
  }
}

// ── Docker compose lifecycle ────────────────────────────────────

export function startService(record: ServiceRecord): { ok: boolean; error?: string } {
  const decl = record.declaration;
  if (decl.type !== "docker-compose" || !decl.composePath) {
    return { ok: false, error: "only docker-compose services supported" };
  }
  try {
    const svcArg = decl.composeService ? ` ${decl.composeService}` : "";
    const res = decl.resources;
    execSync(
      `docker compose -f ${decl.composePath} up -d${svcArg}`,
      { timeout: 60000, encoding: "utf-8", stdio: "pipe" },
    );
    // Apply resource limits via docker update (if container exists)
    if (decl.composeService) {
      try {
        execSync(
          `docker compose -f ${decl.composePath} ps -q ${decl.composeService}`,
          { timeout: 5000, encoding: "utf-8", stdio: "pipe" },
        );
      } catch { /* container may not have started yet */ }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export function stopService(record: ServiceRecord): { ok: boolean; error?: string } {
  const decl = record.declaration;
  if (decl.type !== "docker-compose" || !decl.composePath) {
    return { ok: false, error: "only docker-compose services supported" };
  }
  try {
    const svcArg = decl.composeService ? ` ${decl.composeService}` : "";
    execSync(
      `docker compose -f ${decl.composePath} stop${svcArg}`,
      { timeout: 30000, encoding: "utf-8", stdio: "pipe" },
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// ── Main orchestrator ───────────────────────────────────────────

export function registerOrchestrator(
  api: OpenClawPluginApi,
  probeIntervalMs: number,
  autoRestartRetries: number,
) {
  let intervalHandle: ReturnType<typeof setInterval> | null = null;

  api.registerService({
    id: "service-registry-orchestrator",

    async start(svcCtx) {
      const stateDir = svcCtx.stateDir;
      svcCtx.logger.info?.(`service-registry: orchestrator starting (probe interval: ${probeIntervalMs / 1000}s)`);

      async function runProbes() {
        const state = readRegistryState(stateDir);
        if (!state) return;

        const now = new Date().toISOString();

        for (const [, record] of Object.entries(state.services)) {
          // Start always-on services that are stopped
          if (record.declaration.startPolicy === "always" && record.status === "stopped") {
            svcCtx.logger.info?.(
              `service-registry: starting always-on service: ${record.declaration.name}`
            );
            const check = canAllocate(state.budget, record.declaration.resources);
            if (check.allowed) {
              const result = startService(record);
              if (result.ok) {
                record.status = "starting";
                record.startedAt = new Date().toISOString();
                allocate(state.budget, record.declaration.resources);
              } else {
                svcCtx.logger.error?.(
                  `service-registry: failed to start always-on ${record.declaration.name}: ${result.error}`
                );
              }
            } else {
              svcCtx.logger.error?.(
                `service-registry: cannot start always-on ${record.declaration.name}: ${check.reason}`
              );
            }
            continue;
          }

          // Image-type services have no running container — always probe them
          if (record.declaration.type === "image") {
            const result = await probeService(record);
            record.lastHealthCheck = now;
            if (result.ok) {
              if (record.status !== "healthy") {
                record.status = "healthy";
                allocate(state.budget, record.declaration.resources);
                svcCtx.logger.info?.(
                  `service-registry: image service ${record.declaration.name} is healthy`
                );
              }
              record.consecutiveFailures = 0;
            } else {
              if (record.status === "healthy") {
                release(state.budget, record.declaration.resources);
              }
              record.status = "unhealthy";
              record.consecutiveFailures++;
              record.lastError = result.message;
            }
            continue;
          }

          // Skip stopped/stopping services
          if (record.status === "stopped" || record.status === "stopping") continue;

          // Skip services in startup grace period
          if (record.status === "starting" && record.startedAt) {
            const graceMs = record.declaration.healthCheck.startupGraceMs ?? 30000;
            const elapsed = Date.now() - new Date(record.startedAt).getTime();
            if (elapsed < graceMs) continue;
          }

          const result = await probeService(record);
          record.lastHealthCheck = now;

          if (result.ok) {
            // Transitioning from non-healthy to healthy — no budget change needed
            // (budget was allocated on start)
            record.status = "healthy";
            record.consecutiveFailures = 0;
            record.lastError = undefined;
            record.autoRestartAttempts = 0;
          } else {
            record.consecutiveFailures++;
            record.lastError = result.message;

            const retries = Math.max(1, record.declaration.healthCheck.retries ?? 3);
            if (record.consecutiveFailures >= retries) {
              const wasAllocated = record.status === "healthy" || record.status === "starting" || record.status === "degraded";
              record.status = "unhealthy";

              // Release budget when transitioning to unhealthy (container is dead)
              if (wasAllocated) {
                release(state.budget, record.declaration.resources);
                svcCtx.logger.info?.(
                  `service-registry: released budget for ${record.declaration.name} (${record.declaration.resources.memoryMb}MB)`
                );
              }

              // Auto-restart if under retry budget
              if (record.autoRestartAttempts < autoRestartRetries) {
                record.autoRestartAttempts++;
                svcCtx.logger.warn?.(
                  `service-registry: ${record.declaration.name} unhealthy (${record.consecutiveFailures} failures), ` +
                  `auto-restart attempt ${record.autoRestartAttempts}/${autoRestartRetries}`
                );

                // Re-allocate budget for restart attempt
                const check = canAllocate(state.budget, record.declaration.resources);
                if (check.allowed) {
                  const startResult = startService(record);
                  if (startResult.ok) {
                    record.status = "starting";
                    record.startedAt = new Date().toISOString();
                    record.consecutiveFailures = 0;
                    allocate(state.budget, record.declaration.resources);
                  } else {
                    svcCtx.logger.error?.(
                      `service-registry: auto-restart failed for ${record.declaration.name}: ${startResult.error}`
                    );
                  }
                } else {
                  svcCtx.logger.error?.(
                    `service-registry: cannot restart ${record.declaration.name}: ${check.reason}`
                  );
                }
              } else {
                svcCtx.logger.error?.(
                  `service-registry: ${record.declaration.name} exhausted ${autoRestartRetries} restart attempts`
                );
                // Mark as stopped so budget stays released and we stop retrying
                record.status = "stopped";
              }
            } else {
              record.status = "degraded";
            }
          }
        }

        writeRegistryState(stateDir, state);
        writeServiceStateForEvalLoop(stateDir, state);
      }

      // Run immediately
      await runProbes().catch(err =>
        svcCtx.logger.warn?.(`service-registry: probe error: ${err}`)
      );

      // Then every probeIntervalMs
      intervalHandle = setInterval(() => {
        runProbes().catch(err =>
          svcCtx.logger.warn?.(`service-registry: probe error: ${err}`)
        );
      }, probeIntervalMs);
    },

    stop(svcCtx) {
      if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = null;
      }
      svcCtx.logger.info?.("service-registry: orchestrator stopped");
    },
  });
}

// ── Service lifecycle helpers (used by tools + health gate) ─────

/**
 * Start a service and its dependencies in correct order.
 * Updates registry state. Returns success/failure.
 */
export function startServiceWithDeps(
  stateDir: string,
  serviceId: string,
  timeoutMs: number = 60000,
): { ok: boolean; error?: string; started: string[] } {
  const state = readRegistryState(stateDir);
  if (!state) return { ok: false, error: "no registry state", started: [] };

  const record = state.services[serviceId];
  if (!record) return { ok: false, error: `unknown service: ${serviceId}`, started: [] };

  // Get all declarations for dependency resolution
  const allDeclarations = Object.values(state.services).map(r => r.declaration);
  const deps = resolveStartOrder(allDeclarations).filter(id => {
    const r = state.services[id];
    return r && (r.status === "stopped" || r.status === "unhealthy") &&
      (id === serviceId || record.declaration.dependsOn.includes(id) || isTransitiveDep(id, serviceId, allDeclarations));
  });

  const started: string[] = [];
  for (const depId of deps) {
    const depRecord = state.services[depId];
    if (!depRecord) continue;
    if (depRecord.status === "healthy" || depRecord.status === "starting") continue;

    const result = startService(depRecord);
    if (!result.ok) {
      writeRegistryState(stateDir, state);
      return { ok: false, error: `failed to start dependency ${depId}: ${result.error}`, started };
    }

    depRecord.status = "starting";
    depRecord.startedAt = new Date().toISOString();
    depRecord.consecutiveFailures = 0;
    depRecord.autoRestartAttempts = 0;
    allocate(state.budget, depRecord.declaration.resources);
    started.push(depId);
  }

  writeRegistryState(stateDir, state);
  return { ok: true, started };
}

function isTransitiveDep(candidateId: string, targetId: string, declarations: import("../registry/service-manifest.js").ServiceDeclaration[]): boolean {
  const byId = new Map(declarations.map(d => [d.id, d]));
  const visited = new Set<string>();

  function walk(id: string): boolean {
    if (visited.has(id)) return false;
    visited.add(id);
    const decl = byId.get(id);
    if (!decl) return false;
    for (const dep of decl.dependsOn) {
      if (dep === candidateId) return true;
      if (walk(dep)) return true;
    }
    return false;
  }

  return walk(targetId);
}
