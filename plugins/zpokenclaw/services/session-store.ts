/**
 * SQLite-based session persistence with FTS5 full-text search.
 *
 * Stores conversation sessions (messages with role/content/timestamp)
 * and provides search across all past session content via FTS5.
 *
 * DB location: {workspaceDir}/.zpokenclaw-sessions.db
 *
 * Uses better-sqlite3 (synchronous SQLite binding for Node.js).
 * If better-sqlite3 is not installed, functions degrade gracefully.
 */

import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const _require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Database = import("better-sqlite3").Database;

export interface SessionMessage {
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
  toolName?: string;
  toolCallId?: string;
}

export interface SessionRecord {
  sessionKey: string;
  startedAt: string;
  endedAt?: string;
  messageCount: number;
  summary?: string;
  taskId?: string;
}

export interface SearchResult {
  sessionKey: string;
  startedAt: string;
  snippet: string;
  rank: number;
}

// ---------------------------------------------------------------------------
// better-sqlite3 lazy import
// ---------------------------------------------------------------------------

let _BetterSqlite3: typeof import("better-sqlite3") | null = null;
let _importAttempted = false;

function loadDriver(): typeof import("better-sqlite3") | null {
  if (_importAttempted) return _BetterSqlite3;
  _importAttempted = true;
  try {
    _BetterSqlite3 = _require("better-sqlite3");
  } catch {
    console.warn(
      "[session-store] better-sqlite3 is not installed. " +
        "Session persistence is disabled. Run: npm install better-sqlite3",
    );
    _BetterSqlite3 = null;
  }
  return _BetterSqlite3;
}

// ---------------------------------------------------------------------------
// Database lifecycle
// ---------------------------------------------------------------------------

const DB_FILENAME = ".zpokenclaw-sessions.db";

/**
 * Open (or create) the session database in `workspaceDir`.
 * Returns `null` if better-sqlite3 is not available.
 */
export function openSessionDb(workspaceDir: string): Database | null {
  const driver = loadDriver();
  if (!driver) return null;

  // Ensure the parent directory exists
  mkdirSync(workspaceDir, { recursive: true });

  const dbPath = join(workspaceDir, DB_FILENAME);
  const ctor = (driver as any).default ?? driver;
  const db = new ctor(dbPath);

  // Recommended pragmas for single-process server usage
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  ensureSchema(db);
  return db;
}

/**
 * Create tables, FTS5 virtual table, and triggers if they don't exist.
 */
export function ensureSchema(db: Database): void {
  db.exec(`
    -- Core sessions table
    CREATE TABLE IF NOT EXISTS sessions (
      session_key  TEXT PRIMARY KEY,
      started_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      ended_at     TEXT,
      summary      TEXT,
      task_id      TEXT
    );

    -- Messages table (FK → sessions)
    CREATE TABLE IF NOT EXISTS messages (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key  TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      role         TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content      TEXT NOT NULL,
      timestamp    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      tool_name    TEXT,
      tool_call_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session
      ON messages(session_key, id);

    -- FTS5 full-text index over message content
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content,
      session_key,
      content='messages',
      content_rowid='id'
    );

    -- Keep FTS5 in sync via triggers
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content, session_key)
        VALUES (new.id, new.content, new.session_key);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, session_key)
        VALUES ('delete', old.id, old.content, old.session_key);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, session_key)
        VALUES ('delete', old.id, old.content, old.session_key);
      INSERT INTO messages_fts(rowid, content, session_key)
        VALUES (new.id, new.content, new.session_key);
    END;
  `);
}

// ---------------------------------------------------------------------------
// Session CRUD
// ---------------------------------------------------------------------------

/**
 * Create a new session. No-op if the session_key already exists.
 */
