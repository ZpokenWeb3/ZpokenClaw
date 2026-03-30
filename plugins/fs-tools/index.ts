/**
 * zpokenclaw-fs-tools — Native File Operations Plugin
 *
 * Provides fast, path-validated file operations for the agent:
 * - file_read: Read file contents with line ranges
 * - file_write: Create/overwrite files
 * - file_edit: Find-and-replace edits
 * - file_list: Directory listing with glob
 * - file_search: Grep for content patterns
 *
 * All operations are validated against configurable allow/block lists.
 * Runs natively on the host (not Docker) for speed (~1ms vs ~300ms).
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerFileTools } from "./tools/file-tools.js";

interface PluginConfig {
  allowedDirs?: string[];
}

export default function register(api: OpenClawPluginApi) {
  const cfg = (api.pluginConfig ?? {}) as PluginConfig;
  const homeDir = process.env.HOME ?? "/home/ubuntu";

  const allowedDirs = cfg.allowedDirs ?? [
    `${homeDir}/.openclaw/workspace`,
    "/tmp",
  ];

  api.logger.info?.(`fs-tools: loaded (allowed: ${allowedDirs.join(", ")})`);

  registerFileTools(api, allowedDirs);
  api.logger.info?.("fs-tools: tools registered (file_read, file_write, file_edit, file_list, file_search)");
}
