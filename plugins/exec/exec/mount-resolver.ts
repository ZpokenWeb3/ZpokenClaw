/**
 * Mount resolver — translates access_mode + user mounts into Docker -v flags.
 */

import { validateMountPath, parseMountSpec } from "./security.js";

export type AccessMode = "sandbox" | "host-ro" | "host-rw";

export interface MountResult {
  flags: string[];
  errors: string[];
}

/**
 * Resolve the complete set of Docker volume mount flags.
 *
 * @param accessMode   sandbox | host-ro | host-rw
 * @param workspaceDir Host workspace directory (e.g. ~/.openclaw/workspace)
 * @param userMounts   Additional mount specs from the agent (e.g. "/data:/data:ro")
 */
export function resolveMounts(
  accessMode: AccessMode,
  workspaceDir: string,
  userMounts: string[],
): MountResult {
  const flags: string[] = [];
  const errors: string[] = [];

  if (accessMode === "sandbox") {
    // No host mounts — fully isolated
    // User mounts are ignored in sandbox mode
    if (userMounts.length > 0) {
      errors.push("Warning: user mounts are ignored in sandbox mode");
    }
    return { flags, errors };
  }

  // Default workspace mount
  const wsMode = accessMode === "host-rw" ? "rw" : "ro";
  if (workspaceDir) {
    const wsCheck = validateMountPath(workspaceDir);
    if (wsCheck) {
      errors.push(wsCheck);
    } else {
      flags.push(`-v`, `${workspaceDir}:/workspace:${wsMode}`);
    }
  }

  // Process user mounts
  for (const spec of userMounts) {
    const parsed = parseMountSpec(spec);
    if ("error" in parsed) {
      errors.push(parsed.error);
      continue;
    }

    // In host-ro mode, force all mounts to read-only
    const mountMode = accessMode === "host-ro" ? "ro" : parsed.mode;

    const secCheck = validateMountPath(parsed.hostPath);
    if (secCheck) {
      errors.push(secCheck);
      continue;
    }

    flags.push(`-v`, `${parsed.hostPath}:${parsed.containerPath}:${mountMode}`);
  }

  return { flags, errors };
}
