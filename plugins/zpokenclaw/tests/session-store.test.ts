/**
 * Tests for session persistence (SQLite + FTS5 search).
 * Run: node --import tsx --test tests/session-store.test.ts
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  openSessionDb,
  createSession,
  appendMessage,
  closeSession,
  getSession,
  getSessionMessages,
  searchSessions,
  getRecentSessions,
} from "../services/session-store.js";

const TEST_DIR = join(import.meta.dirname ?? ".", ".test-workspace-" + Date.now());
let db: ReturnType<typeof openSessionDb>;

before(() => {
  mkdirSync(TEST_DIR, { recursive: true });
  db = openSessionDb(TEST_DIR);
  assert.ok(db, "better-sqlite3 should be available");
});

after(() => {
  if (db) (db as any).close();
  try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch {}
});

describe("session lifecycle", () => {
  it("creates a session", () => {
    createSession(db!, "sess-1", "task-abc");
    const sess = getSession(db!, "sess-1");
    assert.ok(sess);
    assert.equal(sess!.sessionKey, "sess-1");
    assert.equal(sess!.taskId, "task-abc");
    assert.equal(sess!.messageCount, 0);
  });

  it("appends messages", () => {
    appendMessage(db!, "sess-1", {
      role: "user",
      content: "Hello, can you help me with React hooks?",
      timestamp: new Date().toISOString(),
    });
    appendMessage(db!, "sess-1", {
      role: "assistant",
      content: "Of course! React hooks like useState and useEffect are fundamental.",
      timestamp: new Date().toISOString(),
    });

    const msgs = getSessionMessages(db!, "sess-1");
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].role, "user");
    assert.equal(msgs[1].role, "assistant");
  });

  it("auto-creates session on appendMessage if missing", () => {
    appendMessage(db!, "sess-auto", {
      role: "user",
      content: "auto-created session message",
      timestamp: new Date().toISOString(),
    });
    const sess = getSession(db!, "sess-auto");
    assert.ok(sess);
    assert.equal(sess!.messageCount, 1);
  });

  it("closes a session with summary", () => {
    closeSession(db!, "sess-1", "Discussed React hooks");
    const sess = getSession(db!, "sess-1");
    assert.ok(sess!.endedAt);
    assert.equal(sess!.summary, "Discussed React hooks");
  });

  it("returns null for nonexistent session", () => {
    const sess = getSession(db!, "nonexistent");
    assert.equal(sess, null);
  });

  it("respects message limit", () => {
    createSession(db!, "sess-limit");
    for (let i = 0; i < 10; i++) {
      appendMessage(db!, "sess-limit", {
        role: "user",
        content: `message ${i}`,
        timestamp: new Date().toISOString(),
      });
    }
    const limited = getSessionMessages(db!, "sess-limit", 3);
    assert.equal(limited.length, 3);
    assert.ok(limited[0].content.includes("message 0")); // oldest first
  });
});

describe("FTS5 search", () => {
  before(() => {
    createSession(db!, "sess-search-1");
    appendMessage(db!, "sess-search-1", {
      role: "user",
      content: "How do I deploy a Kubernetes cluster on AWS?",
      timestamp: new Date().toISOString(),
    });
    appendMessage(db!, "sess-search-1", {
      role: "assistant",
      content: "You can use EKS for managed Kubernetes on AWS with eksctl.",
      timestamp: new Date().toISOString(),
    });

    createSession(db!, "sess-search-2");
    appendMessage(db!, "sess-search-2", {
      role: "user",
      content: "What is the best PostgreSQL backup strategy?",
      timestamp: new Date().toISOString(),
    });
  });

  it("finds sessions by keyword", () => {
    const results = searchSessions(db!, "Kubernetes");
    assert.ok(results.length > 0);
    assert.equal(results[0].sessionKey, "sess-search-1");
  });

  it("returns highlighted snippets", () => {
    const results = searchSessions(db!, "Kubernetes");
    assert.ok(results[0].snippet.length > 0);
  });

  it("finds across different sessions", () => {
    const results = searchSessions(db!, "PostgreSQL");
    assert.ok(results.length > 0);
    assert.equal(results[0].sessionKey, "sess-search-2");
  });

  it("returns empty for no matches", () => {
    const results = searchSessions(db!, "xyznonexistent");
    assert.equal(results.length, 0);
  });

  it("handles empty query", () => {
    const results = searchSessions(db!, "");
    assert.equal(results.length, 0);
  });

  it("respects limit", () => {
    const results = searchSessions(db!, "the", 1);
    assert.ok(results.length <= 1);
  });
});

describe("getRecentSessions()", () => {
  it("returns sessions ordered by most recent", () => {
    const recent = getRecentSessions(db!, 10);
    assert.ok(recent.length >= 2);
    // Most recent should be first
    const dates = recent.map(r => new Date(r.startedAt).getTime());
    for (let i = 1; i < dates.length; i++) {
      assert.ok(dates[i - 1] >= dates[i], "Sessions should be in descending order");
    }
  });

  it("respects limit", () => {
    const recent = getRecentSessions(db!, 2);
    assert.ok(recent.length <= 2);
  });

  it("includes message count", () => {
    const recent = getRecentSessions(db!);
    const sess1 = recent.find(r => r.sessionKey === "sess-1");
    assert.ok(sess1);
    assert.equal(sess1!.messageCount, 2);
  });
});
