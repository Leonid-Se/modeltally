// Read-only OpenCode V2 database reader with a schema gate.
// The source database is never created if missing and never written.
// Reads happen inside one transaction per snapshot; the fingerprint
// (schema hash, user_version, data_version, file identity, header
// counters) lets ingest detect source changes and resync fully.

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { openSync, readSync, closeSync, statSync, existsSync } from "node:fs";
import type {
  SourceFingerprint,
  SourceMessageRow,
  SourceReaderPort,
  SourceSessionRow,
  SourceSnapshotReader,
} from "../../core/ports.js";

export class SchemaGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaGateError";
  }
}

/** Required V2 columns per table (extra columns are tolerated). */
const REQUIRED_COLUMNS: Record<string, readonly string[]> = {
  session_message: ["id", "session_id", "type", "seq", "time_created", "time_updated", "data"],
  session_v2: [
    "id", "project_id", "parent_id", "title", "directory", "agent", "model",
    "time_created", "time_updated",
  ],
  session_part: ["message_id", "session_id", "ordinal", "type", "data"],
};

const RELEVANT_TABLES = ["session_message", "session_v2", "session_part"] as const;
const USAGE_TYPES = ["assistant", "compaction"] as const;
const MAX_PAGE = 100_000;
/** Re-read this much before the updated-since cursor: same-millisecond
 * updates of lower rowids would otherwise be missed. Duplicates are
 * deduplicated by the ingest's revision identity. */
const UPDATED_OVERLAP_MS = 1000;

function checkedLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0) return 0;
  return Math.min(limit, MAX_PAGE);
}

/** SQLite rowids are signed 64-bit; JS numbers must stay exact. */
function checkedRowid(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError("source: rowid is outside the safe integer range");
  }
  return n;
}

function sourceIo<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    // Never surface the configured path or fs error text.
    throw new Error("source database unavailable", { cause: err });
  }
}

interface MessageDbRow {
  rowid: number;
  id: string;
  session_id: string;
  type: string;
  seq: number;
  time_created: number;
  time_updated: number;
  data: string;
}

interface SessionDbRow {
  id: string;
  project_id: string;
  parent_id: string | null;
  title: string | null;
  directory: string | null;
  agent: string | null;
  model: string | null;
  time_created: number;
  time_updated: number;
}

export function schemaGate(
  db: DatabaseSync,
): void {
  const messageSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'session_message'")
    .get() as { sql?: string } | undefined;
  if (messageSql?.sql !== undefined && /WITHOUT\s+ROWID/i.test(messageSql.sql)) {
    throw new SchemaGateError(
      "schema-gate: session_message is WITHOUT ROWID (rowid cursor unusable)",
    );
  }
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    const rows = db
      .prepare(`PRAGMA table_info(${JSON.stringify(table)})`)
      .all() as Array<{ name: string }>;
    if (rows.length === 0) {
      throw new SchemaGateError(`schema-gate: missing table ${table} (not an OpenCode V2 database?)`);
    }
    const present = new Set(rows.map((r) => r.name));
    const missing = required.filter((c) => !present.has(c));
    if (missing.length > 0) {
      throw new SchemaGateError(
        `schema-gate: table ${table} missing columns [${missing.join(", ")}]`,
      );
    }
  }
}

function fingerprintOf(db: DatabaseSync, path: string): SourceFingerprint {
  const schemaRows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('session_message','session_v2','session_part') ORDER BY name",
    )
    .all() as Array<{ name: string; sql: string }>;
  const schemaHash = createHash("sha256")
    .update(schemaRows.map((r) => `${r.name}:${r.sql}`).join("\n"))
    .digest("hex");
  const userVersion = (
    db.prepare("PRAGMA user_version").get() as { user_version: number }
  ).user_version;
  const dataVersion = (
    db.prepare("PRAGMA data_version").get() as { data_version: number }
  ).data_version;
  const stat = sourceIo(() => statSync(path));
  const header = Buffer.alloc(100);
  const fd = sourceIo(() => openSync(path, "r"));
  try {
    sourceIo(() => readSync(fd, header, 0, 100, 0));
  } finally {
    closeSync(fd);
  }
  const walPath = `${path}-wal`;
  let walSize = 0;
  let walHash = "";
  if (existsSync(walPath)) {
    // Change signal only (identity compare never uses it): hashing
    // the whole WAL every snapshot is O(WAL) for no correctness gain.
    // Size + mtime + header/first-frame bytes detect appends cheaply.
    const walStat = sourceIo(() => statSync(walPath));
    walSize = walStat.size;
    const head = Buffer.alloc(Math.min(walSize, 4096));
    const fd = sourceIo(() => openSync(walPath, "r"));
    try {
      sourceIo(() => readSync(fd, head, 0, head.length, 0));
    } finally {
      closeSync(fd);
    }
    walHash = createHash("sha256")
      .update(`${walSize}:${walStat.mtimeMs}:`)
      .update(head)
      .digest("hex");
  }
  return {
    schemaHash,
    userVersion,
    dataVersion,
    fileSize: stat.size,
    fileInode: Number(stat.ino),
    headerChangeCounter: header.readUInt32BE(24),
    headerSchemaCookie: header.readUInt32BE(40),
    walSize,
    walHash,
  };
}

