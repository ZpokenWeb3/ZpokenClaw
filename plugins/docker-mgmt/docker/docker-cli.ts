/**
 * Docker CLI wrapper — executes Docker commands safely using spawnSync
 * to avoid shell injection. All user inputs passed as array args, never
 * interpolated into shell strings.
 */

import { spawnSync } from "node:child_process";

const EXEC_TIMEOUT = 30000;
const PULL_TIMEOUT = 300000;

export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  status: string;
  state: string;
  ports: string;
  created: string;
}

export interface ContainerInspect {
  id: string;
  name: string;
  image: string;
  state: {
    status: string;
    running: boolean;
    exitCode: number;
    startedAt: string;
    finishedAt: string;
  };
  config: {
    env: string[];
    cmd: string[];
    workingDir: string;
  };
  hostConfig: {
    memory: number;
    cpuShares: number;
    networkMode: string;
  };
  mounts: Array<{ source: string; destination: string; mode: string }>;
}

function run(args: string[], timeout = EXEC_TIMEOUT): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync(args[0], args.slice(1), {
    encoding: "utf-8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

// ── List ───────────────────────────────────────────────────────

export function listContainers(all: boolean): ContainerInfo[] {
  const args = ["docker", "ps", "--format", "{{json .}}", "--no-trunc"];
  if (all) args.splice(2, 0, "-a");

  const result = run(args);
  if (!result.ok || !result.stdout) return [];

  return result.stdout.split("\n").map(line => {
    try {
      const d = JSON.parse(line);
      return {
        id: d.ID ?? "",
        name: d.Names ?? "",
        image: d.Image ?? "",
        status: d.Status ?? "",
        state: d.State ?? "",
        ports: d.Ports ?? "",
        created: d.CreatedAt ?? "",
      };
    } catch {
      return { id: "", name: "", image: "", status: "", state: "", ports: "", created: "" };
    }
  }).filter(c => c.id);
}

// ── Inspect ────────────────────────────────────────────────────

export function inspectContainer(nameOrId: string): ContainerInspect | null {
  const result = run(["docker", "inspect", nameOrId]);
  if (!result.ok) return null;

  try {
    const data = JSON.parse(result.stdout)[0];
    return {
      id: data.Id?.slice(0, 12) ?? "",
      name: (data.Name ?? "").replace(/^\//, ""),
      image: data.Config?.Image ?? "",
      state: {
        status: data.State?.Status ?? "unknown",
        running: data.State?.Running ?? false,
        exitCode: data.State?.ExitCode ?? -1,
        startedAt: data.State?.StartedAt ?? "",
        finishedAt: data.State?.FinishedAt ?? "",
      },
      config: {
        env: data.Config?.Env ?? [],
        cmd: data.Config?.Cmd ?? [],
        workingDir: data.Config?.WorkingDir ?? "",
      },
      hostConfig: {
        memory: data.HostConfig?.Memory ?? 0,
        cpuShares: data.HostConfig?.CpuShares ?? 0,
        networkMode: data.HostConfig?.NetworkMode ?? "",
      },
      mounts: (data.Mounts ?? []).map((m: any) => ({
        source: m.Source ?? "",
        destination: m.Destination ?? "",
        mode: m.Mode ?? "rw",
      })),
    };
  } catch {
    return null;
  }
}

// ── Logs ───────────────────────────────────────────────────────

export function getContainerLogs(nameOrId: string, tail: number = 100): string {
  const result = run(["docker", "logs", "--tail", String(Math.max(1, Math.min(tail, 1000))), nameOrId]);
  // docker logs sends output to both stdout and stderr
  return (result.stdout + "\n" + result.stderr).trim();
}

// ── Lifecycle ──────────────────────────────────────────────────

export function createContainer(opts: {
  image: string;
  name?: string;
  ports?: string[];
  env?: string[];
  volumes?: string[];
  memory?: string;
  cpus?: string;
  network?: string;
  command?: string;
  restart?: string;
}): { ok: boolean; containerId?: string; error?: string } {
  const args: string[] = ["docker", "run", "-d"];

  if (opts.name) args.push("--name", opts.name);
  if (opts.memory) args.push("--memory", opts.memory);
  if (opts.cpus) args.push("--cpus", opts.cpus);
  if (opts.network) args.push("--network", opts.network);
  if (opts.restart) args.push("--restart", opts.restart);

  for (const p of opts.ports ?? []) args.push("-p", p);
  for (const e of opts.env ?? []) args.push("-e", e);
  for (const v of opts.volumes ?? []) args.push("-v", v);

  args.push(opts.image);
  if (opts.command) {
    // Split command but preserve quoted strings
    args.push("sh", "-c", opts.command);
  }

  const result = run(args, 60000);
  if (!result.ok) {
    return { ok: false, error: (result.stderr || result.stdout).slice(0, 500) };
  }
  return { ok: true, containerId: result.stdout.slice(0, 12) };
}

export function startContainer(nameOrId: string): { ok: boolean; error?: string } {
  const result = run(["docker", "start", nameOrId]);
  return result.ok ? { ok: true } : { ok: false, error: result.stderr.slice(0, 300) };
}

export function stopContainer(nameOrId: string, timeout = 10): { ok: boolean; error?: string } {
  const result = run(["docker", "stop", "-t", String(timeout), nameOrId]);
  return result.ok ? { ok: true } : { ok: false, error: result.stderr.slice(0, 300) };
}

export function removeContainer(nameOrId: string, force = false): { ok: boolean; error?: string } {
  const args = ["docker", "rm"];
  if (force) args.push("-f");
  args.push(nameOrId);
  const result = run(args);
  return result.ok ? { ok: true } : { ok: false, error: result.stderr.slice(0, 300) };
}

export function pullImage(image: string): { ok: boolean; error?: string } {
  const result = run(["docker", "pull", image], PULL_TIMEOUT);
  return result.ok ? { ok: true } : { ok: false, error: result.stderr.slice(0, 500) };
}

// ── Stats ──────────────────────────────────────────────────────

export function getContainerStats(nameOrId: string): string {
  const result = run([
    "docker", "stats", "--no-stream", "--format",
    "CPU: {{.CPUPerc}} | MEM: {{.MemUsage}} | NET: {{.NetIO}} | PIDS: {{.PIDs}}",
    nameOrId,
  ]);
  return result.ok ? result.stdout : "(stats unavailable)";
}
