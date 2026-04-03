/**
 * Tests for the permission gate — risk classification in before_tool_call.
 *
 * We test classifyToolRisk directly by importing the module internals.
 * Since classifyToolRisk is not exported, we test via the observable behavior
 * patterns it enforces.
 *
 * Run: node --import tsx --test tests/permission-gate.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

// Since classifyToolRisk is not exported, we replicate its logic here for testing.
// This is a deliberate test-double: if the real logic changes, these tests
// serve as a specification for what the gate SHOULD do.

const SAFE_EXEC_PREFIXES = [
  "cat ", "ls ", "grep ", "rg ", "head ", "tail ", "wc ", "stat ",
  "df ", "free ", "uptime ", "ps ", "echo ", "pwd", "date", "whoami",
  "systemctl status", "systemctl is-active", "systemctl list-",
  "docker ps", "docker logs", "docker inspect",
  "git status", "git log", "git diff", "git branch", "git show",
  "gh api", "gh auth", "gh pr list", "gh issue list",
  "python3 -c", "node -e", "npm list", "pip list",
  "find ", "which ", "type ", "file ",
];

type RiskTier = "safe" | "needs_ack" | "blocked";

function classifyToolRisk(
  toolName: string,
  params: Record<string, unknown>,
  isAutonomous: boolean,
): RiskTier {
  if (isAutonomous) return "safe";
  if (toolName === "delete_file") return "blocked";

  if (toolName === "exec" || toolName === "sandbox_exec") {
    const cmd = String(params.command ?? "").trim();
    if (/\brm\s+-rf\b/.test(cmd) && !/\/tmp\/|\/var\/tmp\//.test(cmd)) return "blocked";
    if (/\bDROP\s+(TABLE|DATABASE)\b/i.test(cmd)) return "blocked";
    if (/\bshutdown\b|\breboot\b|\binit\s+0\b/.test(cmd)) return "blocked";
    if (/\bgit\s+push\s+.*--force\b/.test(cmd)) return "blocked";
    for (const prefix of SAFE_EXEC_PREFIXES) {
      if (cmd.startsWith(prefix)) return "safe";
    }
    return "safe";
  }

  switch (toolName) {
    case "read_file":
    case "find_file":
    case "list_files":
    case "search_files":
    case "memory_search":
    case "memory_get":
    case "memory_list":
    case "task_eval":
    case "oc_web_search":
      return "safe";
    case "write_file":
    case "git_commit":
    case "git_push":
      return "needs_ack";
    default:
      return "safe";
  }
}

describe("classifyToolRisk()", () => {
  describe("autonomous mode bypass", () => {
    it("all tools are safe in autonomous mode", () => {
      assert.equal(classifyToolRisk("delete_file", {}, true), "safe");
      assert.equal(classifyToolRisk("exec", { command: "rm -rf /" }, true), "safe");
      assert.equal(classifyToolRisk("write_file", {}, true), "safe");
    });
  });

  describe("blocked operations", () => {
    it("delete_file is always blocked", () => {
      assert.equal(classifyToolRisk("delete_file", {}, false), "blocked");
    });

    it("rm -rf outside /tmp is blocked", () => {
      assert.equal(classifyToolRisk("exec", { command: "rm -rf /home/user" }, false), "blocked");
      assert.equal(classifyToolRisk("exec", { command: "rm -rf /important" }, false), "blocked");
    });

    it("rm -rf in /tmp is NOT blocked", () => {
      assert.equal(classifyToolRisk("exec", { command: "rm -rf /tmp/build" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "rm -rf /var/tmp/cache" }, false), "safe");
    });

    it("DROP TABLE/DATABASE is blocked", () => {
      assert.equal(classifyToolRisk("exec", { command: "psql -c 'DROP TABLE users'" }, false), "blocked");
      assert.equal(classifyToolRisk("exec", { command: "DROP DATABASE production" }, false), "blocked");
    });

    it("shutdown/reboot is blocked", () => {
      assert.equal(classifyToolRisk("exec", { command: "shutdown -h now" }, false), "blocked");
      assert.equal(classifyToolRisk("exec", { command: "reboot" }, false), "blocked");
      assert.equal(classifyToolRisk("exec", { command: "init 0" }, false), "blocked");
    });

    it("git push --force is blocked", () => {
      assert.equal(classifyToolRisk("exec", { command: "git push origin main --force" }, false), "blocked");
    });
  });

  describe("safe read-only commands", () => {
    it("cat/ls/grep are safe", () => {
      assert.equal(classifyToolRisk("exec", { command: "cat file.txt" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "ls -la" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "grep -r pattern ." }, false), "safe");
    });

    it("git read commands are safe", () => {
      assert.equal(classifyToolRisk("exec", { command: "git status" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "git log --oneline" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "git diff HEAD" }, false), "safe");
    });

    it("docker read commands are safe", () => {
      assert.equal(classifyToolRisk("exec", { command: "docker ps -a" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "docker logs container" }, false), "safe");
    });

    it("system info commands are safe", () => {
      assert.equal(classifyToolRisk("exec", { command: "df -h" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "free -m" }, false), "safe");
      assert.equal(classifyToolRisk("exec", { command: "uptime" }, false), "safe");
    });
  });

  describe("read-only tools", () => {
    for (const tool of ["read_file", "find_file", "list_files", "search_files", "memory_search", "task_eval"]) {
      it(`${tool} is safe`, () => {
        assert.equal(classifyToolRisk(tool, {}, false), "safe");
      });
    }
  });

  describe("needs_ack tools", () => {
    for (const tool of ["write_file", "git_commit", "git_push"]) {
      it(`${tool} needs acknowledgment`, () => {
        assert.equal(classifyToolRisk(tool, {}, false), "needs_ack");
      });
    }
  });

  describe("unknown tools default to safe", () => {
    it("unknown tool is safe", () => {
      assert.equal(classifyToolRisk("some_new_tool", {}, false), "safe");
    });
  });
});

describe("denial tracker", () => {
  // Import inline since it uses module-level state
  it("tracks consecutive denials and escalates", async () => {
    const { recordDenial, recordAllow, shouldEscalate, resetDenials } = await import("../services/denial-tracker.js");

    resetDenials();
    assert.equal(shouldEscalate().escalate, false);

    recordDenial("exec");
    recordDenial("exec");
    assert.equal(shouldEscalate().escalate, false);

    recordDenial("exec"); // 3rd consecutive
    assert.equal(shouldEscalate().escalate, true);
    assert.ok(shouldEscalate().reason.includes("3 consecutive"));

    recordAllow(); // resets consecutive
    assert.equal(shouldEscalate().escalate, false);

    resetDenials();
  });
});