class SnapshotReader implements SourceSnapshotReader {
  constructor(
    private readonly db: DatabaseSync,
    private readonly path: string,
  ) {}

  fingerprint(): SourceFingerprint {
    return fingerprintOf(this.db, this.path);
  }

  readMessages(afterRowid: number, limit: number): SourceMessageRow[] {
    const page = checkedLimit(limit);
    if (page === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT rowid, id, session_id, type, seq, time_created, time_updated, data
         FROM session_message
         WHERE rowid > ? AND type IN (${USAGE_TYPES.map(() => "?").join(", ")})
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(afterRowid, ...USAGE_TYPES, page) as unknown as MessageDbRow[];
    return rows.map(mapMessage);
  }

  readLastMessages(limit: number): SourceMessageRow[] {
    const page = checkedLimit(limit);
    if (page === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT rowid, id, session_id, type, seq, time_created, time_updated, data
         FROM (SELECT rowid, id, session_id, type, seq, time_created, time_updated, data
               FROM session_message
               WHERE type IN (${USAGE_TYPES.map(() => "?").join(", ")})
               ORDER BY rowid DESC LIMIT ?)
         ORDER BY rowid ASC`,
      )
      .all(...USAGE_TYPES, page) as unknown as MessageDbRow[];
    return rows.map(mapMessage);
  }

  readMessagesUpdatedSince(
    afterUpdatedMs: number,
    _afterRowid: number,
    limit: number,
  ): SourceMessageRow[] {
    const page = checkedLimit(limit);
    if (page === 0) return [];
    if (!Number.isSafeInteger(afterUpdatedMs) || afterUpdatedMs < 0) {
      throw new RangeError("source: updated-since cursor must be a non-negative safe integer");
    }
    const rows = this.db
      .prepare(
        `SELECT rowid, id, session_id, type, seq, time_created, time_updated, data
         FROM session_message
         WHERE time_updated >= ?
           AND type IN (${USAGE_TYPES.map(() => "?").join(", ")})
         ORDER BY time_updated ASC, rowid ASC LIMIT ?`,
      )
      .all(Math.max(0, afterUpdatedMs - UPDATED_OVERLAP_MS), ...USAGE_TYPES, page) as unknown as MessageDbRow[];
    return rows.map(mapMessage);
  }

  readUsageKeys(
    afterRowid: number,
    limit: number,
  ): ReadonlyArray<{ messageId: string; srcRowid: number }> {
    const page = checkedLimit(limit);
    if (page === 0) return [];
    if (!Number.isSafeInteger(afterRowid) || afterRowid < 0) {
      throw new RangeError("source: usage-key cursor must be a non-negative safe integer");
    }
    const rows = this.db
      .prepare(
        `SELECT id, rowid FROM session_message
         WHERE rowid > ? AND type IN (${USAGE_TYPES.map(() => "?").join(", ")})
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(afterRowid, ...USAGE_TYPES, page) as unknown as Array<{ id: string; rowid: number }>;
    return rows.map((r) => ({ messageId: r.id, srcRowid: checkedRowid(r.rowid) }));
  }

  readRevertBoundaries(): ReadonlyArray<{ sessionId: string; boundarySeq: number }> {
    const columns = this.db
      .prepare("PRAGMA table_info(session_v2)")
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "revert")) return [];
    const sessions = this.db
      .prepare("SELECT id, revert FROM session_v2 WHERE revert IS NOT NULL AND trim(revert) <> ''")
      .all() as unknown as Array<{ id: string; revert: string }>;
    const boundaries: Array<{ sessionId: string; boundarySeq: number }> = [];
    const findMessage = this.db.prepare(
      "SELECT seq FROM session_message WHERE session_id = ? AND id = ? ORDER BY rowid DESC LIMIT 1",
    );
    for (const session of sessions) {
      const messageId = parseRevertMessageId(session.revert);
      if (messageId === undefined) continue;
      const message = findMessage.get(session.id, messageId) as { seq?: number } | undefined;
      if (message === undefined || message.seq === undefined) continue;
      boundaries.push({ sessionId: session.id, boundarySeq: Number(message.seq) });
    }
    return boundaries;
  }

