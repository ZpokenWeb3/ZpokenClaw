/**
 * Service manifest types + validation + discovery.
 *
 * Each capability plugin places a service-manifest.json in its extension dir.
 * Registry discovers them via glob scan on load and on svc_require for unknown services.
 */

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface ServiceHealthCheck {
  type: "port" | "http" | "image-exists";
  target: string;             // "127.0.0.1:8888", "http://...", or "image:tag"
  intervalMs: number;
  timeoutMs: number;
  retries: number;            // consecutive failures before "unhealthy"
  startupGraceMs: number;     // don't probe for this long after start
}

export interface ServiceResources {
  memoryMb: number;
  cpuShares: number;          // 1024 = 1 CPU
  pidsLimit: number;
}

export interface ServiceDeclaration {
  id: string;
  name: string;
  type: "docker-compose" | "systemd" | "image";
  composePath?: string;
  composeService?: string;
  image?: string;              // for type "image" — Docker image name:tag
  healthCheck: ServiceHealthCheck;
  resources: ServiceResources;
  dependsOn: string[];
  startPolicy: "on-demand" | "always" | "manual";
}

export interface ServiceManifest {
  pluginId: string;
  services: ServiceDeclaration[];
}

/** Validate a parsed manifest. Returns error string or null. */
export function validateManifest(m: unknown): string | null {
  if (!m || typeof m !== "object") return "manifest is not an object";
  const obj = m as Record<string, unknown>;
  if (typeof obj.pluginId !== "string" || !obj.pluginId) return "missing pluginId";
  if (!Array.isArray(obj.services)) return "services must be an array";

  for (const svc of obj.services) {
    if (typeof svc !== "object" || !svc) return "service entry is not an object";
    const s = svc as Record<string, unknown>;
    if (typeof s.id !== "string" || !s.id) return `service missing id`;
    if (typeof s.name !== "string") return `service ${s.id}: missing name`;
    if (s.type !== "docker-compose" && s.type !== "systemd" && s.type !== "image") return `service ${s.id}: invalid type`;
    if (s.type === "docker-compose" && typeof s.composePath !== "string") return `service ${s.id}: missing composePath`;
    if (s.type === "image" && typeof s.image !== "string") return `service ${s.id}: missing image for type "image"`;
    if (!s.healthCheck || typeof s.healthCheck !== "object") return `service ${s.id}: missing healthCheck`;
    const hc = s.healthCheck as Record<string, unknown>;
    if (hc.type !== "port" && hc.type !== "http" && hc.type !== "image-exists") return `service ${s.id}: healthCheck.type must be "port", "http", or "image-exists"`;
    if (typeof hc.target !== "string" || !hc.target) return `service ${s.id}: healthCheck.target required`;
    if (typeof hc.timeoutMs !== "number" || hc.timeoutMs <= 0) return `service ${s.id}: healthCheck.timeoutMs must be positive`;
    if (typeof hc.retries !== "number" || hc.retries < 1) return `service ${s.id}: healthCheck.retries must be >= 1`;

    if (!s.resources || typeof s.resources !== "object") return `service ${s.id}: missing resources`;
    const res = s.resources as Record<string, unknown>;
    if (typeof res.memoryMb !== "number" || res.memoryMb <= 0) return `service ${s.id}: resources.memoryMb must be positive`;
    if (typeof res.cpuShares !== "number" || res.cpuShares <= 0) return `service ${s.id}: resources.cpuShares must be positive`;

    if (!Array.isArray(s.dependsOn)) return `service ${s.id}: dependsOn must be array`;
  }
  return null;
}

/**
 * Discover all service-manifest.json files in extension directories.
 * Scans each subdirectory of extensionsDir for service-manifest.json.
 */
export function discoverManifests(extensionsDir: string): ServiceManifest[] {
  const manifests: ServiceManifest[] = [];
  if (!existsSync(extensionsDir)) return manifests;

  let entries: string[];
  try {
    entries = readdirSync(extensionsDir);
  } catch {
    return manifests;
  }

  for (const entry of entries) {
    const manifestPath = join(extensionsDir, entry, "service-manifest.json");
    if (!existsSync(manifestPath)) continue;

    try {
      const raw = readFileSync(manifestPath, "utf-8");
      const parsed = JSON.parse(raw);
      const err = validateManifest(parsed);
      if (err) {
        console.warn(`service-registry: invalid manifest at ${manifestPath}: ${err}`);
        continue;
      }
      manifests.push(parsed as ServiceManifest);
    } catch (e) {
      console.warn(`service-registry: failed to read ${manifestPath}: ${e}`);
    }
  }

  return manifests;
}
