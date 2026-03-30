/**
 * zpokenclaw-plugin-scaffold — Plugin Generator
 *
 * Generates new OpenClaw plugin boilerplate with tool stubs,
 * service manifests, and proper project structure.
 * Local only — does not auto-commit or auto-register.
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { join } from "node:path";
import { registerScaffoldTools } from "./tools/scaffold-tools.js";

export default function register(api: OpenClawPluginApi) {
  const homeDir = process.env.HOME ?? "/home/ubuntu";
  const extensionsDir = join(homeDir, ".openclaw", "extensions");

  api.logger.info?.("plugin-scaffold: loaded");
  registerScaffoldTools(api, extensionsDir);
  api.logger.info?.("plugin-scaffold: plugin_scaffold tool registered");
}