  readSession(id: string): SourceSessionRow | undefined {
    // Fork columns exist on current builds but are optional in the
    // gate: select them only when present.
    const cols = this.db
      .prepare("PRAGMA table_info(session_v2)")
      .all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    const hasFork = names.has("fork_session_id") && names.has("fork_boundary");
    const row = this.db
      .prepare(
        `SELECT id, project_id, parent_id, title, directory, agent, model, time_created, time_updated${hasFork ? ", fork_session_id, fork_boundary" : ""}
         FROM session_v2 WHERE id = ?`,
      )
      .get(id) as unknown as (SessionDbRow & { fork_session_id?: string | null; fork_boundary?: string | null }) | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      ...(row.parent_id !== null ? { parentId: row.parent_id } : {}),
      ...(row.fork_session_id != null ? { forkSessionId: row.fork_session_id } : {}),
      ...(row.fork_boundary != null ? { forkBoundary: row.fork_boundary } : {}),
      ...(row.title !== null ? { title: row.title } : {}),
      ...(row.directory !== null ? { directory: row.directory } : {}),
      ...(row.agent !== null ? { agent: row.agent } : {}),
      ...(row.model !== null ? { modelJson: row.model } : {}),
      timeCreatedMs: row.time_created,
      timeUpdatedMs: row.time_updated,
    };
  }

  maxRowid(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_message")
      .get() as { m: number };
    return checkedRowid(row.m);
  }

  readUserMessages(afterRowid: number, limit: number): SourceMessageRow[] {
    const page = checkedLimit(limit);
    if (page === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT rowid, id, session_id, type, seq, time_created, time_updated, data
         FROM session_message
         WHERE rowid > ? AND type = 'user'
         ORDER BY rowid ASC LIMIT ?`,
      )
      .all(afterRowid, page) as unknown as MessageDbRow[];
    return rows.map(mapMessage);
  }

  readToolPartStats(): ReadonlyArray<{
    messageId: string;
    completed: number;
    errors: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT message_id,
                json_extract(data, '$.state.status') AS st,
                COUNT(*) AS c
         FROM session_part
         WHERE type = 'tool'
           AND json_extract(data, '$.state.status') IN ('completed', 'error')
         GROUP BY message_id, st`,
      )
      .all() as unknown as Array<{ message_id: string; st: string; c: number }>;
    const byMessage = new Map<string, { messageId: string; completed: number; errors: number }>();
    for (const r of rows) {
      const cur = byMessage.get(r.message_id) ?? {
        messageId: r.message_id, completed: 0, errors: 0,
      };
      if (r.st === "completed") cur.completed += Number(r.c);
      else if (r.st === "error") cur.errors += Number(r.c);
      byMessage.set(r.message_id, cur);
    }
    return [...byMessage.values()];
  }
}

function parseRevertMessageId(raw: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const wrapped = value["revert"];
  let payload: Record<string, unknown>;
  if (wrapped !== undefined) {
    if (value["source"] !== "current" && value["source"] !== "legacy") {
      return undefined;
    }
    if (!isRecord(wrapped)) return undefined;
    payload = wrapped;
  } else {
    payload = value;
  }
  const messageId = payload["messageID"];
  return typeof messageId === "string" && messageId.length > 0
    ? messageId
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapMessage(row: MessageDbRow): SourceMessageRow {
  return {
    rowid: checkedRowid(row.rowid),
    id: row.id,
    sessionId: row.session_id,
    type: row.type,
    seq: row.seq,
    timeCreatedMs: row.time_created,
    timeUpdatedMs: row.time_updated,
    dataJson: row.data,
  };
}

export class OpencodeDbReader implements SourceReaderPort {
  constructor(private readonly path: string) {}

  withSnapshot<T>(work: (reader: SourceSnapshotReader) => T): T {
    const db = sourceIo(() => new DatabaseSync(this.path, { readOnly: true, open: true }));
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("BEGIN");
      try {
        schemaGate(db);
        const result = work(new SnapshotReader(db, this.path));
        db.exec("COMMIT");
        return result;
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    } finally {
      db.close();
    }
  }
}

/** Table names the gate pins, exported for tests/fixtures. */
export const PINNED_TABLES = RELEVANT_TABLES;

/** Required V2 columns per pinned table, exported for tests/fixtures. */
export const REQUIRED_V2_COLUMNS = REQUIRED_COLUMNS;
