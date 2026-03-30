/**
 * Lightweight memory file search — runs in the plugin pipeline.
 * Extracts keywords from user prompt, searches memory files,
 * returns relevant snippets. No LLM involved.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

const STOP_WORDS = new Set([
  "i", "me", "my", "we", "our", "you", "your", "he", "she", "it", "they",
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "shall", "may", "might", "can", "must",
  "and", "or", "but", "if", "then", "so", "not", "no", "nor",
  "in", "on", "at", "to", "for", "of", "with", "by", "from", "about",
  "into", "through", "during", "before", "after", "above", "below",
  "that", "this", "these", "those", "what", "which", "who", "whom",
  "how", "when", "where", "why", "all", "each", "every", "both",
  "few", "more", "most", "some", "any", "many", "much", "very",
  "just", "also", "than", "too", "only", "own", "same", "other",
  "want", "know", "think", "need", "tell", "ask", "get", "make",
  "like", "use", "find", "give", "take", "come", "go", "see",
  "new", "last", "done", "been", "much", "well",
]);

/** Max chars to inject as context per turn */
const MAX_CONTEXT_CHARS = 2000;
/** Max lines to return per file match */
const CONTEXT_LINES_AROUND = 3;
/** Minimum keyword length */
const MIN_KEYWORD_LEN = 3;

export interface SearchResult {
  file: string;
  snippets: string[];
  score: number;
}

/**
 * Extract meaningful keywords from user prompt.
 */
export function extractKeywords(prompt: string): string[] {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s\-_\.]/g, " ")
    .split(/\s+/)
    .filter(w => w.length >= MIN_KEYWORD_LEN && !STOP_WORDS.has(w));

  // Deduplicate
  return [...new Set(words)];
}

/**
 * Search a single file for keyword matches.
 * Returns matching line ranges with surrounding context.
 */
function searchFile(filePath: string, keywords: string[]): SearchResult | null {
  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }

  const lines = content.split("\n");
  const linesLower = lines.map(l => l.toLowerCase());
  const matchedLineIndices = new Set<number>();
  let score = 0;

  for (const kw of keywords) {
    for (let i = 0; i < linesLower.length; i++) {
      if (linesLower[i].includes(kw)) {
        matchedLineIndices.add(i);
        score++;
      }
    }
  }

  if (matchedLineIndices.size === 0) return null;

  // Collect snippets with context lines
  const snippetIndices = new Set<number>();
  for (const idx of matchedLineIndices) {
    for (let j = Math.max(0, idx - CONTEXT_LINES_AROUND); j <= Math.min(lines.length - 1, idx + CONTEXT_LINES_AROUND); j++) {
      snippetIndices.add(j);
    }
  }

  // Group contiguous ranges
  const sorted = [...snippetIndices].sort((a, b) => a - b);
  const snippets: string[] = [];
  let currentSnippet: string[] = [];
  let lastIdx = -999;

  for (const idx of sorted) {
    if (idx - lastIdx > 1 && currentSnippet.length > 0) {
      snippets.push(currentSnippet.join("\n"));
      currentSnippet = [];
    }
    currentSnippet.push(lines[idx]);
    lastIdx = idx;
  }
  if (currentSnippet.length > 0) {
    snippets.push(currentSnippet.join("\n"));
  }

  return { file: basename(filePath), snippets, score };
}

/**
 * Search all memory files in workspace for relevant context.
 * Returns formatted context string ready for injection, or null if nothing found.
 */
export function searchMemoryFiles(workspaceDir: string, prompt: string): string | null {
  const keywords = extractKeywords(prompt);
  if (keywords.length === 0) return null;

  const results: SearchResult[] = [];

  // Search memory/*.md files
  const memoryDir = join(workspaceDir, "memory");
  if (existsSync(memoryDir)) {
    try {
      const files = readdirSync(memoryDir)
        .filter(f => f.endsWith(".md"))
        .sort()
        .reverse() // Most recent first
        .slice(0, 14); // Last 2 weeks of daily files

      for (const file of files) {
        const result = searchFile(join(memoryDir, file), keywords);
        if (result) results.push(result);
      }
    } catch { /* ignore */ }
  }

  if (results.length === 0) return null;

  // Sort by score (most relevant first)
  results.sort((a, b) => b.score - a.score);

  // Build context string, respecting char limit
  let output = "[AUTO-CONTEXT from memory files — keywords: " + keywords.slice(0, 5).join(", ") + "]\n";
  let chars = output.length;

  for (const result of results) {
    const header = `\n--- ${result.file} (${result.score} matches) ---\n`;
    if (chars + header.length > MAX_CONTEXT_CHARS) break;
    output += header;
    chars += header.length;

    for (const snippet of result.snippets) {
      if (chars + snippet.length + 2 > MAX_CONTEXT_CHARS) break;
      output += snippet + "\n";
      chars += snippet.length + 1;
    }
  }

  return output;
}
