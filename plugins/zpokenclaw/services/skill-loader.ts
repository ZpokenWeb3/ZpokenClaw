/**
 * Skill system — loads and matches SKILL.md files with YAML frontmatter.
 *
 * Compatible with OpenClaw/Hermes agentskills.io format:
 *   - YAML frontmatter with `name` and `description` (required)
 *   - Markdown body with instructions (loaded on match)
 *   - Optional bundled resources (scripts/, references/, assets/)
 *
 * Skills are loaded from:
 *   1. Built-in: {pluginDir}/skills/
 *   2. Workspace: {workspaceDir}/skills/
 *   3. User global: ~/.openclaw/skills/
 *
 * Matching uses keyword overlap between user input and skill description.
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";

// ── Types ────────────────────────────────────────────────────────────

export interface SkillMeta {
  name: string;
  description: string;
  /** Full path to the skill directory */
  path: string;
  /** Full path to SKILL.md */
  skillFile: string;
  /** Source: "builtin" | "workspace" | "user" */
  source: string;
}

export interface LoadedSkill extends SkillMeta {
  /** Markdown body (instructions), loaded on demand */
  body: string;
}

// ── YAML Frontmatter Parser (minimal, no dependency) ─────────────────

function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } | null {
  // Match frontmatter: allows optional trailing content (body) after closing ---
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n([\s\S]*))?$/);
  if (!match) return null;

  const yamlBlock = match[1];
  const body = (match[2] ?? "").trim();
  const meta: Record<string, string> = {};

  // Simple line-by-line YAML parsing (handles name: value and quoted values)
  for (const line of yamlBlock.split("\n")) {
    // Match key: value — value is optional (empty string if missing)
    const kv = line.match(/^(\w+)\s*:\s*(.*)$/);
    if (kv) {
      let val = kv[2].trim();
      // Strip surrounding quotes
      if (val.length >= 2 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
        val = val.slice(1, -1);
      }
      meta[kv[1]] = val;
    }
  }

  return { meta, body };
}

// ── Skill Loading ────────────────────────────────────────────────────

function loadSkillFromDir(dirPath: string, source: string): SkillMeta | null {
  const skillFile = join(dirPath, "SKILL.md");
  if (!existsSync(skillFile)) return null;

  try {
    const content = readFileSync(skillFile, "utf-8");
    const parsed = parseFrontmatter(content);
    if (!parsed?.meta.name || !parsed?.meta.description) return null;

    return {
      name: parsed.meta.name,
      description: parsed.meta.description,
      path: dirPath,
      skillFile,
      source,
    };
  } catch {
    return null;
  }
}

function scanSkillsDir(baseDir: string, source: string): SkillMeta[] {
  if (!existsSync(baseDir)) return [];

  const results: SkillMeta[] = [];
  try {
    for (const entry of readdirSync(baseDir)) {
      const entryPath = join(baseDir, entry);
      try {
        if (statSync(entryPath).isDirectory()) {
          const skill = loadSkillFromDir(entryPath, source);
          if (skill) results.push(skill);
        }
      } catch { /* skip unreadable entries */ }
    }
  } catch { /* skip unreadable directory */ }

  return results;
}

// ── Skill Registry ───────────────────────────────────────────────────

let _skills: SkillMeta[] = [];
let _loaded = false;

/**
 * Load all skills from all sources. Deduplicates by name
 * (workspace overrides user overrides builtin).
 */
export function loadAllSkills(
  workspaceDir: string,
  pluginDir?: string,
): SkillMeta[] {
  const all: SkillMeta[] = [];

  // 1. Built-in skills (lowest priority)
  const builtinDir = pluginDir
    ? join(pluginDir, "skills")
    : join(dirname(new URL(import.meta.url).pathname), "..", "skills");
  all.push(...scanSkillsDir(builtinDir, "builtin"));

  // 2. User global skills
  const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? "";
  if (homeDir) {
    all.push(...scanSkillsDir(join(homeDir, ".openclaw", "skills"), "user"));
  }

  // 3. Workspace skills (highest priority)
  all.push(...scanSkillsDir(join(workspaceDir, "skills"), "workspace"));

  // Deduplicate by name (later entries win)
  const byName = new Map<string, SkillMeta>();
  for (const s of all) {
    byName.set(s.name, s);
  }

  _skills = [...byName.values()];
  _loaded = true;
  _bodyCache.clear();
  return _skills;
}

