/**
 * zpokenclaw-git-tools — Git Operations Plugin
 *
 * Tools: git_status, git_diff, git_log, git_add, git_commit,
 *        git_branch, git_checkout, git_clone, git_push, git_pull
 *
 * Safety: no force push, no reset --hard, no destructive operations.
 * Path-gated to configured allowed directories.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerGitTools } from "./tools/git-tools.js";

interface PluginConfig {
  allowedDirs?: string[];
}

export default function register(api: OpenClawPluginApi) {
  const cfg = (api.pluginConfig ?? {}) as PluginConfig;
  const homeDir = process.env.HOME ?? "/home/ubuntu";

  const allowedDirs = cfg.allowedDirs ?? [
    `${homeDir}/.openclaw/workspace`,
    `${homeDir}/.openclaw/extensions`,
    "/tmp",
  ];

  api.logger.info?.(`git-tools: loaded (allowed: ${allowedDirs.join(", ")})`);
  registerGitTools(api, allowedDirs);
  api.logger.info?.("git-tools: tools registered (git_status, git_diff, git_log, git_add, git_commit, git_branch, git_checkout, git_clone, git_push, git_pull)");
}
