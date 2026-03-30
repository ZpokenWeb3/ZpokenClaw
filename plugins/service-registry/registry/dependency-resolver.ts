/**
 * Dependency resolver — topological sort (Kahn's algorithm).
 *
 * - Start order: dependencies first, dependents second
 * - Stop order: reverse of start order
 * - Cycle detection: throws with cycle path
 */

import type { ServiceDeclaration } from "./service-manifest.js";

export class DependencyCycleError extends Error {
  constructor(public cycle: string[]) {
    super(`Dependency cycle detected: ${cycle.join(" → ")}`);
    this.name = "DependencyCycleError";
  }
}

/**
 * Returns service IDs in start order (dependencies first).
 * Throws DependencyCycleError if circular dependency found.
 */
export function resolveStartOrder(services: ServiceDeclaration[]): string[] {
  const ids = new Set(services.map(s => s.id));
  const adj = new Map<string, string[]>();   // id → dependents
  const inDeg = new Map<string, number>();   // id → number of deps

  for (const svc of services) {
    adj.set(svc.id, []);
    inDeg.set(svc.id, 0);
  }

  for (const svc of services) {
    for (const dep of svc.dependsOn) {
      if (!ids.has(dep)) {
        throw new Error(`Service "${svc.id}" depends on unknown service "${dep}"`);
      }
      adj.get(dep)!.push(svc.id);
      inDeg.set(svc.id, (inDeg.get(svc.id) ?? 0) + 1);
    }
  }

  // Kahn's algorithm
  const queue: string[] = [];
  for (const [id, deg] of inDeg) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);

    for (const dependent of adj.get(current) ?? []) {
      const newDeg = (inDeg.get(dependent) ?? 1) - 1;
      inDeg.set(dependent, newDeg);
      if (newDeg === 0) queue.push(dependent);
    }
  }

  if (order.length !== ids.size) {
    // Find cycle for error message
    const remaining = [...ids].filter(id => !order.includes(id));
    throw new DependencyCycleError(remaining);
  }

  return order;
}

/**
 * Returns service IDs in stop order (dependents first, dependencies last).
 */
export function resolveStopOrder(services: ServiceDeclaration[]): string[] {
  return resolveStartOrder(services).reverse();
}

/**
 * Returns the transitive dependency set for a given service ID.
 * Used by health gate to know which services must be healthy.
 */
export function getTransitiveDeps(
  serviceId: string,
  services: ServiceDeclaration[],
): string[] {
  const byId = new Map(services.map(s => [s.id, s]));
  const visited = new Set<string>();
  const result: string[] = [];

  function walk(id: string) {
    if (visited.has(id)) return;
    visited.add(id);
    const svc = byId.get(id);
    if (!svc) return;
    for (const dep of svc.dependsOn) {
      walk(dep);
    }
    result.push(id);
  }

  walk(serviceId);
  return result;
}
