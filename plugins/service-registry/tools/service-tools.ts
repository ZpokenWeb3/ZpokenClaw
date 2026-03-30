/**
 * Service management tools — svc_require, svc_status, svc_budget.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  readRegistryState,
  writeRegistryState,
} from "../state/registry-state.js";
import { startServiceWithDeps, stopService } from "../services/orchestrator.js";
import { canAllocate, release } from "../registry/resource-budget.js";
import { resolveStopOrder } from "../registry/dependency-resolver.js";
import { STATE_DIR } from "../state/paths.js";

export function registerServiceTools(api: OpenClawPluginApi) {
  // ═══════════════════════════════════════════════════════════════
  // svc_require — ensure service + deps are running and healthy
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "svc_require",
    label: "Require Service",
    description: `Ensure a managed service and its dependencies are running and healthy.
Starts stopped services in dependency order. Returns status after startup attempt.`,
    parameters: Type.Object({
      service_id: Type.String({ description: "Service ID to require (e.g. 'searxng')" }),
      timeout_ms: Type.Optional(Type.Number({
        description: "Max time to wait for startup (default: 60000)",
        default: 60000,
      })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const stateDir = (toolCtx as any)?.stateDir ?? STATE_DIR;
      const state = readRegistryState(stateDir);

      if (!state) {
        return {
          content: [{ type: "text" as const, text: "No service registry state. Is service-registry running?" }],
          details: { ok: false },
        };
      }

      const record = state.services[params.service_id];
      if (!record) {
        const available = Object.keys(state.services).join(", ") || "none";
        return {
          content: [{ type: "text" as const, text: `Unknown service: "${params.service_id}". Available: ${available}` }],
          details: { ok: false },
        };
      }

      if (record.status === "healthy") {
        return {
          content: [{ type: "text" as const, text: `✅ ${record.declaration.name} is already healthy.` }],
          details: { ok: true, status: "healthy" },
        };
      }

      // Check budget before starting
      if (record.status === "stopped") {
        const check = canAllocate(state.budget, record.declaration.resources);
        if (!check.allowed) {
          return {
            content: [{ type: "text" as const, text: `Cannot start ${record.declaration.name}: ${check.reason}` }],
            details: { ok: false, budget: check },
          };
        }
      }

      const result = startServiceWithDeps(stateDir, params.service_id, params.timeout_ms);

      if (result.ok) {
        const started = result.started.length > 0 ? ` (started: ${result.started.join(", ")})` : "";
        return {
          content: [{ type: "text" as const, text: `✅ ${record.declaration.name} starting${started}. Service should be healthy within ${record.declaration.healthCheck.startupGraceMs / 1000}s.` }],
          details: { ok: true, started: result.started },
        };
      }

      return {
        content: [{ type: "text" as const, text: `❌ Failed to start ${record.declaration.name}: ${result.error}` }],
        details: { ok: false, error: result.error },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // svc_status — show all services, health, resource usage
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "svc_status",
    label: "Service Status",
    description: "Show status of all managed services, or a specific service.",
    parameters: Type.Object({
      service_id: Type.Optional(Type.String({ description: "Specific service ID, or omit for all" })),
    }),

    async execute(_toolCallId, params, toolCtx) {
      const stateDir = (toolCtx as any)?.stateDir ?? STATE_DIR;
      const state = readRegistryState(stateDir);

      if (!state) {
        return {
          content: [{ type: "text" as const, text: "No service registry state." }],
          details: { ok: false },
        };
      }

      const records = params.service_id
        ? [state.services[params.service_id]].filter(Boolean)
        : Object.values(state.services);

      if (records.length === 0) {
        const msg = params.service_id
          ? `Unknown service: "${params.service_id}"`
          : "No services registered.";
        return {
          content: [{ type: "text" as const, text: msg }],
          details: { ok: true, services: [] },
        };
      }

      const lines = records.map(r => {
        const icon = r.status === "healthy" ? "✅" :
                     r.status === "starting" ? "⏳" :
                     r.status === "stopped" ? "⏹️" :
                     r.status === "degraded" ? "⚠️" : "❌";
        const err = r.lastError ? ` (${r.lastError})` : "";
        const mem = `${r.declaration.resources.memoryMb}MB`;
        return `${icon} ${r.declaration.name} [${r.id}] — ${r.status}${err} | ${mem} | plugin: ${r.pluginId}`;
      });

      const budget = state.budget;
      lines.push(
        "",
        `Budget: ${budget.allocatedMemoryMb}/${budget.totalMemoryMb}MB memory, ` +
        `${budget.allocatedCpuShares}/${budget.totalCpuShares} CPU shares`
      );

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { ok: true, services: records.map(r => ({ id: r.id, status: r.status })) },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // svc_budget — show total budget, current allocation, headroom
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "svc_budget",
    label: "Service Budget",
    description: "Show resource budget: total limits, current allocation, and available headroom.",
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, toolCtx) {
      const stateDir = (toolCtx as any)?.stateDir ?? STATE_DIR;
      const state = readRegistryState(stateDir);

      if (!state) {
        return {
          content: [{ type: "text" as const, text: "No service registry state." }],
          details: { ok: false },
        };
      }

      const b = state.budget;
      const headMem = b.totalMemoryMb - b.allocatedMemoryMb;
      const headCpu = b.totalCpuShares - b.allocatedCpuShares;

      const perService = Object.values(state.services)
        .filter(r => r.status !== "stopped")
        .map(r => `  ${r.declaration.name}: ${r.declaration.resources.memoryMb}MB / ${r.declaration.resources.cpuShares} CPU`)
        .join("\n");

      const text = [
        `Resource Budget (cgroup: ${b.cgroupParent})`,
        ``,
        `Memory: ${b.allocatedMemoryMb} / ${b.totalMemoryMb} MB (${headMem} MB free)`,
        `CPU:    ${b.allocatedCpuShares} / ${b.totalCpuShares} shares (${headCpu} free)`,
        ``,
        perService ? `Active services:\n${perService}` : `No active services.`,
      ].join("\n");

      return {
        content: [{ type: "text" as const, text }],
        details: { ok: true, budget: b, headroomMemoryMb: headMem, headroomCpuShares: headCpu },
      };
    },
  });
}
