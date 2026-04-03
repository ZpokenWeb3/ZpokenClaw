/**
 * Denial tracker — circuit breaker for repeated permission denials.
 *
 * Inspired by Claude Code's denialTracking.ts.
 * After N consecutive denials or M total, escalate to user instead
 * of silently blocking.
 */

const MAX_CONSECUTIVE = 3;
const MAX_TOTAL = 15;

let _consecutiveDenials = 0;
let _totalDenials = 0;
let _lastDeniedTool: string | null = null;

export function recordDenial(toolName: string): void {
  _totalDenials++;
  if (toolName === _lastDeniedTool) {
    _consecutiveDenials++;
  } else {
    _consecutiveDenials = 1;
    _lastDeniedTool = toolName;
  }
}

export function recordAllow(): void {
  _consecutiveDenials = 0;
  _lastDeniedTool = null;
}

export function shouldEscalate(): {
  escalate: boolean;
  reason: string;
  consecutive: number;
  total: number;
} {
  if (_consecutiveDenials >= MAX_CONSECUTIVE) {
    return {
      escalate: true,
      reason: `${_consecutiveDenials} consecutive denials for "${_lastDeniedTool}"`,
      consecutive: _consecutiveDenials,
      total: _totalDenials,
    };
  }
  if (_totalDenials >= MAX_TOTAL) {
    return {
      escalate: true,
      reason: `${_totalDenials} total denials this session`,
      consecutive: _consecutiveDenials,
      total: _totalDenials,
    };
  }
  return { escalate: false, reason: "", consecutive: _consecutiveDenials, total: _totalDenials };
}

export function resetDenials(): void {
  _consecutiveDenials = 0;
  _totalDenials = 0;
  _lastDeniedTool = null;
}
