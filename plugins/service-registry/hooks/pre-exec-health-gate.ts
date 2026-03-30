/**
 * Pre-execution health gate — before_tool_call hook at priority 100.
 *
 * When an agent calls a tool that requires Docker services:
 * 1. Look up tool → plugin → services via toolServiceMap
 * 2. Check all required services are healthy
 * 3. If unhealthy + on-demand → attempt auto-start
 * 4. If still unhealthy → block with actionable error
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { readRegistryState } from "../state/registry-state.js";
import { startServiceWithDeps } from "../services/orchestrator.js";
import { STATE_DIR } from "../state/paths.js";

export function registerPreExecHealthGate(
  api: OpenClawPluginApi,
  toolServiceMap: Record<string, string>,
) {
  api.on("before_tool_call", (event, ctx) => {
    try {
      const toolName = event.toolName;
      const pluginId = toolServiceMap[toolName];
      if (!pluginId) return; // tool not mapped to any service — pass through

      const stateDir = (ctx as any).stateDir ?? STATE_DIR;
      const state = readRegistryState(stateDir);
      if (!state) return; // no registry — pass through (Phase B might not be fully set up)

      // Find all services declared by this plugin
      const requiredServices = Object.values(state.services)
        .filter(r => r.pluginId === pluginId);

      if (requiredServices.length === 0) return; // plugin has no declared services

      // Check health of all required services
      const unhealthy = requiredServices.filter(r =>
        r.status !== "healthy" && r.status !== "starting"
      );

      if (unhealthy.length === 0) return; // all healthy — pass through

      // Attempt auto-start for on-demand services
      for (const record of unhealthy) {
        if (record.declaration.startPolicy === "on-demand" || record.declaration.startPolicy === "always") {
          const result = startServiceWithDeps(stateDir, record.id);
          if (result.ok) {
            api.logger.info?.(
              `service-registry: auto-started ${record.declaration.name} (+ deps: ${result.started.join(", ") || "none"}) for tool ${toolName}`
            );
          } else {
            api.logger.warn?.(
              `service-registry: failed to auto-start ${record.declaration.name}: ${result.error}`
            );
          }
        }
      }

      // Re-check after auto-start attempts
      const updatedState = readRegistryState(stateDir);
      if (!updatedState) return;

      const stillUnhealthy = Object.values(updatedState.services)
        .filter(r => r.pluginId === pluginId && r.status !== "healthy" && r.status !== "starting");

      if (stillUnhealthy.length === 0) return; // auto-start worked

      // Block the tool call with actionable error
      const serviceList = stillUnhealthy
        .map(r => `${r.declaration.name} (${r.status}: ${r.lastError ?? "unknown"})`)
        .join(", ");

      return {
        block: true,
        blockReason: `SERVICE UNAVAILABLE: ${serviceList}. ` +
          `Required by tool "${toolName}". ` +
          `Call svc_require("${stillUnhealthy[0].id}") to start, or use a different approach.`,
      };
    } catch (err) {
      api.logger.warn?.(`service-registry: health gate error (failing open): ${String(err)}`);
    }
  }, { priority: 100 });
}
