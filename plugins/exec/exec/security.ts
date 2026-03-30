/**
 * Security module — blocked mount paths and input validation.
 */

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
];

const BLOCKED_EXACT = new Set([
  "/etc/shadow",
  "/etc/gshadow",
  "/opt/openclaw/.env",
  "/var/run/docker.sock",
]);

/**
 * Check if a host path is safe to mount.
 * Returns error message if blocked, null if allowed.
 */
export function validateMountPath(hostPath: string): string | null {
  // Resolve to absolute and normalize (eliminates .., ., double slashes)
  const normalized = normalize(resolve(hostPath));

  if (BLOCKED_EXACT.has(normalized)) {
    return `Blocked: "${normalized}" is a protected path`;
  }

  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(normalized)) {
      return `Blocked: "${normalized}" matches security filter`;
    }
  }

  // Block docker socket regardless of how it's referenced
  if (normalized.includes("docker.sock")) {
    return `Blocked: Docker socket access is not allowed`;
  }

  return null;
}

/**
 * Parse a mount spec like "/host/path:/container/path:ro" into parts.
 */
export function parseMountSpec(spec: string): {
  hostPath: string;
  containerPath: string;
  mode: "ro" | "rw";
} | { error: string } {
  const parts = spec.split(":");

  if (parts.length < 2 || parts.length > 3) {
    return { error: `Invalid mount format: "${spec}". Expected "/host:/container[:ro|rw]"` };
  }

  const hostPath = parts[0];
  const containerPath = parts[1];

  if (!hostPath.startsWith("/")) {
    return { error: `Host path must be absolute: "${hostPath}"` };
  }
  if (!containerPath.startsWith("/")) {
    return { error: `Container path must be absolute: "${containerPath}"` };
  }

  // Validate mount mode explicitly
  if (parts[2] && parts[2] !== "ro" && parts[2] !== "rw") {
    return { error: `Invalid mount mode: "${parts[2]}". Must be "ro" or "rw"` };
  }
  const mode: "ro" | "rw" = parts[2] === "rw" ? "rw" : "ro";

  return { hostPath, containerPath, mode };
}
