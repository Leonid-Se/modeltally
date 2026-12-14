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
// Fail only on breaking drift: a required column (reader gate set,
// keep in sync with REQUIRED_COLUMNS in src/adapters/opencode-db/reader.ts)
// missing or changed in type/notnull/pk. Extra/missing non-required
// columns and user_version differences are channel/build variation
// (e.g. npm opencode-ai vs the owner's install) — reported, not fatal.
const REQUIRED = {
  session_message: ["id", "session_id", "type", "seq", "time_created", "time_updated", "data"],
  session_v2: ["id", "project_id", "parent_id", "title", "directory", "agent", "model", "time_created", "time_updated"],
  session_part: ["message_id", "session_id", "ordinal", "type", "data"],
};
const failures = [];
const notices = [];
for (const table of TABLES) {
  const liveCols = live.tables[table];
  const committedCols = committed.tables?.[table] ?? null;
  if (liveCols === null) {
    failures.push(`table ${table} missing in live schema`);
    continue;
  }
  const liveByName = new Map(liveCols.map((c) => [c.name, c]));
  const committedByName = new Map((committedCols ?? []).map((c) => [c.name, c]));
  for (const required of REQUIRED[table]) {
    const liveCol = liveByName.get(required);
    if (liveCol === undefined) {
      failures.push(`${table}.${required} required column missing`);
      continue;
    }
    const pinned = committedByName.get(required);
    if (
      pinned !== undefined &&
      (pinned.type !== liveCol.type || pinned.notnull !== liveCol.notnull || pinned.pk !== liveCol.pk)
    ) {
      failures.push(
        `${table}.${required} changed: committed(type=${pinned.type},notnull=${pinned.notnull},pk=${pinned.pk}) live(type=${liveCol.type},notnull=${liveCol.notnull},pk=${liveCol.pk})`,
      );
    }
  }
  for (const col of liveCols) {
    if (!committedByName.has(col.name)) notices.push(`${table}.${col.name} only in live schema`);
  }
  for (const col of committedCols ?? []) {
    if (!liveByName.has(col.name)) notices.push(`${table}.${col.name} only in committed snapshot`);
  }
}
if (committed.userVersion !== live.userVersion) {
  notices.push(`user_version: committed=${committed.userVersion} live=${live.userVersion}`);
}
for (const n of notices) console.log(`schema-snapshot: notice: ${n}`);
if (failures.length === 0) {
  console.log("schema-snapshot: OK (required V2 columns intact; see notices above)");
  process.exit(0);
}
console.error("schema-snapshot: BREAKING DIFF detected");
for (const f of failures) console.error(`  ${f}`);
console.error("Review the diff, update the reader gate if intended, then rerun with --write.");
process.exit(1);
