// Packaged-install smoke check for the forms app: builds are done by
// `npm run build` first. Spawns the compiled CLI `forms serve` on an
// OS-assigned loopback port against temporary databases under
// Temp/opencode, fetches the shell and one API route, then stops it.
// Run via `npm run verify:forms` (part of `npm run verify`).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmpBase = join(tmpdir(), "opencode");
mkdirSync(tmpBase, { recursive: true });
const work = mkdtempSync(join(tmpBase, "forms-smoke-"));
const sidecarPath = join(work, "sidecar.db");
const sourcePath = join(work, "opencode.db");

// Minimal valid source (schema-gate columns only; no user data).
{
  const db = new DatabaseSync(sourcePath);
  db.exec(`
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
      seq INTEGER NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
      fork_session_id TEXT, fork_boundary TEXT, title TEXT, directory TEXT,
      agent TEXT, model TEXT, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, revert TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, data TEXT NOT NULL
    );
  `);
  db.close();
}

// Initialized sidecar via the compiled CLI doctor (creates layout).
const cli = join(root, "dist", "src", "cli", "main.js");
assert.ok(existsSync(cli), "compiled CLI missing; run npm run build first");
const { execFileSync } = await import("node:child_process");
execFileSync(process.execPath, [cli, "doctor", "--sidecar", sidecarPath, "--db", sourcePath], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
assert.ok(existsSync(join(root, "packages", "forms", "dist", "index.html")), "built forms client missing; run npm run build first");

const child = spawn(process.execPath, [
  cli, "forms", "serve", "--sidecar", sidecarPath, "--db", sourcePath, "--port", "0",
], { stdio: ["ignore", "pipe", "pipe"] });

try {
  const origin = await new Promise((resolvePromise, reject) => {
    child.stdout.setEncoding("utf8");
    let buf = "";
    const timer = setTimeout(() => reject(new Error("forms serve did not print origin")), 15_000);
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const line = buf.split("\n").find((l) => l.trim() !== "");
      if (line !== undefined) {
        clearTimeout(timer);
        resolvePromise(line.trim());
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`forms serve exited early (${code})`));
    });
    child.once("error", reject);
  });
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

  const shell = await fetch(`${origin}/`);
  assert.equal(shell.status, 200);
  assert.match(shell.headers.get("content-type") ?? "", /text\/html/);
  assert.match(shell.headers.get("cache-control") ?? "", /no-store/);
  const html = await shell.text();
  assert.ok(html.includes('id="root"'), "shell html missing root");

  const statusRes = await fetch(`${origin}/api/v1/status`);
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.v, 1);
  assert.equal(status.data?.sidecar?.completeness, "known");
  assert.equal(status.data?.sidecar?.data?.layout, "current");
  assert.equal(status.data?.source?.data?.schemaGate, "passed");

  const postRes = await fetch(`${origin}/api/v1/status`, { method: "POST" });
  assert.equal(postRes.status, 405);
} finally {
  child.kill("SIGTERM");
  await new Promise((resolvePromise) => {
    child.once("exit", resolvePromise);
    setTimeout(resolvePromise, 5_000);
  });
  // No forms-* temp directories may survive a verify run (PR #42
  // cleanup convention; the child above owned the DB files).
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

console.log("verify:forms ok (packaged CLI serve smoke)");
void pathToFileURL;
