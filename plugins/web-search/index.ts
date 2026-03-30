/**
 * Web Search Plugin
 *
 * Registers the web_search tool backed by the search-api microservice
 * (SearXNG + Cheerio). Service dependencies declared in service-manifest.json
 * and managed by service-registry.
 *
 * Phase-aware mode injection is handled by zpokenclaw's before_tool_call hook
 * (reads task phase and injects mode=deep for phase 2).
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerWebSearchTool } from "./tools/web-search.js";

interface PluginConfig {
  searchApiUrl?: string;
  searchApiTimeoutMs?: number;
  defaultNumResults?: number;
  defaultDeepTopN?: number;
}

export default function register(api: OpenClawPluginApi) {
  const cfg = (api.pluginConfig ?? {}) as PluginConfig;

  const searchConfig = {
    searchApiUrl: cfg.searchApiUrl ?? "http://127.0.0.1:3479",
    searchApiTimeoutMs: cfg.searchApiTimeoutMs ?? 30000,
    defaultNumResults: cfg.defaultNumResults ?? 10,
    defaultDeepTopN: cfg.defaultDeepTopN ?? 3,
  };

  registerWebSearchTool(api, searchConfig);
  api.logger.info?.(`web-search: web_search tool registered (api: ${searchConfig.searchApiUrl})`);
}
