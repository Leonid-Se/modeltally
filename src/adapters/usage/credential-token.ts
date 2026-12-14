// Reads the owner's OpenCode Go API key from the local credential
// store (credential table, integration_id='opencode', active=1,
// field `access` in the JSON value, credential labelled "Personal").
// The token is returned to the caller for immediate use only: never
// logged, never persisted to the sidecar, never printed.

import { DatabaseSync } from "node:sqlite";

export function readOpencodeGoAccessToken(dbPath: string): string | undefined {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return undefined;
  }
  try {
    const hasTable =
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get() !==
      undefined;
    if (!hasTable) return undefined;
    const rows = db
      .prepare(
        "SELECT label, value FROM credential WHERE integration_id = 'opencode' AND active = 1",
      )
      .all() as Array<{ label: string; value: string }>;
    const row = rows.find((r) => r.label === "Personal") ?? rows[0];
    if (row === undefined) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      return undefined;
    }
    const access = (parsed as Record<string, unknown>)?.["access"];
    return typeof access === "string" && access !== "" ? access : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}
