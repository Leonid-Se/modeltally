import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { FileUsageCache, GateJournal } from "../../packages/opencode-plugin/src/file-cache.js";
import type { GateEvaluationRecord, UsageCacheEntry } from "../../src/core/quota-gate.js";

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
  test("rotates at the size cap and reads back the surviving records", () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-journal-"));
    try {
      const path = join(dir, "gate-evaluations.jsonl");
      const journal = new GateJournal(path, 300);
      for (let i = 0; i < 8; i++) {
        assert.equal(journal.append(record(1000 + i)), true);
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

  test("append failure is swallowed (returns false, never throws)", () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-journal-"));
    try {
      const blocker = join(dir, "blocker");
      writeFileSync(blocker, "x", "utf8");
      const journal = new GateJournal(join(blocker, "gate-evaluations.jsonl"));
      assert.equal(journal.append(record(1)), false);
      assert.deepEqual(journal.readAll(), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FileUsageCache", () => {
  const identity = { endpointUrl: "https://opencode.ai/inference/go/v1/usage", keySource: "env:K" };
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
});
