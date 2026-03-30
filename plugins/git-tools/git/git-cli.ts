/**
 * Git CLI wrapper — executes git commands safely using spawnSync
 * with argument arrays to prevent shell injection.
 */

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const TIMEOUT = 30000;
const CLONE_TIMEOUT = 300000;

const GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  HOME: process.env.HOME ?? "/home/ubuntu",
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  // Only pass SSH auth if available
  ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
};

function git(args: string[], cwd: string, timeout = TIMEOUT): { ok: boolean; stdout: string; stderr: string } {
  const opts: SpawnSyncOptions = {
    cwd,
    encoding: "utf-8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
    env: GIT_ENV,
  };
  const result = spawnSync("git", args, opts);
  return {
    ok: result.status === 0,
    stdout: ((result.stdout as string) ?? "").trim(),
    stderr: ((result.stderr as string) ?? "").trim(),
  };
}

export function isGitRepo(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

export function gitStatus(cwd: string): string {
  const r = git(["status", "--short"], cwd);
  return r.stdout || "(clean working tree)";
}

export function gitDiff(cwd: string, staged: boolean, path?: string): string {
  const args = ["diff"];
  if (staged) args.push("--cached");
  if (path) { args.push("--"); args.push(path); }
  const r = git(args, cwd);
  return r.stdout || "(no changes)";
}

export function gitLog(cwd: string, count: number, oneline: boolean): string {
  const args = ["log"];
  if (oneline) {
    args.push("--oneline");
  } else {
    args.push("--format=%h %s (%an, %ar)");
  }
  args.push(`-${Math.max(1, Math.min(count, 100))}`);
  const r = git(args, cwd);
  return r.stdout || "(no commits)";
}

export function gitAdd(cwd: string, paths: string[]): { ok: boolean; output: string } {
  if (paths.length === 0) {
    return { ok: false, output: "Error: no files specified. Provide explicit file paths to stage." };
  }
  const r = git(["add", "--", ...paths], cwd);
  return { ok: r.ok, output: r.ok ? "Staged" : r.stderr };
}

export function gitCommit(cwd: string, message: string): { ok: boolean; output: string } {
  // spawnSync passes message as a single argument — no shell escaping needed
  const r = git(["commit", "-m", message], cwd);
  return { ok: r.ok, output: r.ok ? r.stdout : r.stderr };
}

export function gitBranch(cwd: string): string {
  const r = git(["branch", "-a", "--no-color"], cwd);
  return r.stdout || "(no branches)";
}

export function gitCheckout(cwd: string, target: string, create: boolean): { ok: boolean; output: string } {
  const args = ["checkout"];
  if (create) args.push("-b");
  args.push(target);
  const r = git(args, cwd);
  return { ok: r.ok, output: r.ok ? (r.stdout || `Switched to ${target}`) : r.stderr };
}

export function gitClone(url: string, dest: string): { ok: boolean; output: string } {
  const opts: SpawnSyncOptions = {
    encoding: "utf-8",
    timeout: CLONE_TIMEOUT,
    stdio: ["ignore", "pipe", "pipe"],
    env: GIT_ENV,
  };
  const result = spawnSync("git", ["clone", url, dest], opts);
  return {
    ok: result.status === 0,
    output: result.status === 0
      ? ((result.stderr as string) ?? "").trim() || `Cloned to ${dest}`
      : ((result.stderr as string) ?? "").trim().slice(0, 500),
  };
}

export function gitPush(cwd: string, remote: string, branch: string, setUpstream: boolean): { ok: boolean; output: string } {
  const args = ["push"];
  if (setUpstream) args.push("-u");
  args.push(remote, branch);
  const r = git(args, cwd, 60000);
  return { ok: r.ok, output: r.ok ? (r.stderr || r.stdout || "Pushed") : r.stderr };
}

export function gitPull(cwd: string): { ok: boolean; output: string } {
  const r = git(["pull"], cwd, 60000);
  return { ok: r.ok, output: r.ok ? (r.stdout || "Already up to date") : r.stderr };
}

export function gitCurrentBranch(cwd: string): string {
  const r = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  return r.ok ? r.stdout : "(detached or not a repo)";
}

export function gitRemotes(cwd: string): string {
  const r = git(["remote", "-v"], cwd);
  return r.stdout || "(no remotes)";
}
