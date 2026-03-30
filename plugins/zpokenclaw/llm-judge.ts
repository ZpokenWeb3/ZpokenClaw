/**
 * Layer 3: LLM-as-Judge — semantic evaluation of output quality.
 * Uses Qwen 3.5 9B via OpenAI-compatible API to assess whether output
 * genuinely meets criteria beyond structural/keyword matching.
 *
 * Only runs when:
 * - Layer 1 + Layer 2 have already passed
 * - At least one criterion has semantic: true
 * - Data phases only (3, 4, 6)
 *
 * Design principles:
 * - Fail-open: judge errors never block delivery (returns pass + error)
 * - Cache by content hash to avoid re-judging on retry loops
 * - Strips Qwen <think> blocks before parsing JSON
 */

import { createHash } from "node:crypto";
import type { Criterion } from "./state.js";

export interface JudgeCriterionResult {
  id: string;
  met: boolean;
  confidence: number;
  reason: string;
}

export interface JudgeVerdict {
  pass: boolean;
  results: JudgeCriterionResult[];
  failures: string[];
  cached: boolean;
  error?: string;
}

export type JudgeApiFormat = "openai-completions" | "anthropic-messages";

export interface JudgeConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiFormat: JudgeApiFormat;
  timeoutMs: number;
  confidenceThreshold: number;
}

// ---------------------------------------------------------------------------
// In-memory verdict cache
// ---------------------------------------------------------------------------
const _cache = new Map<string, { verdict: JudgeVerdict; ts: number }>();
const CACHE_MAX = 50;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

function cacheKey(criteriaIds: string[], output: string): string {
  const raw = criteriaIds.sort().join("|") + "||" + output.slice(0, 4000);
  return createHash("sha256").update(raw).digest("hex");
}

function getCached(key: string): JudgeVerdict | null {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    _cache.delete(key);
    return null;
  }
  return { ...entry.verdict, cached: true };
}

function setCache(key: string, verdict: JudgeVerdict): void {
  if (_cache.size >= CACHE_MAX) {
    // Evict oldest entry
    let oldestKey: string | undefined;
    let oldestTs = Infinity;
    for (const [k, v] of _cache) {
      if (v.ts < oldestTs) {
        oldestTs = v.ts;
        oldestKey = k;
      }
    }
    if (oldestKey) _cache.delete(oldestKey);
  }
  _cache.set(key, { verdict, ts: Date.now() });
}

