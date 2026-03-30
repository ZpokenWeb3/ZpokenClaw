/**
 * Registry state persistence — reads/writes service-registry.json + service-state.json.
 *
 * service-registry.json: internal registry state (services, budget, health records)
 * service-state.json: written in eval-loop's ServiceState format for cross-plugin escalation
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ServiceDeclaration } from "../registry/service-manifest.js";

// ── Registry state (our own format) ────────────────────────────────

export type ServiceStatus = "stopped" | "starting" | "healthy" | "degraded" | "unhealthy" | "stopping";

export interface ServiceRecord {
  id: string;
  pluginId: string;
  declaration: ServiceDeclaration;
  status: ServiceStatus;
  containerId?: string;
  startedAt?: string;
  lastHealthCheck?: string;
  consecutiveFailures: number;
  lastError?: string;
  autoRestartAttempts: number;
}

export interface BudgetState {
  totalMemoryMb: number;
  totalCpuShares: number;
  allocatedMemoryMb: number;
  allocatedCpuShares: number;
  cgroupParent: string;
}

export interface RegistryState {
  version: number;
  services: Record<string, ServiceRecord>;
  budget: BudgetState;
  lastUpdated: string;
}

const REGISTRY_FILE = "service-registry.json";

function registryPath(stateDir: string): string {
  return join(stateDir, REGISTRY_FILE);
}

export function createInitialRegistryState(
  totalMemoryMb: number,
  totalCpuShares: number,
  cgroupParent: string,
): RegistryState {
  return {
    version: 1,
    services: {},
    budget: {
      totalMemoryMb,
      totalCpuShares,
      allocatedMemoryMb: 0,
      allocatedCpuShares: 0,
      cgroupParent,
    },
    lastUpdated: new Date().toISOString(),
  };
}

export function readRegistryState(stateDir: string): RegistryState | null {
  const p = registryPath(stateDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as RegistryState;
  } catch {
    return null;
  }
}

export function writeRegistryState(stateDir: string, state: RegistryState): void {
  const p = registryPath(stateDir);
  const tmp = p + ".tmp";
  state.lastUpdated = new Date().toISOString();
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmp, p);
}

// ── service-state.json (eval-loop compatible format) ───────────────
// Written so eval-loop's readServiceAlerts() can read it and create
// service_down escalation records via its before_prompt_build hook.

interface EvalLoopServiceCheck {
  id: string;
  name: string;
  type: "systemd" | "port" | "http";
  target: string;
  status: "ok" | "down" | "unknown";
  message?: string;
  lastChecked: string;
  failCount: number;
  alerted: boolean;
}

interface EvalLoopServiceState {
  checks: EvalLoopServiceCheck[];
  lastRunAt: string;
}

const SERVICE_STATE_FILE = "service-state.json";

/**
 * Write service-state.json in eval-loop's format.
 * Called by orchestrator after each probe cycle.
 */
export function writeServiceStateForEvalLoop(stateDir: string, registry: RegistryState): void {
  const checks: EvalLoopServiceCheck[] = [];

  for (const [, record] of Object.entries(registry.services)) {
    const hc = record.declaration.healthCheck;
    checks.push({
      id: record.id,
      name: record.declaration.name,
      type: hc.type,
      target: hc.target,
      status: record.status === "healthy" ? "ok" : record.status === "stopped" ? "unknown" : "down",
      message: record.lastError,
      lastChecked: record.lastHealthCheck ?? "",
      failCount: record.consecutiveFailures,
      alerted: false, // eval-loop manages its own alert deduplication
    });
  }

  const state: EvalLoopServiceState = {
    checks,
    lastRunAt: new Date().toISOString(),
  };

  const p = join(stateDir, SERVICE_STATE_FILE);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmp, p);
}
