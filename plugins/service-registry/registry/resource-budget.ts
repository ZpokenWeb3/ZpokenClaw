/**
 * Resource budget enforcement.
 *
 * - Pre-start budget check: reject if over limit
 * - Allocate on start, release on stop
 * - cgroup v2 slice creation for hard ceiling
 */

import { execSync } from "node:child_process";
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ServiceResources } from "./service-manifest.js";
import type { BudgetState } from "../state/registry-state.js";

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
  currentMemoryMb: number;
  currentCpuShares: number;
  requestedMemoryMb: number;
  requestedCpuShares: number;
  headroomMemoryMb: number;
  headroomCpuShares: number;
}

export function canAllocate(budget: BudgetState, resources: ServiceResources): BudgetCheckResult {
  const headroomMem = budget.totalMemoryMb - budget.allocatedMemoryMb;
  const headroomCpu = budget.totalCpuShares - budget.allocatedCpuShares;

  const base: Omit<BudgetCheckResult, "allowed" | "reason"> = {
    currentMemoryMb: budget.allocatedMemoryMb,
    currentCpuShares: budget.allocatedCpuShares,
    requestedMemoryMb: resources.memoryMb,
    requestedCpuShares: resources.cpuShares,
    headroomMemoryMb: headroomMem,
    headroomCpuShares: headroomCpu,
  };

  if (resources.memoryMb > headroomMem) {
    return {
      ...base,
      allowed: false,
      reason: `Memory budget exceeded: need ${resources.memoryMb}MB but only ${headroomMem}MB available (${budget.allocatedMemoryMb}/${budget.totalMemoryMb}MB allocated)`,
    };
  }

  if (resources.cpuShares > headroomCpu) {
    return {
      ...base,
      allowed: false,
      reason: `CPU budget exceeded: need ${resources.cpuShares} shares but only ${headroomCpu} available (${budget.allocatedCpuShares}/${budget.totalCpuShares} allocated)`,
    };
  }

  return { ...base, allowed: true };
}

export function allocate(budget: BudgetState, resources: ServiceResources): void {
  budget.allocatedMemoryMb += resources.memoryMb;
  budget.allocatedCpuShares += resources.cpuShares;
}

export function release(budget: BudgetState, resources: ServiceResources): void {
  budget.allocatedMemoryMb = Math.max(0, budget.allocatedMemoryMb - resources.memoryMb);
  budget.allocatedCpuShares = Math.max(0, budget.allocatedCpuShares - resources.cpuShares);
}

/**
 * Create the cgroup v2 systemd user slice if it doesn't exist.
 * This sets a hard ceiling on all managed Docker containers.
 */
export function ensureCgroupSlice(
  totalMemoryMb: number,
  totalCpuShares: number,
  sliceName: string,
): boolean {
  const sliceDir = join(
    process.env.HOME ?? "/home/ubuntu",
    ".config", "systemd", "user",
  );
  const slicePath = join(sliceDir, sliceName);

  if (existsSync(slicePath)) return true;

  const memoryBytes = totalMemoryMb * 1024 * 1024;
  const cpuPercent = Math.round((totalCpuShares / 1024) * 100);

  const content = `[Slice]
MemoryMax=${memoryBytes}
CPUQuota=${cpuPercent}%
TasksMax=1024
`;

  try {
    if (!existsSync(sliceDir)) {
      mkdirSync(sliceDir, { recursive: true });
    }
    writeFileSync(slicePath, content, "utf-8");
    execSync("systemctl --user daemon-reload", { timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}
