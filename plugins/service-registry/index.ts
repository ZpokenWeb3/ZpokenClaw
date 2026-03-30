/**
 * Service Registry Plugin
 *
 * Central registry where capability plugins declare Docker service dependencies.
 * Manages lifecycle, health probes (60s), dependency ordering, resource budget,
 * and pre-exec health gating.
 *
 * Architecture:
 * 1. On load: discover service-manifest.json files from all extension dirs
 * 2. Register services into registry state with budget tracking
 * 3. Start orchestrator (60s background health probes + auto-restart)
 * 4. Pre-exec health gate (before_tool_call at priority 100)
 * 5. Tools: svc_require, svc_status, svc_budget
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { join } from "node:path";
import { discoverManifests } from "./registry/service-manifest.js";
import {
  readRegistryState,
  writeRegistryState,
  createInitialRegistryState,
} from "./state/registry-state.js";
import { ensureCgroupSlice, canAllocate, allocate } from "./registry/resource-budget.js";
import { registerOrchestrator } from "./services/orchestrator.js";
import { registerPreExecHealthGate } from "./hooks/pre-exec-health-gate.js";
import { registerServiceTools } from "./tools/service-tools.js";

interface PluginConfig {
  budgetMemoryMb?: number;
  budgetCpuShares?: number;
  probeIntervalMs?: number;
  autoRestartRetries?: number;
  cgroupParent?: string;
  toolServiceMap?: Record<string, string>;
}

export default function register(api: OpenClawPluginApi) {
  const cfg = (api.pluginConfig ?? {}) as PluginConfig;

  const budgetMemoryMb = cfg.budgetMemoryMb ?? 3072;
  const budgetCpuShares = cfg.budgetCpuShares ?? 2048;
  const probeIntervalMs = cfg.probeIntervalMs ?? 60000;
  const autoRestartRetries = cfg.autoRestartRetries ?? 3;
  const cgroupParent = cfg.cgroupParent ?? "zpokenclaw-services.slice";
  const toolServiceMap = cfg.toolServiceMap ?? {};

  api.logger.info?.(`service-registry: loading (budget: ${budgetMemoryMb}MB/${budgetCpuShares}cpu, probe: ${probeIntervalMs / 1000}s)`);

  // ── 1. Discover manifests from extension directories ───────────
  // Extensions live at ~/.openclaw/extensions/*/
  // Use known base path — api.resolvePath resolves relative to workspace, not plugin dir
  const homeDir = process.env.HOME ?? "/home/ubuntu";
  const extensionsDir = join(homeDir, ".openclaw", "extensions");

  const manifests = discoverManifests(extensionsDir);
  api.logger.info?.(`service-registry: discovered ${manifests.length} manifest(s) from ${extensionsDir}`);

  // ── 2. Initialize or load registry state ───────────────────────
  const stateDir = join(homeDir, ".openclaw"); // Shared state dir — eval-loop reads service-state.json from here
  let state = readRegistryState(stateDir);

  if (!state) {
    state = createInitialRegistryState(budgetMemoryMb, budgetCpuShares, cgroupParent);
  }

  // Update budget limits from config (may have changed)
  state.budget.totalMemoryMb = budgetMemoryMb;
  state.budget.totalCpuShares = budgetCpuShares;
  state.budget.cgroupParent = cgroupParent;

  // Register discovered services
  for (const manifest of manifests) {
    for (const svc of manifest.services) {
      // Preserve existing record state if service was already registered
      const existing = state.services[svc.id];
      if (existing) {
        if (existing.pluginId !== manifest.pluginId) {
          api.logger.warn?.(
            `service-registry: service "${svc.id}" declared by both ${existing.pluginId} and ${manifest.pluginId} — using ${manifest.pluginId}`
          );
        }
        existing.declaration = svc;
        existing.pluginId = manifest.pluginId;
      } else {
        state.services[svc.id] = {
          id: svc.id,
          pluginId: manifest.pluginId,
          declaration: svc,
          status: "stopped",
          consecutiveFailures: 0,
          autoRestartAttempts: 0,
        };
      }
    }
  }

  writeRegistryState(stateDir, state);

  // ── 3. Create cgroup slice ─────────────────────────────────────
  const sliceCreated = ensureCgroupSlice(budgetMemoryMb, budgetCpuShares, cgroupParent);
  if (sliceCreated) {
    api.logger.info?.(`service-registry: cgroup slice ${cgroupParent} ready`);
  } else {
    api.logger.warn?.(`service-registry: failed to create cgroup slice ${cgroupParent} — budget enforcement is software-only`);
  }

  // ── 4. Start orchestrator (background health probes) ───────────
  registerOrchestrator(api, probeIntervalMs, autoRestartRetries);
  api.logger.info?.("service-registry: orchestrator service registered");

  // ── 5. Pre-exec health gate ────────────────────────────────────
  registerPreExecHealthGate(api, toolServiceMap);
  api.logger.info?.("service-registry: pre-exec health gate registered (priority: 100)");

  // ── 6. Service management tools ────────────────────────────────
  registerServiceTools(api);
  api.logger.info?.("service-registry: tools registered (svc_require, svc_status, svc_budget)");

  // Always-on services are started by the orchestrator on its first probe cycle.
}
