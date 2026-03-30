/**
 * Container runner — executes commands inside Docker sandbox containers.
 *
 * Each call creates a new container via `docker run --rm`. The container is
 * automatically removed on exit. Output is captured and truncated if needed.
 */

import { spawn, spawnSync } from "node:child_process";
import { resolveMounts, type AccessMode } from "./mount-resolver.js";

export interface ExecConfig {
  imageName: string;
  memoryLimitMb: number;
  cpuLimit: number;
  maxConcurrent: number;
  outputMaxBytes: number;
  workspaceDir: string;
}

export interface ExecRequest {
  command: string;
  accessMode: AccessMode;
  mounts: string[];
  timeoutSeconds: number;
  workingDir: string;
  env: Record<string, string>;
  network: boolean;
  runAsRoot: boolean;
}

export interface ExecResult {
  exitCode: number;
  output: string;
  durationMs: number;
  truncated: boolean;
  timedOut: boolean;
  accessMode: string;
  mountErrors: string[];
}

// Track active containers for concurrency limiting
let activeCount = 0;

export function getActiveCount(): number {
  return activeCount;
}

export async function runInSandbox(
  config: ExecConfig,
  request: ExecRequest,
): Promise<ExecResult> {
  // Concurrency check
  if (activeCount >= config.maxConcurrent) {
    return {
      exitCode: 1,
      output: `Concurrency limit reached: ${activeCount}/${config.maxConcurrent} sandbox containers running. Wait for a running command to finish.`,
      durationMs: 0,
      truncated: false,
      timedOut: false,
      accessMode: request.accessMode,
      mountErrors: [],
    };
  }

  // Resolve mounts
  const mountResult = resolveMounts(
    request.accessMode,
    config.workspaceDir,
    request.mounts,
  );

  // If there are blocking errors (not just warnings), fail
  const blockingErrors = mountResult.errors.filter(e => !e.startsWith("Warning:"));
  if (blockingErrors.length > 0) {
    return {
      exitCode: 1,
      output: `Mount security errors:\n${blockingErrors.join("\n")}`,
      durationMs: 0,
      truncated: false,
      timedOut: false,
      accessMode: request.accessMode,
      mountErrors: mountResult.errors,
    };
  }

  // Build docker run args
  const containerName = `zpkn-exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const args: string[] = [
    "run", "--rm",
    "--name", containerName,
    `--memory=${config.memoryLimitMb}m`,
    `--cpus=${config.cpuLimit}`,
    "--pids-limit=256",
  ];

  // Network
  if (!request.network) {
    args.push("--network=none");
  }

  // User — when mounting host directories, use host UID/GID for permission compatibility
  if (!request.runAsRoot) {
    if (request.accessMode === "host-ro" || request.accessMode === "host-rw") {
      // Match host user's UID/GID so mounted files are accessible
      const uid = process.getuid?.() ?? 1000;
      const gid = process.getgid?.() ?? 1000;
      args.push("--user", `${uid}:${gid}`);
    } else {
      args.push("--user", "sandbox");
    }
  }

  // Read-only root FS in sandbox mode (not when host-rw, since writes may need /tmp etc.)
  if (request.accessMode === "sandbox") {
    args.push("--read-only");
    // Provide writable /tmp and /workspace in sandbox mode
    args.push("--tmpfs", "/tmp:rw,size=256m");
    args.push("--tmpfs", "/workspace:rw,size=256m");
  }

  // Volume mounts
  args.push(...mountResult.flags);

  // Working directory
  args.push("--workdir", request.workingDir);

  // Environment variables
  for (const [key, value] of Object.entries(request.env)) {
    args.push("-e", `${key}=${value}`);
  }

  // Image and command
  args.push(config.imageName);
  args.push("bash", "-c", request.command);

  const startTime = Date.now();
  activeCount++;

  try {
    return await new Promise<ExecResult>((resolve) => {
      let output = "";
      let truncated = false;
      let timedOut = false;
      let killed = false;

      const proc = spawn("docker", args, {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: request.timeoutSeconds * 1000,
      });

      function appendOutput(chunk: Buffer) {
        const text = chunk.toString("utf-8");
        output += text;

        // Truncate from beginning if too large (keep tail — errors are at the end)
        if (Buffer.byteLength(output, "utf-8") > config.outputMaxBytes) {
          const bytes = Buffer.from(output, "utf-8");
          output = "[... output truncated — showing last " +
            Math.round(config.outputMaxBytes / 1024) + "KB ...]\n" +
            bytes.subarray(Math.max(0, bytes.length - config.outputMaxBytes)).toString("utf-8");
          truncated = true;
        }
      }

      proc.stdout?.on("data", appendOutput);
      proc.stderr?.on("data", appendOutput);

      // Timeout handling — spawn's timeout sends SIGTERM, we follow up with SIGKILL
      const killTimer = setTimeout(() => {
        if (!killed) {
          timedOut = true;
          killed = true;
          // Force-kill the container (docker run --rm handles cleanup)
          try {
            spawnSync("docker", ["kill", containerName], { timeout: 5000, stdio: "ignore" });
          } catch { /* container may have already exited */ }
        }
      }, (request.timeoutSeconds + 5) * 1000);

      proc.on("close", (code) => {
        clearTimeout(killTimer);
        const durationMs = Date.now() - startTime;

        // Exit 137 = killed (SIGKILL, usually OOM or timeout)
        if (code === 137 && !timedOut) {
          output += "\n[Container killed — likely OOM (memory limit: " + config.memoryLimitMb + "MB)]";
        }
        if (timedOut) {
          output += "\n[Command timed out after " + request.timeoutSeconds + "s]";
        }

        resolve({
          exitCode: code ?? 1,
          output: output.trim(),
          durationMs,
          truncated,
          timedOut,
          accessMode: request.accessMode,
          mountErrors: mountResult.errors.filter(e => e.startsWith("Warning:")),
        });
      });

      proc.on("error", (err) => {
        clearTimeout(killTimer);
        resolve({
          exitCode: 1,
          output: `Failed to start container: ${err.message}`,
          durationMs: Date.now() - startTime,
          truncated: false,
          timedOut: false,
          accessMode: request.accessMode,
          mountErrors: [],
        });
      });
    });
  } finally {
    activeCount--;
  }
}