// ---------------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------------
function buildPrompt(
  originalRequest: string,
  criteria: Criterion[],
  output: string,
): string {
  const criteriaList = criteria
    .map((c, i) => `${i + 1}. [${c.id}] ${c.text}`)
    .join("\n");

  return `You are an evaluation judge. Your job is to assess whether an AI agent's output genuinely meets the success criteria for a task.

TASK REQUEST:
${originalRequest.slice(0, 1500)}

SUCCESS CRITERIA:
${criteriaList}

AGENT OUTPUT TO EVALUATE:
${output.slice(0, 3000)}

INSTRUCTIONS:
For each criterion, assess whether the output GENUINELY satisfies it — not just mentions the topic, but actually delivers what was asked. Watch for:
- Fabricated data (fake URLs, invented statistics, made-up names/dates)
- Superficial coverage (mentions the topic without substance)
- Missing parts (addresses some criteria but skips others)
- Contradictions or logical inconsistencies

Respond with ONLY a JSON object in this exact format, no other text:
{"results":[{"id":"criterion_id","met":true_or_false,"confidence":0.0_to_1.0,"reason":"one sentence"}],"overall_pass":true_or_false}`;
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------
function parseJudgeResponse(raw: string): {
  results: JudgeCriterionResult[];
  overall_pass: boolean;
} | null {
  let jsonStr = raw;

  // Strip <think>...</think> blocks (Qwen reasoning mode)
  jsonStr = jsonStr.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

  // Strip markdown code fences
  jsonStr = jsonStr.replace(/```(?:json)?\s*/g, "").replace(/```/g, "").trim();

  // Extract JSON object
  const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  try {
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed.results)) return null;

    return {
      results: parsed.results.map((r: Record<string, unknown>) => ({
        id: String(r.id ?? ""),
        met: Boolean(r.met),
        confidence: typeof r.confidence === "number" ? r.confidence : 0.5,
        reason: String(r.reason ?? ""),
      })),
      overall_pass: Boolean(parsed.overall_pass),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main judge function
// ---------------------------------------------------------------------------
export async function judgeSemantic(
  originalRequest: string,
  criteria: Criterion[],
  output: string,
  config: JudgeConfig,
): Promise<JudgeVerdict> {
  if (!config.enabled || !config.baseUrl || !config.model) {
    return { pass: true, results: [], failures: [], cached: false, error: "judge_disabled" };
  }

  const semanticCriteria = criteria.filter(c => c.semantic);
  if (semanticCriteria.length === 0) {
    return { pass: true, results: [], failures: [], cached: false };
  }

  // Check cache
  const key = cacheKey(semanticCriteria.map(c => c.id), output);
  const cached = getCached(key);
  if (cached) return cached;

  const prompt = buildPrompt(originalRequest, semanticCriteria, output);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);

    // Build request based on API format
    let fetchUrl: string;
    let fetchHeaders: Record<string, string>;
    let fetchBody: string;

    if (config.apiFormat === "anthropic-messages") {
      fetchUrl = `${config.baseUrl}/messages`;
      fetchHeaders = {
        "Content-Type": "application/json",
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
      };
      fetchBody = JSON.stringify({
        model: config.model,
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      });
    } else {
      fetchUrl = `${config.baseUrl}/chat/completions`;
      fetchHeaders = {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${config.apiKey}`,
      };
      fetchBody = JSON.stringify({
        model: config.model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        max_tokens: 1024,
      });
    }

    const res = await fetch(fetchUrl, {
      method: "POST",
      headers: fetchHeaders,
      body: fetchBody,
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        pass: true,
        results: [],
        failures: [],
        cached: false,
        error: `judge_http_${res.status}: ${errText.slice(0, 200)}`,
      };
    }

    const data = (await res.json()) as Record<string, unknown>;

    // Extract text content based on API format
    let content: string;
    if (config.apiFormat === "anthropic-messages") {
      // Anthropic: { content: [{ type: "text", text: "..." }] }
      const blocks = data.content as Array<Record<string, unknown>> | undefined;
      content = blocks
        ?.filter(b => b.type === "text")
        .map(b => String(b.text ?? ""))
        .join("") ?? "";
    } else {
      // OpenAI: { choices: [{ message: { content: "..." } }] }
      const choices = data.choices as Array<Record<string, unknown>> | undefined;
      const message = choices?.[0]?.message as Record<string, unknown> | undefined;
      content = String(message?.content ?? "");
    }

    const parsed = parseJudgeResponse(content);
    if (!parsed) {
      return {
        pass: true,
        results: [],
        failures: [],
        cached: false,
        error: "judge_parse_error: could not extract JSON from response",
      };
    }

    // Match judge results to criteria, apply confidence threshold
    const failures: string[] = [];
    const results: JudgeCriterionResult[] = [];

    for (const criterion of semanticCriteria) {
      const judgeResult = parsed.results.find(r => r.id === criterion.id);
      if (!judgeResult) {
        // Judge didn't evaluate this criterion — pass with warning
        results.push({
          id: criterion.id,
          met: true,
          confidence: 0,
          reason: "Not evaluated by judge",
        });
        continue;
      }

      results.push(judgeResult);

      // Criterion fails only if judge is confident enough that it's unmet
      if (!judgeResult.met && judgeResult.confidence >= config.confidenceThreshold) {
        if (criterion.required !== false) {
          failures.push(`[${criterion.id}] ${judgeResult.reason}`);
        }
      }
    }

    const verdict: JudgeVerdict = {
      pass: failures.length === 0,
      results,
      failures,
      cached: false,
    };

    setCache(key, verdict);
    return verdict;
  } catch (err: unknown) {
    const error = err as Error | undefined;
    const msg =
      error?.name === "AbortError"
        ? "judge_timeout"
        : `judge_error: ${error?.message?.slice(0, 200) ?? "unknown"}`;

    return {
      pass: true,
      results: [],
      failures: [],
      cached: false,
      error: msg,
    };
  }
}
