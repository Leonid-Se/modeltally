// Generated OpenCode V2-shaped databases for integration tests.
// No real user data: every row is constructed here.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface AssistantMessageSpec {
  readonly id: string;
  readonly sessionId: string;
  readonly type?: string;
  readonly seq?: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly timeCreatedMs: number;
  readonly tokens: {
    readonly input?: number;
    readonly output?: number;
    readonly reasoning?: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
  readonly cost?: number;
}

export function assistantData(spec: AssistantMessageSpec): string {
  return JSON.stringify({
    model: {
      id: spec.modelId,
      providerID: spec.providerId,
      ...(spec.variant !== undefined ? { variant: spec.variant } : {}),
    },
    tokens: {
      input: spec.tokens.input ?? 0,
      output: spec.tokens.output ?? 0,
      reasoning: spec.tokens.reasoning ?? 0,
      cache: {
        read: spec.tokens.cacheRead ?? 0,
        write: spec.tokens.cacheWrite ?? 0,
      },
    },
    cost: spec.cost ?? 0,
    finish: "stop",
    time: { created: spec.timeCreatedMs, completed: spec.timeCreatedMs + 1000 },
  });
}

export function createSourceDb(path: string, options?: { wal?: boolean; brokenSchema?: boolean }): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (options?.wal !== false) {
    db.exec("PRAGMA journal_mode = WAL");
  }
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
      fork_session_id TEXT, fork_boundary TEXT,
      title TEXT, directory TEXT, agent TEXT, model TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, revert TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, data TEXT NOT NULL
    );
  `);
  if (options?.brokenSchema === true) {
    db.exec(`
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL
      );
    `);
  } else {
    db.exec(`
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
        seq INTEGER NOT NULL, time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL, data TEXT NOT NULL
      );
    `);
  }
  return db;
}

export function insertSession(
  db: DatabaseSync,
  id: string,
  timeMs: number,
  options?: {
    readonly forkSessionId?: string;
    readonly forkBoundary?: string;
    readonly revert?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO session_v2(id, project_id, parent_id, fork_session_id, fork_boundary, title, directory, agent, model, time_created, time_updated, revert)
     VALUES (?, 'proj-test', NULL, ?, ?, 'test session', '/work/test', 'test-agent', NULL, ?, ?, ?)`,
  ).run(
    id,
    options?.forkSessionId ?? null,
    options?.forkBoundary ?? null,
    timeMs,
    timeMs,
    options?.revert ?? null,
  );
}

export function insertMessage(db: DatabaseSync, spec: AssistantMessageSpec): number {
  const info = db
    .prepare(
      `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      spec.id,
      spec.sessionId,
      spec.type ?? "assistant",
      spec.seq ?? 1,
      spec.timeCreatedMs,
      spec.timeCreatedMs,
      assistantData(spec),
    );
  return Number(info.lastInsertRowid);
}

export function insertRawMessage(
  db: DatabaseSync,
  row: { id: string; sessionId: string; type: string; timeMs: number; data: string; seq?: number },
): number {
  const info = db
    .prepare(
      `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(row.id, row.sessionId, row.type, row.seq ?? 1, row.timeMs, row.timeMs, row.data);
  return Number(info.lastInsertRowid);
}
