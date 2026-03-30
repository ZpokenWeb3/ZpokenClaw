/**
 * web_search tool — queries search-api microservice.
 *
 * Modes:
 * - quick: SearXNG snippets only (fast, ~1s)
 * - deep: SearXNG + Cheerio full-text crawl of top N results (~5-15s)
 *
 * Phase-aware: eval-loop's before_tool_call hook injects mode based on task phase.
 * Phase 2 (RESEARCH) → deep, all others → quick.
 * Explicit mode param overrides auto-selection.
 */

import { Type } from "@sinclair/typebox";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

interface SearchConfig {
  searchApiUrl: string;
  searchApiTimeoutMs: number;
  defaultNumResults: number;
  defaultDeepTopN: number;
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  fullText?: string;
}

export function registerWebSearchTool(api: OpenClawPluginApi, cfg: SearchConfig) {
  api.registerTool({
    name: "oc_web_search",
    label: "Web Search",
    description: `Search the web using SearXNG metasearch engine.

mode="quick" (default): Returns titles, URLs, and snippets from search results. Fast (~1s).
mode="deep": Also crawls top results for full page content. Slower (~5-15s) but more thorough.

Use deep mode for research tasks requiring detailed information. Use quick for fact-checking or finding URLs.`,
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      mode: Type.Optional(Type.Union([
        Type.Literal("quick"),
        Type.Literal("deep"),
      ], { description: "Search mode: quick (snippets) or deep (full text). Default: quick" })),
      num_results: Type.Optional(Type.Number({
        description: "Number of results to return (default: 10)",
        minimum: 1,
        maximum: 20,
      })),
    }),

    async execute(_toolCallId, params) {
      const mode = params.mode ?? "quick";
      const numResults = params.num_results ?? cfg.defaultNumResults;

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), cfg.searchApiTimeoutMs);

        const res = await fetch(`${cfg.searchApiUrl}/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: params.query,
            mode,
            numResults,
            deepTopN: cfg.defaultDeepTopN,
          }),
          signal: controller.signal,
        });

        clearTimeout(timer);

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          return {
            content: [{ type: "text" as const, text: `Search API error (HTTP ${res.status}): ${errText.slice(0, 200)}` }],
            details: { error: true, status: res.status },
          };
        }

        const data = await res.json() as { results: SearchResult[]; query: string; mode: string; count: number };

        if (data.results.length === 0) {
          return {
            content: [{ type: "text" as const, text: `No results found for: "${params.query}"` }],
            details: { count: 0 },
          };
        }

        // Format results as structured text
        const lines: string[] = [
          `Web search: "${params.query}" (mode=${mode}, ${data.count} results)`,
          "",
        ];

        for (let i = 0; i < data.results.length; i++) {
          const r = data.results[i];
          lines.push(`[${i + 1}] ${r.title}`);
          lines.push(`    URL: ${r.url}`);
          lines.push(`    ${r.snippet}`);
          if (r.fullText) {
            lines.push(`    --- Full text (${r.fullText.length} chars) ---`);
            lines.push(`    ${r.fullText.slice(0, 1500)}`);
          }
          lines.push("");
        }

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          details: { count: data.count, mode, query: params.query },
        };
      } catch (err) {
        const message = (err as Error)?.name === "AbortError"
          ? "Search API timeout"
          : `Search API error: ${String(err).slice(0, 200)}`;

        return {
          content: [{ type: "text" as const, text: message }],
          details: { error: true },
        };
      }
    },
  });
}
