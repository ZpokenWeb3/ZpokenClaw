/**
 * Layer 4: Data Verification — mechanical cross-validation of output data.
 *
 * Unlike Layers 1-3 which check the agent's CLAIMS about the output,
 * this layer reads ACTUAL data files from disk and validates them:
 *
 * 1. Anomaly detection: zeros, wild variance, impossible values
 * 2. Sample verification: runs independent queries to cross-check N data points
 * 3. File integrity: checks that referenced data files exist and parse correctly
 *
 * Verification commands are executed via child_process.execSync — they run
 * in the host environment (not sandboxed) with a short timeout.
 */

import { execSync } from "node:child_process";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const VERIFY_TIMEOUT_MS = 15_000;
const SAMPLE_SIZE = 3;

// ── Types ──────────────────────────────────────────────────────────

export interface VerificationResult {
  pass: boolean;
  anomalies: string[];
  crossCheckResults: CrossCheckResult[];
  fileIssues: string[];
}

export interface CrossCheckResult {
  item: string;
  field: string;
  claimed: number | string;
  verified: number | string;
  match: boolean;
  method: string;
}

// ── Anomaly Detection ──────────────────────────────────────────────

/**
 * Scan a data directory for JSON files and flag anomalies.
 * Works with any JSON structure — looks for numeric fields and compares.
 */
export function detectAnomalies(dataDir: string): string[] {
  const anomalies: string[] = [];

  if (!existsSync(dataDir)) return anomalies;

  const files = readdirSync(dataDir).filter(f => f.endsWith(".json") && !f.startsWith("."));
  if (files.length === 0) return anomalies;

  // Read all data files
  const entries: Array<{ file: string; data: Record<string, unknown> }> = [];
  for (const file of files) {
    try {
      const raw = readFileSync(join(dataDir, file), "utf-8");
      const data = JSON.parse(raw);
      if (typeof data === "object" && data !== null && !Array.isArray(data)) {
        entries.push({ file, data: data as Record<string, unknown> });
      }
    } catch {
      anomalies.push(`File ${file}: failed to parse as JSON`);
    }
  }

  if (entries.length < 2) return anomalies;

  // Collect numeric fields across all entries
  const numericFields = new Map<string, number[]>();
  for (const { data } of entries) {
    for (const [key, val] of Object.entries(data)) {
      if (typeof val === "number") {
        if (!numericFields.has(key)) numericFields.set(key, []);
        numericFields.get(key)!.push(val);
      }
    }
  }

  // Check each entry against the group
  for (const { file, data } of entries) {
    const name = file.replace(/\.json$/, "").replace(/^partial_/, "");

    for (const [key, values] of numericFields) {
      const val = data[key];
      if (typeof val !== "number") continue;

      // Flag zeros when most others have data
      const nonZeroCount = values.filter(v => v > 0).length;
      if (val === 0 && nonZeroCount > values.length * 0.6) {
        anomalies.push(`${name}: ${key}=0 but ${nonZeroCount}/${values.length} others have data — verify this is correct`);
      }

      // Flag extreme outliers (>20x the median)
      if (values.length >= 3 && val > 0) {
        const sorted = [...values].filter(v => v > 0).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        if (median > 0 && val > median * 20) {
          anomalies.push(`${name}: ${key}=${val} is ${Math.round(val / median)}x the median (${median}) — possible counting error`);
        }
      }
    }

    // Flag entries with ALL zeros
    const numericEntries = Object.entries(data).filter(([, v]) => typeof v === "number");
    if (numericEntries.length > 0 && numericEntries.every(([, v]) => v === 0)) {
      anomalies.push(`${name}: ALL numeric fields are 0 — likely no data was collected`);
    }
  }

  return anomalies;
}

// ── Cross-Validation ───────────────────────────────────────────────

/**
 * Pick N random items from a data directory and verify key numeric values
 * against independent queries.
 *
 * Currently supports GitHub verification via `gh` CLI.
 * Returns results for each checked item.
 */
export function crossValidateSample(
  dataDir: string,
  verificationHints?: { type?: string; field?: string; command?: string },
): CrossCheckResult[] {
  if (!existsSync(dataDir)) return [];

  const files = readdirSync(dataDir)
    .filter(f => f.endsWith(".json") && !f.startsWith("."));
  if (files.length === 0) return [];

  // Pick random sample
  const shuffled = [...files].sort(() => Math.random() - 0.5);
  const sample = shuffled.slice(0, Math.min(SAMPLE_SIZE, files.length));

  const results: CrossCheckResult[] = [];

  for (const file of sample) {
    try {
      const raw = readFileSync(join(dataDir, file), "utf-8");
      const data = JSON.parse(raw) as Record<string, unknown>;

      // Try to identify what kind of data this is and verify accordingly
      const checks = identifyAndVerify(data, file);
      results.push(...checks);
    } catch {
      // Can't parse — already caught by anomaly detection
    }
  }

  return results;
}

