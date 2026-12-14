#!/usr/bin/env node
// OpenCode V2 schema snapshot tool.
//   node scripts/schema-snapshot.mjs --write --db <path-to-opencode.db>
//   node scripts/schema-snapshot.mjs --check --db <path>
// Captures structure only (table columns + user_version) for the three
// tables the reader pins — no row data is ever read or written.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TABLES = ["session_message", "session_v2", "session_part"];
const fixturePath = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "tests",
  "fixtures",
  "opencode-v2-schema.json",
);

function candidateDbPaths() {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  if (process.env.OPENCODE_DB) push(process.env.OPENCODE_DB);
  if (process.env.XDG_DATA_HOME) push(join(process.env.XDG_DATA_HOME, "opencode", "opencode.db"));
  push(join(homedir(), ".local", "share", "opencode", "opencode.db"));
  if (process.env.LOCALAPPDATA) push(join(process.env.LOCALAPPDATA, "opencode", "opencode.db"));
  return out;
}

function snapshotOf(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const userVersion = db.prepare("PRAGMA user_version").get().user_version;
    const tables = {};
    for (const table of TABLES) {
      const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all();
      if (cols.length === 0) {
        tables[table] = null;
      } else {
        tables[table] = cols.map((c) => ({
          name: c.name,
          type: c.type,
          notnull: c.notnull,
          pk: c.pk,
        }));
      }
    }
    return { userVersion, tables };
  } finally {
    db.close();
  }
}

const args = process.argv.slice(2);
const mode = args.includes("--write") ? "write" : args.includes("--check") ? "check" : null;
if (!mode) {
  console.error("usage: schema-snapshot.mjs (--write|--check) [--db <path>]");
  process.exit(2);
}
const dbFlag = args.indexOf("--db");
const explicit = dbFlag >= 0 ? args[dbFlag + 1] : undefined;
const dbPath = explicit ?? candidateDbPaths().find((p) => existsSync(p));
if (dbPath === undefined || !existsSync(dbPath)) {
  console.error(`schema-snapshot: no OpenCode database found (tried explicit/env/candidates)`);
  process.exit(2);
}

const live = snapshotOf(dbPath);
if (mode === "write") {
  writeFileSync(fixturePath, `${JSON.stringify(live, null, 2)}\n`, "utf8");
  console.log(`schema-snapshot: wrote ${fixturePath} from ${dbPath}`);
  process.exit(0);
}

const committed = JSON.parse(readFileSync(fixturePath, "utf8"));
if (JSON.stringify(committed) === JSON.stringify(live)) {
  console.log("schema-snapshot: OK (live schema matches committed snapshot)");
  process.exit(0);
}
console.error("schema-snapshot: DIFF detected");
for (const table of TABLES) {
  const a = JSON.stringify(committed.tables?.[table] ?? null);
  const b = JSON.stringify(live.tables[table]);
  if (a !== b) console.error(`  table ${table} differs`);
}
if (committed.userVersion !== live.userVersion) {
  console.error(`  user_version: committed=${committed.userVersion} live=${live.userVersion}`);
}
console.error("Run with --write to update the committed snapshot after reviewing the diff.");
process.exit(1);
