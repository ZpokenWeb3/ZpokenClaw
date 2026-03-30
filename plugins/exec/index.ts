/**
 * zpokenclaw-exec — Sandboxed Command Execution Plugin
 *
 * Provides a Docker-based sandbox for safe command execution.
 * Commands run inside disposable containers with configurable:
 * - Filesystem access (sandbox / host-ro / host-rw)
 * - Resource limits (memory, CPU, PIDs)
 * - Network isolation
 * - Timeout enforcement
 *
 * Integrates with:
 * - service-registry: image-exists health probes, budget tracking
 * - zpokenclaw eval-loop: error loop detection, context tracking
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerSandboxExecTool } from "./tools/sandbox-exec.js";
import type { ExecConfig } from "./exec/container-runner.js";

interface PluginConfig {
  imageName?: string;
  defaultTimeoutSeconds?: number;
  maxTimeoutSeconds?: number;
  defaultAccessMode?: string;
  memoryLimitMb?: number;
  cpuLimit?: number;
  maxConcurrent?: number;
  outputMaxBytes?: number;
  workspaceDir?: string;
}

export default function register(api: OpenClawPluginApi) {
  const cfg = (api.pluginConfig ?? {}) as PluginConfig;

  const homeDir = process.env.HOME ?? "/home/ubuntu";
  const defaultWorkspace = `${homeDir}/.openclaw/workspace`;

  const execConfig: ExecConfig = {
    imageName: cfg.imageName ?? "oc12-sandbox:latest",
    memoryLimitMb: cfg.memoryLimitMb ?? 1024,
    cpuLimit: cfg.cpuLimit ?? 1.0,
    maxConcurrent: cfg.maxConcurrent ?? 5,
    outputMaxBytes: cfg.outputMaxBytes ?? 102400,
    workspaceDir: cfg.workspaceDir || defaultWorkspace,
  };

  const maxTimeoutSeconds = cfg.maxTimeoutSeconds ?? 600;

  api.logger.info?.(
    `exec: loaded (image=${execConfig.imageName}, mem=${execConfig.memoryLimitMb}MB, ` +
    `cpu=${execConfig.cpuLimit}, concurrent=${execConfig.maxConcurrent})`
  );

  // Register sandbox_exec tool
  registerSandboxExecTool(api, execConfig, maxTimeoutSeconds);
  api.logger.info?.("exec: sandbox_exec tool registered");
}