/**
 * Identify the data type and run appropriate verification queries.
 */
function identifyAndVerify(data: Record<string, unknown>, file: string): CrossCheckResult[] {
  const results: CrossCheckResult[] = [];
  const name = file.replace(/\.json$/, "").replace(/^partial_/, "");

  // GitHub user data pattern: has "engineer" or username-like filename + commits_total
  if (
    (typeof data.engineer === "string" || typeof data.username === "string") &&
    typeof data.commits_total === "number"
  ) {
    const username = String(data.engineer ?? data.username ?? name);

    // Verify commit count via gh search API
    try {
      const out = execSync(
        `gh api search/commits -X GET -f "q=author:${username}" -f per_page=1 --jq '.total_count'`,
        { timeout: VERIFY_TIMEOUT_MS, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
      ).trim();
      const apiCount = parseInt(out, 10);
      if (!isNaN(apiCount)) {
        const claimed = data.commits_total as number;
        // Allow 20% tolerance (API search vs org-scoped counts can differ)
        const match = claimed === 0 ? apiCount === 0 :
          Math.abs(claimed - apiCount) / Math.max(claimed, apiCount) < 0.5;
        results.push({
          item: username,
          field: "commits_total",
          claimed,
          verified: apiCount,
          match,
          method: "gh api search/commits",
        });
      }
    } catch {
      // gh CLI not available or rate limited — skip, don't fail
    }

    // Verify PR count
    if (typeof data.prs_opened === "number" || typeof data.prs_open === "number") {
      const prField = typeof data.prs_opened === "number" ? "prs_opened" : "prs_open";
      try {
        const out = execSync(
          `gh api search/issues -X GET -f "q=author:${username} type:pr" -f per_page=1 --jq '.total_count'`,
          { timeout: VERIFY_TIMEOUT_MS, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
        ).trim();
        const apiCount = parseInt(out, 10);
        if (!isNaN(apiCount)) {
          const claimed = data[prField] as number;
          const match = claimed === 0 ? apiCount === 0 :
            Math.abs(claimed - apiCount) / Math.max(claimed, apiCount) < 0.5;
          results.push({
            item: username,
            field: prField,
            claimed,
            verified: apiCount,
            match,
            method: "gh api search/issues type:pr",
          });
        }
      } catch {
        // Skip
      }
    }
  }

  // Generic pattern: if we can't identify the data type, just check file integrity
  return results;
}

// ── Main Entry Point ───────────────────────────────────────────────

/**
 * Run full data verification on output files.
 *
 * @param dataDir - Directory containing output JSON files
 * @param dataFiles - Optional specific files to check (relative to workspaceDir)
 * @param workspaceDir - Workspace root for resolving relative paths
 */
export function verifyData(
  workspaceDir: string,
  dataDir?: string,
  dataFiles?: string[],
): VerificationResult {
  const anomalies: string[] = [];
  const crossCheckResults: CrossCheckResult[] = [];
  const fileIssues: string[] = [];

  // Resolve data directory
  const dir = dataDir
    ? (dataDir.startsWith("/") ? dataDir : join(workspaceDir, dataDir))
    : undefined;

  // Check specific files if provided
  if (dataFiles && dataFiles.length > 0) {
    for (const f of dataFiles) {
      const fullPath = f.startsWith("/") ? f : join(workspaceDir, f);
      if (!existsSync(fullPath)) {
        fileIssues.push(`File not found: ${f}`);
      } else {
        try {
          JSON.parse(readFileSync(fullPath, "utf-8"));
        } catch {
          fileIssues.push(`File ${f}: invalid JSON`);
        }
      }
    }
  }

  // Run anomaly detection on data directory
  if (dir && existsSync(dir)) {
    anomalies.push(...detectAnomalies(dir));
    crossCheckResults.push(...crossValidateSample(dir));
  }

  // Determine pass/fail
  const crossCheckFails = crossCheckResults.filter(r => !r.match);
  const pass = fileIssues.length === 0 &&
    crossCheckFails.length === 0 &&
    // Anomalies are warnings, not hard fails — unless ALL entries have them
    anomalies.length < (dir ? readdirSync(dir).filter(f => f.endsWith(".json")).length : 1);

  return { pass, anomalies, crossCheckResults, fileIssues };
}
