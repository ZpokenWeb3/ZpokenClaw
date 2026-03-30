/**
 * Path security — validate file paths against allow/block lists.
 * Prevents access to credentials, keys, and system files.
 * Resolves symlinks to prevent escape attacks.
 */

import { realpathSync, lstatSync } from "node:fs";
import { resolve, normalize } from "node:path";

const BLOCKED_PATTERNS: RegExp[] = [
  /\.env$/i,
  /\.env\./i,
  /credentials/i,
  /secrets?$/i,
  /tokens?\.json$/i,
  /\.ssh\b/,
  /\.gnupg\b/,
  /\.config\/systemd/,
  /openclaw\.json$/,
  /\.claude\//,
  /\.kube\//,
  /\.docker\/config\.json$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /\.pem$/i,
];

const BLOCKED_EXACT = new Set([
  "/etc/shadow",
  "/etc/gshadow",
  "/opt/openclaw/.env",
  "/var/run/docker.sock",
]);

export interface PathValidationResult {
  allowed: boolean;
  resolvedPath: string;
  error?: string;
}

/**
 * Validate that a path is safe to access.
 *
 * @param inputPath   Path requested by the agent
 * @param allowedDirs Directories the agent is allowed to access
 * @param operation   "read" or "write" (for error messages)
 */
export function validatePath(
  inputPath: string,
  allowedDirs: string[],
  operation: "read" | "write" | "list" | "search",
): PathValidationResult {
  // Normalize and resolve to absolute
  const normalized = normalize(resolve(inputPath));

  // Check blocked exact paths
  if (BLOCKED_EXACT.has(normalized)) {
    return { allowed: false, resolvedPath: normalized, error: `Blocked: "${normalized}" is a protected system file` };
  }

  // Check blocked patterns
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(normalized)) {
      return { allowed: false, resolvedPath: normalized, error: `Blocked: "${normalized}" matches security filter` };
    }
  }

  // Check if path is within an allowed directory
  const inAllowed = allowedDirs.some(dir => {
    const normalizedDir = normalize(resolve(dir));
    return normalized === normalizedDir || normalized.startsWith(normalizedDir + "/");
  });

  if (!inAllowed) {
    return {
      allowed: false,
      resolvedPath: normalized,
      error: `Access denied: "${normalized}" is outside allowed directories. Allowed: ${allowedDirs.join(", ")}`,
    };
  }

  // For existing paths, resolve symlinks and re-check
  try {
    const stats = lstatSync(normalized);
    if (stats.isSymbolicLink()) {
      const realPath = realpathSync(normalized);
      // Verify the symlink target is also within allowed dirs
      const targetInAllowed = allowedDirs.some(dir => {
        const normalizedDir = normalize(resolve(dir));
        return realPath === normalizedDir || realPath.startsWith(normalizedDir + "/");
      });
      if (!targetInAllowed) {
        return {
          allowed: false,
          resolvedPath: realPath,
          error: `Blocked: symlink "${normalized}" points to "${realPath}" which is outside allowed directories`,
        };
      }
      return { allowed: true, resolvedPath: realPath };
    }
  } catch {
    // Path doesn't exist yet — for writes this is fine, for reads the tool will fail naturally
  }

  return { allowed: true, resolvedPath: normalized };
}
