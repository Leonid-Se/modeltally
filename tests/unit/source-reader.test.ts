import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { OpencodeDbReader } from "../../src/adapters/opencode-db/reader.js";
import { createSourceDb, insertRawMessage, insertSession } from "../helpers/sourceDb.js";

const T0 = Date.UTC(2026, 0, 5, 12);

function sourcePath(): string {
  return join(mkdtempSync(join(tmpdir(), "modeltally-reader-")), "opencode.db");
}

function seed(path: string, rows = 4): void {
  const db = createSourceDb(path);
  try {
    insertSession(db, "ses-1", T0);
    for (let i = 0; i < rows; i++) {
      insertRawMessage(db, {
        id: `msg-${i}`, sessionId: "ses-1", type: i === 0 ? "user" : "assistant",
        timeMs: T0 + i,
        data: i === 0 ? "{}" : JSON.stringify({ tokens: { input: i }, model: { id: "m" } }),
      });
    }
  } finally {
    db.close();
  }
}

describe("source reader bounds", () => {
  test("invalid page limits never become an unbounded SQLite query", () => {
    const path = sourcePath();
    seed(path);
    new OpencodeDbReader(path).withSnapshot((snap) => {
      for (const bad of [-1, 0, Number.NaN, 1.5]) {
        assert.deepEqual(snap.readMessages(0, bad), []);
        assert.deepEqual(snap.readLastMessages(bad), []);
        assert.deepEqual(snap.readMessagesUpdatedSince(T0, 0, bad), []);
        assert.deepEqual(snap.readUsageKeys(0, bad), []);
      }
    });
  });

  test("usage keys are paged by rowid", () => {
    const path = sourcePath();
    seed(path, 5);
    new OpencodeDbReader(path).withSnapshot((snap) => {
      const first = snap.readUsageKeys(0, 2);
      assert.equal(first.length, 2);
      const second = snap.readUsageKeys(first[1]!.srcRowid, 2);
      assert.equal(second.length, 2);
      assert.ok((second[0]?.srcRowid ?? 0) > (first[1]?.srcRowid ?? 0));
    });
  });

  test("updated-since re-reads the overlap so same-millisecond updates are not missed", () => {
    const path = sourcePath();
    seed(path, 3);
    const db = new DatabaseSync(path);
    try {
      // The lower-rowid message is updated to exactly the cursor time.
      db.prepare("UPDATE session_message SET time_updated = ? WHERE id = 'msg-1'").run(T0 + 100);
    } finally {
      db.close();
    }
    new OpencodeDbReader(path).withSnapshot((snap) => {
      const ids = snap.readMessagesUpdatedSince(T0 + 100, 999, 100).map((r) => r.id);
      assert.ok(ids.includes("msg-1"), JSON.stringify(ids));
    });
  });

  test("an unsafe rowid is rejected, not rounded", () => {
    const path = sourcePath();
    seed(path, 1);
    const db = new DatabaseSync(path);
    try {
      db.exec(
        `INSERT INTO session_message(rowid, id, session_id, type, seq, time_created, time_updated, data)
         VALUES (9007199254740993, 'huge', 'ses-1', 'assistant', 1, ${T0}, ${T0}, '{}')`,
      );
    } finally {
      db.close();
    }
    new OpencodeDbReader(path).withSnapshot((snap) => {
      // Never silently rounded: either the driver refuses or our gate does.
      assert.throws(() => snap.readMessages(0, 10), /safe integer|too large|out of range/i);
    });
  });

  test("open failures never surface the configured path", () => {
    const path = join(mkdtempSync(join(tmpdir(), "modeltally-reader-")), "TOPSECRET-missing.db");
    assert.throws(
      () => new OpencodeDbReader(path).withSnapshot(() => undefined),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "source database unavailable");
        assert.equal(err.message.includes("TOPSECRET"), false);
        return true;
      },
    );
  });
});
