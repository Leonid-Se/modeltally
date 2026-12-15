import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  readOpencodeGoAccessToken,
  readOpencodeGoCredential,
} from "../../src/adapters/usage/credential-token.js";

function dbWithCredentials(rows: Array<{ label: string; value: string; active: number }>): string {
  const dir = mkdtempSync(join(tmpdir(), "modeltally-cred-"));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, active INTEGER)",
  );
  for (const [i, r] of rows.entries()) {
    db.prepare(
      "INSERT INTO credential(id, integration_id, label, value, active) VALUES (?, 'opencode', ?, ?, ?)",
    ).run(`c${i}`, r.label, r.value, r.active);
  }
  db.close();
  return path;
}

describe("credential token adapter", () => {
  test("prefers the active Personal credential's access field", () => {
    const path = dbWithCredentials([
      { label: "Other", value: JSON.stringify({ access: "other-token" }), active: 1 },
      { label: "Personal", value: JSON.stringify({ access: "personal-token", refresh: "x" }), active: 1 },
      { label: "Old", value: JSON.stringify({ access: "inactive-token" }), active: 0 },
    ]);
    assert.equal(readOpencodeGoAccessToken(path), "personal-token");
    assert.deepEqual(readOpencodeGoCredential(path), { token: "personal-token", label: "Personal" });
  });

  test("returns undefined without an active credential or table", () => {
    const path = dbWithCredentials([
      { label: "Old", value: JSON.stringify({ access: "inactive-token" }), active: 0 },
    ]);
    assert.equal(readOpencodeGoAccessToken(path), undefined);
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cred-"));
    const empty = join(dir, "empty.db");
    new DatabaseSync(empty).close();
    assert.equal(readOpencodeGoAccessToken(empty), undefined);
    assert.equal(readOpencodeGoAccessToken(join(dir, "missing.db")), undefined);
  });

  test("malformed credential JSON yields undefined, never a throw", () => {
    const path = dbWithCredentials([{ label: "Personal", value: "not-json", active: 1 }]);
    assert.equal(readOpencodeGoAccessToken(path), undefined);
  });
});
