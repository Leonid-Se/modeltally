import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { FileUsageCache, GateJournal } from "../../packages/opencode-plugin/src/file-cache.js";
import { writeStateFile } from "../../src/adapters/fs/state-writer.js";
import {
  summarizeGateEvaluations,
  type GateEvaluationRecord,
  type UsageCacheEntry,
} from "../../src/core/quota-gate.js";

function record(atMs: number): GateEvaluationRecord {
  return {
    v: 1,
    atMs,
    mode: "observe",
    providerId: "opencode-go",
    modelId: "m",
    decision: "allow",
    reason: "within_thresholds",
    thresholds: { warnRemainingPercent: 20, blockRemainingPercent: 5 },
    windows: [],
    partialBlind: false,
  };
}

describe("GateJournal", () => {
  test("rotates at the size cap and reads back the surviving records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-journal-"));
    try {
      const path = join(dir, "gate-evaluations.jsonl");
      const journal = new GateJournal(path, 300);
      for (let i = 0; i < 8; i++) {
        assert.equal(await journal.append(record(1000 + i)), true);
      }
      assert.ok(existsSync(`${path}.1`), "rotated file exists");
      const all = journal.readAll();
      assert.ok(all.length >= 1 && all.length < 8);
      assert.ok(all.every((r) => r.v === 1));
      assert.equal(all[all.length - 1]?.atMs, 1007);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("append failure is swallowed (returns false, never throws)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-journal-"));
    try {
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "x", "utf8");
      const journal = new GateJournal(join(blocker, "gate-evaluations.jsonl"));
      assert.equal(await journal.append(record(1)), false);
      assert.deepEqual(journal.readAll(), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two writers rotate using the actual size and preserve the newest records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-journal-"));
    try {
      const path = join(dir, "gate-evaluations.jsonl");
      const writers = [new GateJournal(path, 300), new GateJournal(path, 300)];
      assert.equal(await writers[0]?.append(record(1)), true);
      assert.equal(await writers[1]?.append(record(2)), true);
      assert.ok(existsSync(`${path}.1`));
      assert.equal(await writers[0]?.append(record(3)), true);
      assert.deepEqual(writers[1]?.readAll().map((r) => r.atMs), [1, 2, 3]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("schema-invalid journal records are skipped without losing valid neighbors", () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-journal-"));
    try {
      const path = join(dir, "gate-evaluations.jsonl");
      const malformed = {
        ...record(3),
        windows: [{ key: "weekly", state: "usable", remainingBoundScaled: "NaN" }],
      };
      writeFileSync(path, [JSON.stringify(record(1)), "{broken", '{"v":1}', JSON.stringify(malformed),
        JSON.stringify(record(4))].join("\n"));
      assert.deepEqual(new GateJournal(path).readAll().map((r) => r.atMs), [1, 4]);
      assert.equal(summarizeGateEvaluations([record(1), malformed as GateEvaluationRecord]).total, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FileUsageCache", () => {
  const identity = {
    endpointUrl: "https://opencode.ai/inference/go/v1/usage",
    endpointFingerprint: "879160450bc0ee51",
    keySource: "env:K",
  };
  const entry = (fetchedAtMs: number, percent: number): UsageCacheEntry => ({
    identity,
    snapshot: {
      capturedAtMs: fetchedAtMs,
      windows: [{ key: "rolling", status: "ok", percent }],
    },
    fetchedAtMs,
  });

  test("save is monotonic: older entry cannot overwrite newer stored one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cache-"));
    try {
      const cache = new FileUsageCache(join(dir, "usage-cache.json"));
      await cache.save(entry(2000, 10));
      await cache.save(entry(1000, 90));
      const loaded = await cache.load();
      assert.equal(loaded?.snapshot?.windows[0]?.percent, 10);
      assert.equal(loaded?.fetchedAtMs, 2000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("memory fallback serves the last entry when the file is unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cache-"));
    try {
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "x", "utf8");
      const cache = new FileUsageCache(join(blocker, "usage-cache.json"));
      await assert.rejects(cache.save(entry(5000, 42)));
      const loaded = await cache.load();
      assert.equal(loaded?.snapshot?.windows[0]?.percent, 42);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("load bounds a hung disk read by the caller signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cache-"));
    try {
      const cache = new FileUsageCache(join(dir, "usage-cache.json"));
      // Simulate a disk read that never settles and ignores signals:
      // the load deadline must still release the caller.
      (cache as unknown as { readDisk: unknown }).readDisk = () => new Promise<never>(() => {});
      const started = Date.now();
      const loaded = await cache.load(identity, Date.now(), 300_000, 60_000, AbortSignal.timeout(30));
      assert.equal(loaded, undefined);
      assert.ok(Date.now() - started < 2000, "load should be released by the abort deadline");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a newer foreign positive or negative entry cannot block a save", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cache-"));
    try {
      const path = join(dir, "usage-cache.json");
      const foreign = { ...identity, sourceDbPath: "other-account.db" };
      const candidate = entry(1000, 42);
      for (const other of [
        { ...entry(2000, 99), identity: foreign },
        { identity: foreign, lastError: { atMs: 2000, kind: "unauthorized" } },
      ]) {
        writeFileSync(path, JSON.stringify(other));
        const cache = new FileUsageCache(path);
        await cache.save(candidate);
        assert.deepEqual(await new FileUsageCache(path).load(), candidate);
        writeFileSync(path, "{broken");
        assert.deepEqual(await cache.load(), candidate);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rename failure preserves newer memory even over a readable older file", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cache-"));
    const path = join(dir, "usage-cache.json");
    const cache = new FileUsageCache(path, writeStateFile);
    try {
      await cache.save(entry(1000, 99));
      t.mock.method(fs, "rename", async () => { throw new Error("rename failed"); });
      syncBuiltinESMExports();
      await assert.rejects(cache.save(entry(2000, 42)), /rename failed/);
      assert.deepEqual(await cache.load(), entry(2000, 42));
      assert.deepEqual(await new FileUsageCache(path).load(), entry(1000, 99));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("two instances serialize read/compare/rename across a paused writer", { timeout: 5000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-cache-"));
    const path = join(dir, "usage-cache.json");
    let entered!: () => void;
    let release!: () => void;
    const enteredRename = new Promise<void>((resolve) => { entered = resolve; });
    const releaseRename = new Promise<void>((resolve) => { release = resolve; });
    const rename = fs.rename;
    let renames = 0;
    t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      if (++renames === 1) {
        entered();
        await releaseRename;
      }
      await rename(...args);
    });
    syncBuiltinESMExports();
    const newer = new FileUsageCache(path, writeStateFile).save(entry(2000, 42));
    try {
      await Promise.race([enteredRename, newer.then(() => assert.fail("rename was not intercepted"))]);
      const competingLock = new DatabaseSync(`${path}.lock.sqlite`);
      try {
        assert.throws(() => competingLock.exec("BEGIN IMMEDIATE"), /database is locked/);
      } finally {
        competingLock.close();
      }
      const older = new FileUsageCache(path, writeStateFile).save(entry(1000, 99));
      const attemptedRead = await Promise.race([
        older.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 80)),
      ]);
      release();
      await Promise.all([older, newer]);
      assert.equal(attemptedRead, false);
      assert.equal(renames, 1, "the older writer compares after the newer rename");
      assert.deepEqual(await new FileUsageCache(path).load(), entry(2000, 42));
    } finally {
      release();
      await newer.catch(() => {});
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
