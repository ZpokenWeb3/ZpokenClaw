/**
 * Approval state — tracks pending tool call approvals for the
 * two-phase permission flow.
 *
 * Phase A: before_tool_call blocks risky operation, stores pending approval
 * Phase B: user clicks [Approve] inline button → callback dispatched as
 *          synthetic message → before_prompt_build injects approval context
 *          → agent retries tool → before_tool_call sees approval → allows
 *
 * Per validation C2: block = Error thrown to agent (not pause-retry).
 * The blockReason tells the agent to inform the user and wait.
 * The callback synthetic message triggers a new turn.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export interface PendingApproval {
  id: string;
  toolName: string;
  /** Key params (sanitized — no secrets) */
  paramsSummary: string;
  /** Full params for re-execution */
  params: Record<string, unknown>;
  requestedAt: string;
  /** ISO timestamp — auto-expire after 5 minutes */
  expiresAt: string;
  status: "pending" | "approved" | "denied" | "expired";
  resolvedAt?: string;
}

const APPROVALS_FILE = ".pending-approvals.json";
const TTL_MS = 5 * 60 * 1000; // 5 minutes

function approvalsPath(workspaceDir: string): string {
  return join(workspaceDir, APPROVALS_FILE);
}

function genId(): string {
  return "ap_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function readApprovals(workspaceDir: string): PendingApproval[] {
  const p = approvalsPath(workspaceDir);
  if (!existsSync(p)) return [];
  try {
    const all = JSON.parse(readFileSync(p, "utf-8")) as PendingApproval[];
    // Expire old entries
    const now = Date.now();
    for (const a of all) {
      if (a.status === "pending" && new Date(a.expiresAt).getTime() < now) {
        a.status = "expired";
        a.resolvedAt = new Date().toISOString();
      }
    }
    return all;
  } catch {
    return [];
  }
}

function writeApprovals(workspaceDir: string, approvals: PendingApproval[]): void {
  const p = approvalsPath(workspaceDir);
  // Keep only last 20 entries
  const trimmed = approvals.slice(-20);
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf-8");
  const { renameSync } = require("node:fs");
  renameSync(tmp, p);
}

/**
 * Create a pending approval request.
 */
export function requestApproval(
  workspaceDir: string,
  toolName: string,
  params: Record<string, unknown>,
): PendingApproval {
  const approvals = readApprovals(workspaceDir);

  const paramsSummary = summarizeParams(toolName, params);
  const approval: PendingApproval = {
    id: genId(),
    toolName,
    paramsSummary,
    params,
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + TTL_MS).toISOString(),
    status: "pending",
  };

  approvals.push(approval);
  writeApprovals(workspaceDir, approvals);
  return approval;
}

/**
 * Resolve an approval (approve or deny).
 */
export function resolveApproval(
  workspaceDir: string,
  approvalId: string,
  decision: "approved" | "denied",
): PendingApproval | null {
  const approvals = readApprovals(workspaceDir);
  const approval = approvals.find(a => a.id === approvalId);
  if (!approval || approval.status !== "pending") return null;

  approval.status = decision;
  approval.resolvedAt = new Date().toISOString();
  writeApprovals(workspaceDir, approvals);
  return approval;
}

/**
 * Check if a tool call has an existing approved approval.
 * Matches by toolName + paramsSummary (not exact params, to handle minor variations).
 */
export function hasApproval(
  workspaceDir: string,
  toolName: string,
  params: Record<string, unknown>,
): PendingApproval | null {
  const approvals = readApprovals(workspaceDir);
  const summary = summarizeParams(toolName, params);

  // Find an approved entry matching this tool+params
  return approvals.find(a =>
    a.status === "approved" &&
    a.toolName === toolName &&
    a.paramsSummary === summary &&
    new Date(a.expiresAt).getTime() > Date.now()
  ) ?? null;
}

/**
 * Get the latest pending approval (for before_prompt_build injection).
 */
export function getLatestPendingApproval(workspaceDir: string): PendingApproval | null {
  const approvals = readApprovals(workspaceDir);
  const pending = approvals.filter(a => a.status === "pending");
  return pending.length > 0 ? pending[pending.length - 1] : null;
}

/**
 * Parse an approval callback message (from Telegram inline button).
 * Format: "approve:<id>" or "deny:<id>"
 */
export function parseApprovalCallback(text: string): {
  action: "approved" | "denied";
  id: string;
} | null {
  const match = text.match(/^(approve|deny):(\w+)$/);
  if (!match) return null;
  return {
    action: match[1] === "approve" ? "approved" : "denied",
    id: match[2],
  };
}

/**
 * Create a summary of tool params for display and matching.
 */
function summarizeParams(toolName: string, params: Record<string, unknown>): string {
  switch (toolName) {
    case "exec":
    case "sandbox_exec": {
      const cmd = String(params.command ?? "").slice(0, 200);
      return `${toolName}: ${cmd}`;
    }
    case "write_file":
    case "delete_file": {
      const path = String(params.file_path ?? params.path ?? "");
      return `${toolName}: ${path}`;
    }
    case "git_push":
    case "git_commit": {
      const msg = String(params.message ?? params.branch ?? "").slice(0, 100);
      return `${toolName}: ${msg}`;
    }
    default:
      return `${toolName}: ${JSON.stringify(params).slice(0, 150)}`;
  }
}