export function createSession(
  db: Database,
  sessionKey: string,
  taskId?: string,
): void {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO sessions (session_key, started_at, task_id)
    VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)
  `);
  stmt.run(sessionKey, taskId ?? null);
}

/**
 * Append a message to an existing session.
 * Creates the session implicitly if it doesn't exist yet (defensive).
 */
export function appendMessage(
  db: Database,
  sessionKey: string,
  msg: SessionMessage,
): void {
  const txn = db.transaction(() => {
    // Ensure the session exists (idempotent)
    db.prepare(`
      INSERT OR IGNORE INTO sessions (session_key, started_at)
      VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    `).run(sessionKey);

    db.prepare(`
      INSERT INTO messages (session_key, role, content, timestamp, tool_name, tool_call_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      sessionKey,
      msg.role,
      msg.content,
      msg.timestamp || new Date().toISOString(),
      msg.toolName ?? null,
      msg.toolCallId ?? null,
    );
  });
  txn();
}

/**
 * Close a session: set ended_at and optional summary.
 */
export function closeSession(
  db: Database,
  sessionKey: string,
  summary?: string,
): void {
  db.prepare(`
    UPDATE sessions
       SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
           summary  = COALESCE(?, summary)
     WHERE session_key = ?
  `).run(summary ?? null, sessionKey);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Retrieve a session record (with message count).
 */
export function getSession(
  db: Database,
  sessionKey: string,
): SessionRecord | null {
  const row = db.prepare(`
    SELECT
      s.session_key   AS sessionKey,
      s.started_at    AS startedAt,
      s.ended_at      AS endedAt,
      s.summary       AS summary,
      s.task_id       AS taskId,
      COUNT(m.id)     AS messageCount
    FROM sessions s
    LEFT JOIN messages m ON m.session_key = s.session_key
    WHERE s.session_key = ?
    GROUP BY s.session_key
  `).get(sessionKey) as SessionRecord | undefined;

  return row ?? null;
}

/**
 * Retrieve messages for a session, ordered chronologically.
 * @param limit  Max messages to return (default: 500). Pass 0 for unlimited.
 */
export function getSessionMessages(
  db: Database,
  sessionKey: string,
  limit?: number,
): SessionMessage[] {
  const effectiveLimit = limit === 0 ? -1 : (limit ?? 500);
  const rows = db.prepare(`
    SELECT role, content, timestamp, tool_name AS toolName, tool_call_id AS toolCallId
    FROM messages
    WHERE session_key = ?
    ORDER BY id ASC
    LIMIT ?
  `).all(sessionKey, effectiveLimit) as SessionMessage[];

  return rows;
}

/**
 * Full-text search across all session messages via FTS5.
 * Returns highlighted snippets ranked by relevance.
 *
 * @param query  FTS5 query string (supports AND, OR, NEAR, prefix*, "phrase")
 * @param limit  Max results (default: 20)
 */
export function searchSessions(
  db: Database,
  query: string,
  limit?: number,
): SearchResult[] {
  const effectiveLimit = limit ?? 20;

  // Sanitise the query: strip characters that break FTS5 syntax.
  // Allow alphanumerics, spaces, quotes, *, and basic boolean operators.
  const safeQuery = query.replace(/[^\w\s"*()-]/g, " ").trim();
  if (!safeQuery) return [];

  const rows = db.prepare(`
    SELECT
      f.session_key   AS sessionKey,
      s.started_at    AS startedAt,
      snippet(messages_fts, 0, '»', '«', '…', 48) AS snippet,
      rank
    FROM messages_fts f
    JOIN sessions s ON s.session_key = f.session_key
    WHERE messages_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `).all(safeQuery, effectiveLimit) as SearchResult[];

  return rows;
}

/**
 * List recent sessions, most recent first.
 * @param limit  Max sessions (default: 25)
 */
export function getRecentSessions(
  db: Database,
  limit?: number,
): SessionRecord[] {
  const effectiveLimit = limit ?? 25;
  const rows = db.prepare(`
    SELECT
      s.session_key   AS sessionKey,
      s.started_at    AS startedAt,
      s.ended_at      AS endedAt,
      s.summary       AS summary,
      s.task_id       AS taskId,
      COUNT(m.id)     AS messageCount
    FROM sessions s
    LEFT JOIN messages m ON m.session_key = s.session_key
    GROUP BY s.session_key
    ORDER BY s.started_at DESC
    LIMIT ?
  `).all(effectiveLimit) as SessionRecord[];

  return rows;
}
