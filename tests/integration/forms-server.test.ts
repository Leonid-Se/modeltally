import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { openFormsReadPort, classifySidecarOpenError } from "../../packages/forms/src/read-facade.js";
import { startFormsServer, type StartedFormsServer } from "../../packages/forms/src/server.js";
import { createSourceDb, insertSession } from "../helpers/sourceDb.js";

const NOW = Date.UTC(2026, 0, 15, 12);

function tmpRoot(): string {
  const base = join(tmpdir(), "opencode");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "forms-"));
}

function makeSidecar(path: string): void {
  const opened = openSidecar(path, { create: true });
  opened.database.close();
}

function makeSource(path: string): void {
  const db = createSourceDb(path);
  insertSession(db, "sess-1", NOW - 1000);
  db.close();
}

function fileDigest(path: string): { hash: string; mtimeMs: number; size: number } {
  const buf = readFileSync(path);
  return {
    hash: createHash("sha256").update(buf).digest("hex"),
    mtimeMs: statSync(path).mtimeMs,
    size: buf.length,
  };
}

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function rawRequest(port: number, opts: {
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<RawResponse> {
  return new Promise((resolvePromise, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method: opts.method ?? "GET",
      path: opts.path,
      headers: opts.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolvePromise({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function startWith(
  sidecarPath: string,
  sourcePath: string | undefined,
  sourceConfigured: boolean,
): Promise<{ started: StartedFormsServer; readPort: ReturnType<typeof openFormsReadPort> }> {
  const readPort = openFormsReadPort({
    sidecarPath,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    sourceConfigured,
  });
  const started = await startFormsServer({ readPort, port: 0, now: () => NOW });
  return { started, readPort };
}

async function stop(started: StartedFormsServer, readPort: ReturnType<typeof openFormsReadPort>): Promise<void> {
  await started.close();
  readPort.close();
}

describe("forms server shell and status", () => {
  test("serves shell and status source/sidecar sections; no-store, framing denied, no CORS", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const shell = await fetch(`${started.origin}/`);
      assert.equal(shell.status, 200);
      assert.match(shell.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(shell.headers.get("access-control-allow-origin"), null);
      assert.equal(shell.headers.get("x-frame-options"), "DENY");
      assert.match(shell.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      const html = await shell.text();
      assert.ok(html.includes('id="root"'));

      const res = await fetch(`${started.origin}/api/v1/status`);
      assert.equal(res.status, 200);
      const env = await res.json() as {
        completeness: string;
        data: {
          source: { completeness: string; data?: { schemaGate?: string; sourceLabel?: string } };
          sidecar: { completeness: string; data?: { layout?: string; integrityCheck?: string } };
        };
      };
      assert.equal(env.completeness, "known");
      assert.equal(env.data.source.data?.schemaGate, "passed");
      assert.equal(env.data.source.data?.sourceLabel?.includes(root), false);
      assert.equal(env.data.sidecar.data?.layout, "current");
      assert.equal(env.data.sidecar.data?.integrityCheck, "not_checked");

      const one = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const oneEnv = await one.json() as { data: { section: string; result: { completeness: string } } };
      assert.equal(oneEnv.data.section, "sidecar");
      assert.equal(oneEnv.data.result.completeness, "known");

      // Unimplemented resources fail honestly (never fake empty success).
      for (const path of ["/api/v1/models", "/api/v1/plan", "/api/v1/transfer", "/api/v1/nope"]) {
        const r = await fetch(`${started.origin}${path}`);
        assert.equal(r.status, 404, path);
        const e = await r.json() as { completeness: string; error?: { code?: string } };
        assert.equal(e.completeness, "unknown", path);
        assert.equal(e.error?.code, "not_found", path);
      }
      // Unimplemented status section (F5 slice) is not_found, not fake success.
      const ident = await fetch(`${started.origin}/api/v1/status?section=identity`);
      assert.equal(ident.status, 404);
    } finally {
      await stop(started, readPort);
    }
  });

  test("only GET is routed: POST/PUT/DELETE/HEAD get 405 with Allow", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      for (const method of ["POST", "PUT", "DELETE", "HEAD", "PATCH", "OPTIONS"]) {
        const r = await rawRequest(started.port, { method, path: "/api/v1/status" });
        assert.equal(r.status, 405, method);
        assert.equal(r.headers["allow"], "GET", method);
      }
      const head = await rawRequest(started.port, { method: "HEAD", path: "/" });
      assert.equal(head.status, 405);
    } finally {
      await stop(started, readPort);
    }
  });

  test("foreign Host and Origin are rejected; no CORS headers; selector errors do not echo values", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const badHost = await rawRequest(started.port, {
        path: "/api/v1/status",
        headers: { host: "evil.example:1234" },
      });
      assert.equal(badHost.status, 403);
      assert.equal(badHost.headers["access-control-allow-origin"], undefined);
      assert.equal(badHost.body.includes("evil.example"), false);

      const badOrigin = await rawRequest(started.port, {
        path: "/api/v1/status",
        headers: { origin: "https://evil.example" },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.body.includes("evil.example"), false);

      const badSelector = await rawRequest(started.port, {
        path: "/api/v1/status?section=%3Cscript%3E",
      });
      assert.equal(badSelector.status, 400);
      assert.equal(badSelector.body.includes("<script>"), false);
      const env = JSON.parse(badSelector.body) as { error?: { code?: string; params?: { field?: string } } };
      assert.equal(env.error?.code, "invalid_selector");
      assert.equal(env.error?.params?.field, "section");

      const repeated = await rawRequest(started.port, {
        path: "/api/v1/status?section=source&section=sidecar",
      });
      assert.equal(repeated.status, 400);
    } finally {
      await stop(started, readPort);
    }
  });
});

describe("forms diagnostic mode", () => {
  test("missing sidecar: shell+status served, sidecar unknown sidecar_missing, no path, nothing created", async () => {
    const root = tmpRoot();
    const missingDir = join(root, "no-such-dir");
    const sidecarPath = join(missingDir, "sidecar.db");
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const shell = await fetch(`${started.origin}/`);
      assert.equal(shell.status, 200);
      const res = await fetch(`${started.origin}/api/v1/status`);
      assert.equal(res.status, 200);
      const bodyText = await res.text();
      assert.equal(bodyText.includes(missingDir), false);
      assert.equal(bodyText.includes("sidecar.db"), false);
      const env = JSON.parse(bodyText) as {
        completeness: string;
        data?: { source: { completeness: string }; sidecar: { completeness: string; error?: { code?: string } } };
      };
      // No source configured + sidecar missing: outer unknown without data.
      assert.equal(env.completeness, "unknown");
      const sectionRes = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const sectionEnv = await sectionRes.json() as {
        completeness: string;
        error?: { code?: string };
      };
      assert.equal(sectionEnv.completeness, "unknown");
      assert.equal(sectionEnv.error?.code, "sidecar_missing");
      assert.equal(existsSync(missingDir), false);
    } finally {
      await stop(started, readPort);
    }
  });

  test("unsupported layout: sidecar unknown unsupported_layout, no migration UI text", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const db = new DatabaseSync(sidecarPath);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO meta(key, value) VALUES ('layout', 'old-layout')").run();
    db.close();
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const res = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const env = await res.json() as { error?: { code?: string } };
      assert.equal(env.error?.code, "unsupported_layout");
    } finally {
      await stop(started, readPort);
    }
  });

  test("missing source keeps sidecar readable; source section unknown source_missing; file not created", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "absent", "opencode.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const res = await fetch(`${started.origin}/api/v1/status`);
      const env = await res.json() as {
        completeness: string;
        data: {
          source: { completeness: string; error?: { code?: string } };
          sidecar: { completeness: string };
        };
      };
      assert.equal(env.completeness, "partial");
      assert.equal(env.data.source.completeness, "unknown");
      assert.equal(env.data.source.error?.code, "source_missing");
      assert.equal(env.data.sidecar.completeness, "known");
      assert.equal(existsSync(join(root, "absent")), false);
    } finally {
      await stop(started, readPort);
    }
  });

  test("schema-gate failure: source unknown schema_gate_failed, sidecar readable", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "broken.db");
    makeSidecar(sidecarPath);
    const db = new DatabaseSync(sourcePath);
    db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY)");
    db.close();
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const res = await fetch(`${started.origin}/api/v1/status?section=source`);
      const env = await res.json() as { error?: { code?: string } };
      assert.equal(env.error?.code, "schema_gate_failed");
    } finally {
      await stop(started, readPort);
    }
  });

  test("busy/locked classification maps to sidecar_busy (unit)", () => {
    assert.equal(classifySidecarOpenError(new Error("database is locked"), true), "sidecar_busy");
    assert.equal(classifySidecarOpenError(new Error("SQLITE_BUSY"), true), "sidecar_busy");
    assert.equal(classifySidecarOpenError(new Error("unable to open"), false), "sidecar_missing");
    assert.equal(classifySidecarOpenError(new Error("sidecar: unsupported layout x"), true), "unsupported_layout");
  });
});

