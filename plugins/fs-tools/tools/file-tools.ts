/**
 * File operation tools — read, write, edit, list, search.
 * All operations are validated against path security before execution.
 */

import { Type } from "@sinclair/typebox";
import {
  readFileSync, writeFileSync, mkdirSync, existsSync,
  readdirSync, lstatSync,
} from "node:fs";
import { join, dirname, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { validatePath } from "../fs/path-security.js";

const OUTPUT_MAX = 100 * 1024; // 100KB output cap

function truncateOutput(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf-8");
  if (bytes <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf-8");
  const truncated = buf.subarray(buf.length - maxBytes + 100).toString("utf-8");
  return {
    text: `[... truncated — showing last ${Math.round(maxBytes / 1024)}KB ...]\n${truncated}`,
    truncated: true,
  };
}

export function registerFileTools(api: OpenClawPluginApi, allowedDirs: string[]) {

  // ═══════════════════════════════════════════════════════════════
  // file_read — read file contents with optional line range
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "file_read",
    label: "Read File",
    description: `Read a file's contents. Returns numbered lines. Supports reading specific line ranges for large files.
Allowed directories: ${allowedDirs.join(", ")}`,
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to the file" }),
      offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-based, default: 1)", minimum: 1 })),
      limit: Type.Optional(Type.Number({ description: "Number of lines to read (default: all)", minimum: 1 })),
    }),

    async execute(_id, params) {
      const check = validatePath(params.path, allowedDirs, "read");
      if (!check.allowed) {
        return { content: [{ type: "text" as const, text: check.error! }], details: { ok: false } };
      }
      try {
        const raw = readFileSync(check.resolvedPath, "utf-8");
        const lines = raw.split("\n");
        const start = (params.offset ?? 1) - 1;
        const end = params.limit ? start + params.limit : lines.length;
        const slice = lines.slice(start, end);
        const numbered = slice.map((line, i) => `${start + i + 1}\t${line}`).join("\n");
        const result = truncateOutput(numbered, OUTPUT_MAX);
        return {
          content: [{ type: "text" as const, text: result.text || "(empty file)" }],
          details: { ok: true, total_lines: lines.length, returned_lines: slice.length, truncated: result.truncated },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error reading file: ${err}` }], details: { ok: false } };
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // file_write — write or create a file
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "file_write",
    label: "Write File",
    description: `Write content to a file. Creates the file and parent directories if they don't exist. Overwrites existing content.
Allowed directories: ${allowedDirs.join(", ")}`,
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to write to" }),
      content: Type.String({ description: "Content to write" }),
    }),

    async execute(_id, params) {
      const check = validatePath(params.path, allowedDirs, "write");
      if (!check.allowed) {
        return { content: [{ type: "text" as const, text: check.error! }], details: { ok: false } };
      }
      try {
        const dir = dirname(check.resolvedPath);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(check.resolvedPath, params.content, "utf-8");
        const bytes = Buffer.byteLength(params.content, "utf-8");
        return {
          content: [{ type: "text" as const, text: `Written ${bytes} bytes to ${check.resolvedPath}` }],
          details: { ok: true, bytes },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error writing file: ${err}` }], details: { ok: false } };
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // file_edit — find-and-replace in a file
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "file_edit",
    label: "Edit File",
    description: `Edit a file by replacing an exact text match. The old_text must match exactly (including whitespace/indentation). Set replace_all=true to replace all occurrences.
Allowed directories: ${allowedDirs.join(", ")}`,
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to the file" }),
      old_text: Type.String({ description: "Exact text to find and replace" }),
      new_text: Type.String({ description: "Replacement text" }),
      replace_all: Type.Optional(Type.Boolean({ description: "Replace all occurrences (default: false)" })),
    }),

    async execute(_id, params) {
      const check = validatePath(params.path, allowedDirs, "write");
      if (!check.allowed) {
        return { content: [{ type: "text" as const, text: check.error! }], details: { ok: false } };
      }
      try {
        if (!params.old_text) {
          return {
            content: [{ type: "text" as const, text: "Error: old_text must not be empty." }],
            details: { ok: false, reason: "empty_old_text" },
          };
        }
        const content = readFileSync(check.resolvedPath, "utf-8");
        if (!content.includes(params.old_text)) {
          return {
            content: [{ type: "text" as const, text: "Error: old_text not found in file. Check exact whitespace and indentation." }],
            details: { ok: false, reason: "not_found" },
          };
        }

        let newContent: string;
        let count: number;
        if (params.replace_all) {
          count = content.split(params.old_text).length - 1;
          newContent = content.replaceAll(params.old_text, params.new_text);
        } else {
          const occurrences = content.split(params.old_text).length - 1;
          if (occurrences > 1) {
            return {
              content: [{ type: "text" as const, text: `Error: old_text found ${occurrences} times. Provide more context to make it unique, or use replace_all=true.` }],
              details: { ok: false, reason: "ambiguous", occurrences },
            };
          }
          newContent = content.replace(params.old_text, params.new_text);
          count = 1;
        }

        writeFileSync(check.resolvedPath, newContent, "utf-8");
        return {
          content: [{ type: "text" as const, text: `Replaced ${count} occurrence(s) in ${check.resolvedPath}` }],
          details: { ok: true, replacements: count },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error editing file: ${err}` }], details: { ok: false } };
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // file_list — list/glob files in a directory
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "file_list",
    label: "List Files",
    description: `List files in a directory, optionally matching a glob pattern. Returns paths relative to the search directory.
Allowed directories: ${allowedDirs.join(", ")}`,
    parameters: Type.Object({
      path: Type.String({ description: "Directory to list/search" }),
      pattern: Type.Optional(Type.String({ description: 'Glob pattern (e.g. "**/*.ts", "*.json"). Default: list all files.' })),
      max_results: Type.Optional(Type.Number({ description: "Max results to return (default: 200)", maximum: 1000 })),
    }),

    async execute(_id, params) {
      const check = validatePath(params.path, allowedDirs, "list");
      if (!check.allowed) {
        return { content: [{ type: "text" as const, text: check.error! }], details: { ok: false } };
      }
      try {
        const maxResults = params.max_results ?? 200;
        let files: string[];

        if (params.pattern) {
          // Use spawnSync to avoid shell injection
          const result = spawnSync("find", [
            check.resolvedPath, "-type", "f", "-name", params.pattern,
            "-not", "-path", "*/node_modules/*", "-not", "-path", "*/.git/*",
          ], { encoding: "utf-8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
          const stdout = ((result.stdout as string) ?? "").trim();
          files = stdout ? stdout.split("\n").slice(0, maxResults + 1) : [];
        } else {
          // Recursive listing using lstatSync (does NOT follow symlinks)
          files = [];
          function walk(dir: string, depth: number) {
            if (depth > 10 || files.length > maxResults) return;
            try {
              for (const entry of readdirSync(dir)) {
                if (entry.startsWith(".") && entry !== ".") continue;
                const full = join(dir, entry);
                try {
                  const st = lstatSync(full); // lstat: don't follow symlinks
                  if (st.isSymbolicLink()) continue; // skip symlinks entirely
                  if (st.isDirectory()) {
                    if (entry === "node_modules" || entry === ".git") continue;
                    walk(full, depth + 1);
                  } else {
                    files.push(full);
                  }
                } catch { /* skip unreadable */ }
              }
            } catch { /* skip unreadable dirs */ }
          }
          walk(check.resolvedPath, 0);
        }

        const truncated = files.length > maxResults;
        if (truncated) files = files.slice(0, maxResults);

        const relativePaths = files.map(f => relative(check.resolvedPath, f));
        const output = relativePaths.join("\n") || "(no files found)";

        return {
          content: [{ type: "text" as const, text: output }],
          details: { ok: true, count: files.length, truncated },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error listing files: ${err}` }], details: { ok: false } };
      }
    },
  });

  // ═══════════════════════════════════════════════════════════════
  // file_search — grep for content in files
  // ═══════════════════════════════════════════════════════════════
  api.registerTool({
    name: "file_search",
    label: "Search Files",
    description: `Search file contents using a regex pattern (ripgrep/grep). Returns matching lines with file paths and line numbers.
Allowed directories: ${allowedDirs.join(", ")}`,
    parameters: Type.Object({
      path: Type.String({ description: "Directory to search in" }),
      pattern: Type.String({ description: "Regex pattern to search for" }),
      glob: Type.Optional(Type.String({ description: 'File glob filter (e.g. "*.ts", "*.py")' })),
      max_results: Type.Optional(Type.Number({ description: "Max matching lines (default: 100)", maximum: 500 })),
      case_insensitive: Type.Optional(Type.Boolean({ description: "Case insensitive search (default: false)" })),
    }),

    async execute(_id, params) {
      const check = validatePath(params.path, allowedDirs, "search");
      if (!check.allowed) {
        return { content: [{ type: "text" as const, text: check.error! }], details: { ok: false } };
      }
      try {
        const maxResults = params.max_results ?? 100;
        // Use spawnSync with argument arrays — no shell injection possible
        const args: string[] = [
          "-r", "-n",
          ...(params.case_insensitive ? ["-i"] : []),
          ...(params.glob ? ["--include", params.glob] : []),
          "-E", params.pattern,
          check.resolvedPath,
        ];

        const grepResult = spawnSync("grep", args, {
          encoding: "utf-8",
          timeout: 15000,
          stdio: ["ignore", "pipe", "pipe"],
          maxBuffer: 1024 * 1024,
        });

        if (grepResult.status === 1) {
          return {
            content: [{ type: "text" as const, text: "No matches found." }],
            details: { ok: true, count: 0 },
          };
        }

        if (grepResult.status !== null && grepResult.status > 1) {
          // grep exit 2+ = error (bad pattern, inaccessible path, etc.)
          const errMsg = ((grepResult.stderr as string) ?? "").trim();
          return {
            content: [{ type: "text" as const, text: `Search error: ${errMsg || "grep returned status " + grepResult.status}` }],
            details: { ok: false },
          };
        }

        let output = ((grepResult.stdout as string) ?? "").trim();
        if (!output) {
          return {
            content: [{ type: "text" as const, text: "No matches found." }],
            details: { ok: true, count: 0 },
          };
        }

        const lines = output.split("\n");
        const truncated = lines.length > maxResults;
        const result = truncated ? lines.slice(0, maxResults).join("\n") + "\n[... truncated]" : output;
        const finalResult = truncateOutput(result, OUTPUT_MAX);

        return {
          content: [{ type: "text" as const, text: finalResult.text || "No matches found." }],
          details: { ok: true, count: Math.min(lines.length, maxResults), truncated: truncated || finalResult.truncated },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Error searching: ${err}` }], details: { ok: false } };
      }
    },
  });
}
