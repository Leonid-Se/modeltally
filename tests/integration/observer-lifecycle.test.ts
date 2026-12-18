import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { openObserverRuntime } from "../../src/adapters/sidecar/observer-runtime.js";
import plugin from "../../packages/opencode-plugin/src/index.js";

test("observer is opt-in and window events are idempotent and bounded", async () => {
  const root = mkdtempSync(join(tmpdir(), "modeltally-observer-rpc-"));
  // The plugin option dbPath is the SOURCE database; the sidecar lives
  // under MODELTALLY_DATA_DIR. Isolate it so no real sidecar is touched.
  const envBackup = process.env["MODELTALLY_DATA_DIR"];
  const sidecarBackup = process.env["MODELTALLY_DB"];
  process.env["MODELTALLY_DATA_DIR"] = root;
  const sidecarPath = join(root, "modeltally.db");
  process.env["MODELTALLY_DB"] = sidecarPath;
  try {
    const seeded = openSidecar(sidecarPath, { create: true });
    seeded.database.close();
    const registrations = new Map<string, Record<string, (input: unknown) => Promise<unknown>>>();
    const ctx = {
      app: { version: "2.6.3" }, location: { directory: root },
      options: { mode: "off", dbPath: join(root, "source.db") },
      rpc: { register: async (def: { id: string }, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        registrations.set(def.id, handlers);
        return { dispose() {}, events: { emit: async () => {} } };
      } },
      tool: { transform: async () => ({ dispose() {} }) },
    };
    const offCleanup = await plugin.setup(ctx as never);
    assert.equal(registrations.has("modeltally-observer"), false);
    await offCleanup?.();
    const db = openSidecar(sidecarPath, { create: false, readOnly: true });
    assert.equal(db.database.transaction((tx) => tx.queryOne("SELECT COUNT(*) AS n FROM launch", [], (r) => Number(r["n"]))), 0);
    db.database.close();

    registrations.clear();
    ctx.options = { ...ctx.options, observationEnabled: true } as typeof ctx.options;
    const cleanup = await plugin.setup(ctx as never);
    const handlers = registrations.get("modeltally-observer");
    assert.ok(handlers);
    const now = Date.now();
    const launch = { runId: "a".repeat(32), launchId: "b".repeat(32), anchor: "window", atMs: now };
    assert.deepEqual(await handlers["launch"]!({ ...launch, anchor: "server" }), { ok: false, reason: "uncovered" });
    assert.deepEqual(await handlers["launch"]!({ ...launch, private: "secret" }), { ok: false });
    assert.deepEqual(await handlers["launch"]!(launch), { ok: true });
    assert.deepEqual(await handlers["launch"]!(launch), { ok: true });
    const beat = { launchId: launch.launchId, atMs: now + 1 };
    assert.deepEqual(await handlers["heartbeat"]!(beat), { ok: true });
    assert.deepEqual(await handlers["heartbeat"]!(beat), { ok: true });
    const close = { launchId: launch.launchId, atMs: now + 2 };
    assert.deepEqual(await handlers["close"]!(close), { ok: true });
    assert.deepEqual(await handlers["close"]!(close), { ok: true });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    const rows = opened.database.transaction((tx) => tx.query("SELECT * FROM launch", [], (r) => r));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.["source"], "client");
    // The validated window anchor is persisted. A heartbeat proves
    // liveness only: it does not confirm that the startup refresh
    // completed, so `refresh_status` stays "started" (and `tariff report`
    // cannot use L from it).
    assert.equal(rows[0]?.["anchor"], "window");
    assert.equal(rows[0]?.["refresh_status"], "started");
    assert.equal(rows[0]?.["heartbeat_at"], now + 1);
    assert.equal(rows[0]?.["closed_at"], now + 2);
    assert.ok(!JSON.stringify(rows).includes("secret"));
    opened.database.close();
    await cleanup?.();
  } finally {
    if (envBackup === undefined) delete process.env["MODELTALLY_DATA_DIR"];
    else process.env["MODELTALLY_DATA_DIR"] = envBackup;
    if (sidecarBackup === undefined) delete process.env["MODELTALLY_DB"];
    else process.env["MODELTALLY_DB"] = sidecarBackup;
  }
});

test("observer failures stay local", async () => {
  const handler = openObserverRuntime(join(tmpdir(), "nonexistent-observer-sidecar.db"));
  assert.deepEqual(Object.keys(handler).sort(), ["close", "heartbeat", "launch"]);
  const before = { decision: "allow", action: "observe" };
  assert.deepEqual(await handler.launch({ runId: "c".repeat(32), launchId: "d".repeat(32), anchor: "window", atMs: Date.now() }), { ok: false });
  assert.deepEqual(before, { decision: "allow", action: "observe" });
});