describe("forms no-write guarantee", () => {
  test("reads do not change sidecar/source bytes, mtime or directory entries", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    // Remove transient WAL side files left by fixture creation paths
    // other than the two databases under test.
    // Rollback-journal fixtures: a WAL read-only open legitimately
    // recreates -shm/-wal recovery files at the SQLite layer; the
    // no-write assertion targets database content and new entries
    // beyond that mechanism.
    for (const p of [sidecarPath, sourcePath]) {
      const raw = new DatabaseSync(p);
      raw.exec("PRAGMA journal_mode = DELETE");
      raw.close();
    }
    const beforeEntries = readdirSync(root).sort();
    const beforeSidecar = fileDigest(sidecarPath);
    const beforeSource = fileDigest(sourcePath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      for (const path of [
        "/", "/api/v1/status", "/api/v1/status?section=source",
        "/api/v1/status?section=bogus", "/api/v1/status?section=source&section=source",
        "/api/v1/nope", "/missing-static.txt",
      ]) {
        await (await fetch(`${started.origin}${path}`)).text();
      }
      await rawRequest(started.port, { method: "POST", path: "/api/v1/status" });
    } finally {
      await stop(started, readPort);
    }
    assert.deepEqual(fileDigest(sidecarPath), beforeSidecar);
    assert.deepEqual(fileDigest(sourcePath), beforeSource);
    assert.deepEqual(readdirSync(root).sort(), beforeEntries);
  });

  test("missing sidecar parent directory is never created by reads", async () => {
    const root = tmpRoot();
    const dir = join(root, "deep", "deeper");
    const sidecarPath = join(dir, "sidecar.db");
    writeFileSync(join(root, "marker.txt"), "x");
    const { started, readPort } = await startWith(sidecarPath, join(dir, "opencode.db"), true);
    try {
      await (await fetch(`${started.origin}/api/v1/status`)).text();
      await (await fetch(`${started.origin}/`)).text();
    } finally {
      await stop(started, readPort);
    }
    assert.equal(existsSync(dir), false);
  });
});