/**
 * Get all loaded skill metadata (for listing).
 */
export function getSkills(): SkillMeta[] {
  return _skills;
}

/** Cache for loaded skill bodies — avoids re-reading SKILL.md from disk every turn */
const _bodyCache = new Map<string, LoadedSkill>();

/**
 * Load the full skill body (instructions) on demand.
 * Cached after first read — cleared when skills are reloaded.
 */
export function loadSkillBody(skill: SkillMeta): LoadedSkill {
  const cached = _bodyCache.get(skill.skillFile);
  if (cached) return cached;

  const content = readFileSync(skill.skillFile, "utf-8");
  const parsed = parseFrontmatter(content);
  const loaded: LoadedSkill = { ...skill, body: parsed?.body ?? "" };
  _bodyCache.set(skill.skillFile, loaded);
  return loaded;
}

// ── Skill Matching ───────────────────────────────────────────────────

const STOP_WORDS = new Set([
  "i", "me", "my", "we", "you", "your", "the", "a", "an", "is", "are",
  "was", "were", "be", "been", "have", "has", "had", "do", "does", "did",
  "will", "would", "could", "should", "can", "and", "or", "but", "if",
  "not", "no", "in", "on", "at", "to", "for", "of", "with", "by", "from",
  "that", "this", "what", "how", "when", "where", "why", "all", "some",
  "just", "also", "very", "want", "need", "use", "get", "make", "like",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_]/g, " ")
    .split(/\s+/)
    .filter(w => w.length >= 3 && !STOP_WORDS.has(w));
}

export interface SkillMatch {
  skill: SkillMeta;
  score: number;
  matchedTokens: string[];
}

/**
 * Match user input against loaded skills.
 * Returns skills sorted by relevance (highest first).
 * Only returns skills with score > 0.
 */
export function matchSkills(input: string, threshold = 2): SkillMatch[] {
  const inputTokens = new Set(tokenize(input));
  if (inputTokens.size === 0) return [];

  const matches: SkillMatch[] = [];

  for (const skill of _skills) {
    const descTokens = tokenize(skill.description);
    const nameTokens = tokenize(skill.name);
    const allSkillTokens = [...new Set([...descTokens, ...nameTokens])];

    const matchedTokens: string[] = [];
    let score = 0;

    for (const token of allSkillTokens) {
      if (inputTokens.has(token)) {
        matchedTokens.push(token);
        // Name matches are worth more
        score += nameTokens.includes(token) ? 3 : 1;
      }
    }

    // Partial matches (input token is substring of skill token or vice versa)
    for (const it of inputTokens) {
      for (const st of allSkillTokens) {
        if (it !== st && (st.includes(it) || it.includes(st)) && it.length >= 4) {
          if (!matchedTokens.includes(st)) {
            matchedTokens.push(`~${st}`);
            score += 0.5;
          }
        }
      }
    }

    if (score >= threshold) {
      matches.push({ skill, score, matchedTokens });
    }
  }

  return matches.sort((a, b) => b.score - a.score);
}

/**
 * Find the best matching skill for a given input.
 * Returns null if no skill matches above threshold.
 */
export function findBestSkill(input: string): LoadedSkill | null {
  const matches = matchSkills(input);
  if (matches.length === 0) return null;
  return loadSkillBody(matches[0].skill);
}

/**
 * Format skill list for display (slash commands, tool response).
 */
export function formatSkillList(): string {
  if (_skills.length === 0) return "No skills loaded.";

  const lines = _skills.map(s => {
    const desc = s.description.length > 80
      ? s.description.slice(0, 77) + "..."
      : s.description;
    return `  **${s.name}** (${s.source}) — ${desc}`;
  });

  return `**Loaded Skills** (${_skills.length})\n\n${lines.join("\n")}`;
}
