/**
 * Git tools — status, diff, log, add, commit, branch, checkout, clone, push, pull.
 */

import { Type } from "@sinclair/typebox";
import { resolve } from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  isGitRepo, gitStatus, gitDiff, gitLog, gitAdd, gitCommit,
  gitBranch, gitCheckout, gitClone, gitPush, gitPull, gitStash,
  gitCurrentBranch, gitRemotes,
} from "../git/git-cli.js";

const OUTPUT_MAX = 100 * 1024;

function cap(text: string): string {
  if (Buffer.byteLength(text, "utf-8") <= OUTPUT_MAX) return text;
  const buf = Buffer.from(text, "utf-8");
  return "[... truncated ...]\n" + buf.subarray(buf.length - OUTPUT_MAX + 100).toString("utf-8");
}

export function registerGitTools(api: OpenClawPluginApi, allowedDirs: string[]) {

  function validateDir(dir: string): string | null {
    const resolved = resolve(dir);
    const ok = allowedDirs.some(d => resolved === resolve(d) || resolved.startsWith(resolve(d) + "/"));
    return ok ? null : `Access denied: "${resolved}" outside allowed directories`;
  }

  // ═══════════════════════════════════════════════════════════
  // git_status
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_status",
    label: "Git Status",
    description: "Show working tree status (modified, staged, untracked files) and current branch.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      if (!isGitRepo(params.path)) return { content: [{ type: "text" as const, text: "Not a git repository." }], details: { ok: false } };
      const branch = gitCurrentBranch(params.path);
      const status = gitStatus(params.path);
      return { content: [{ type: "text" as const, text: `Branch: ${branch}\n\n${status}` }], details: { ok: true } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_diff
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_diff",
    label: "Git Diff",
    description: "Show changes in working tree or staged area.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
      staged: Type.Optional(Type.Boolean({ description: "Show staged changes (default: false)" })),
      file: Type.Optional(Type.String({ description: "Diff specific file only" })),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const diff = gitDiff(params.path, params.staged ?? false, params.file);
      return { content: [{ type: "text" as const, text: cap(diff) }], details: { ok: true } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_log
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_log",
    label: "Git Log",
    description: "Show recent commit history.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
      count: Type.Optional(Type.Number({ description: "Number of commits (default: 20)", maximum: 100 })),
      oneline: Type.Optional(Type.Boolean({ description: "Compact one-line format (default: true)" })),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const log = gitLog(params.path, params.count ?? 20, params.oneline ?? true);
      return { content: [{ type: "text" as const, text: cap(log) }], details: { ok: true } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_add
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_add",
    label: "Git Add",
    description: "Stage files for commit. Specify file paths relative to the repo root.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
      files: Type.Array(Type.String(), { description: 'Files to stage (e.g. ["src/index.ts", "README.md"])' }),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      try {
        gitAdd(params.path, params.files);
        return { content: [{ type: "text" as const, text: `Staged: ${params.files.join(", ")}` }], details: { ok: true } };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `Error: ${e}` }], details: { ok: false } };
      }
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_commit
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_commit",
    label: "Git Commit",
    description: "Create a commit with staged changes. Stage files first with git_add.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
      message: Type.String({ description: "Commit message" }),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const result = gitCommit(params.path, params.message);
      return {
        content: [{ type: "text" as const, text: result.output }],
        details: { ok: result.ok },
      };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_branch
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_branch",
    label: "Git Branch",
    description: "List all branches (local and remote).",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      return { content: [{ type: "text" as const, text: gitBranch(params.path) }], details: { ok: true } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_checkout
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_checkout",
    label: "Git Checkout",
    description: "Switch branches or create a new branch.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
      target: Type.String({ description: "Branch name or commit hash" }),
      create: Type.Optional(Type.Boolean({ description: "Create new branch (default: false)" })),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const result = gitCheckout(params.path, params.target, params.create ?? false);
      return { content: [{ type: "text" as const, text: result.output }], details: { ok: result.ok } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_clone
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_clone",
    label: "Git Clone",
    description: "Clone a repository. Destination must be within allowed directories.",
    parameters: Type.Object({
      url: Type.String({ description: "Repository URL (https or ssh)" }),
      dest: Type.String({ description: "Destination directory" }),
    }),
    async execute(_id, params) {
      const err = validateDir(params.dest);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const result = gitClone(params.url, params.dest);
      return { content: [{ type: "text" as const, text: result.output }], details: { ok: result.ok } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_push
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_push",
    label: "Git Push",
    description: "Push commits to remote. Never force-pushes.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
      remote: Type.Optional(Type.String({ description: "Remote name (default: origin)" })),
      branch: Type.Optional(Type.String({ description: "Branch to push (default: current)" })),
      set_upstream: Type.Optional(Type.Boolean({ description: "Set upstream tracking (-u flag)" })),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const branch = params.branch ?? gitCurrentBranch(params.path);
      const result = gitPush(params.path, params.remote ?? "origin", branch, params.set_upstream ?? false);
      return { content: [{ type: "text" as const, text: result.output }], details: { ok: result.ok } };
    },
  });

  // ═══════════════════════════════════════════════════════════
  // git_pull
  // ═══════════════════════════════════════════════════════════
  api.registerTool({
    name: "git_pull",
    label: "Git Pull",
    description: "Pull latest changes from remote.",
    parameters: Type.Object({
      path: Type.String({ description: "Path to git repository" }),
    }),
    async execute(_id, params) {
      const err = validateDir(params.path);
      if (err) return { content: [{ type: "text" as const, text: err }], details: { ok: false } };
      const result = gitPull(params.path);
      return { content: [{ type: "text" as const, text: result.output }], details: { ok: result.ok } };
    },
  });
}
