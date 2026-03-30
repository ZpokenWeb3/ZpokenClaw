/**
 * sandbox_exec tool — execute commands inside Docker sandbox.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { runInSandbox, getActiveCount, type ExecConfig } from "../exec/container-runner.js";
import type { AccessMode } from "../exec/mount-resolver.js";

export function registerSandboxExecTool(
  api: OpenClawPluginApi,
  config: ExecConfig,
  maxTimeoutSeconds: number,
) {
  api.registerTool({
    name: "sandbox_exec",
    label: "Sandbox Execute",
    description: `Execute a command inside an isolated Docker sandbox.

The sandbox provides:
- Process isolation (Docker container, non-root user)
- Resource limits (${config.memoryLimitMb}MB RAM, ${config.cpuLimit} CPU, 256 PIDs)
- Configurable filesystem access (sandbox/host-ro/host-rw)
- Network isolation by default (enable with network=true for npm/pip/git)
- Automatic cleanup (container removed after execution)

Pre-installed tools: Node.js 22, Python 3.12, git, curl, jq, make, gcc.

Access modes:
- "sandbox" (default): Fully isolated. No host filesystem access. Files are lost on exit.
- "host-ro": Read-only access to the workspace directory.
- "host-rw": Read-write access to the workspace directory. Use for code generation and builds.

Max concurrent containers: ${config.maxConcurrent}. Currently running: check details.active_count.`,

    parameters: Type.Object({
      command: Type.String({
        description: "Shell command to execute (runs via bash -c)",
      }),
      access_mode: Type.Optional(Type.Union([
        Type.Literal("sandbox"),
        Type.Literal("host-ro"),
        Type.Literal("host-rw"),
      ], {
        description: 'Filesystem access level. "sandbox" = isolated (default), "host-ro" = read-only workspace, "host-rw" = read-write workspace',
      })),
      mounts: Type.Optional(Type.Array(Type.String(), {
        description: 'Additional host mounts in "/host/path:/container/path[:ro|rw]" format',
      })),
      timeout_seconds: Type.Optional(Type.Number({
        description: `Command timeout in seconds (1-${maxTimeoutSeconds}, default: ${config.memoryLimitMb > 512 ? 120 : 60})`,
        minimum: 1,
        maximum: maxTimeoutSeconds,
      })),
      working_dir: Type.Optional(Type.String({
        description: "Working directory inside container (default: /workspace)",
      })),
      env: Type.Optional(Type.Record(Type.String(), Type.String(), {
        description: "Environment variables to set inside the container",
      })),
      network: Type.Optional(Type.Boolean({
        description: "Enable network access (default: false). Required for npm install, pip install, git clone, curl.",
      })),
      run_as_root: Type.Optional(Type.Boolean({
        description: "Run as root inside container (default: false). Required for apt install, system config.",
      })),
    }),

    async execute(_toolCallId, params) {
      const command = params.command;
      if (!command || typeof command !== "string" || !command.trim()) {
        return {
          content: [{ type: "text" as const, text: "Error: command is required and must be non-empty" }],
          details: { exit_code: 1, error: "empty_command" },
        };
      }

      const accessMode: AccessMode = (params.access_mode as AccessMode) ?? "sandbox";
      const timeoutSeconds = Math.min(
        Math.max(params.timeout_seconds ?? 120, 1),
        maxTimeoutSeconds,
      );

      const result = await runInSandbox(config, {
        command: command.trim(),
        accessMode,
        mounts: params.mounts ?? [],
        timeoutSeconds,
        workingDir: params.working_dir ?? "/workspace",
        env: params.env ?? {},
        network: params.network ?? false,
        runAsRoot: params.run_as_root ?? false,
      });

      return {
        content: [{ type: "text" as const, text: result.output || "(no output)" }],
        details: {
          exit_code: result.exitCode,
          duration_ms: result.durationMs,
          truncated: result.truncated,
          timed_out: result.timedOut,
          access_mode: result.accessMode,
          active_count: getActiveCount(),
          mount_errors: result.mountErrors.length > 0 ? result.mountErrors : undefined,
        },
      };
    },
  });
}
