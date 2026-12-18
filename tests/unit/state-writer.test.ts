import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { writeStateFile } from "../../src/adapters/fs/state-writer.js";

const posixOnly = process.platform === "win32" ? "Windows keeps inherited ACLs" : false;

describe("state writer permissions", () => {
  test("cache and journal files are owner-only on POSIX", { skip: posixOnly }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-state-"));
    const stateDir = join(dir, "nested");
    const now = Date.now();
    const cachePath = join(stateDir, "usage-cache.json");
    await writeStateFile({
      kind: "cache",
      path: cachePath,
      entry: {
        identity: {
          endpointUrl: "https://example.com/usage",
          endpointFingerprint: "0123456789abcdef",
          keySource: "env:K",
        },
        fetchedAtMs: now,
        expiresAtMs: now + 1000,
      },
    });
    assert.equal(statSync(cachePath).mode & 0o777, 0o600);
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);

    const journalPath = join(stateDir, "gate-evaluations.jsonl");
    await writeStateFile({
      kind: "journal",
      path: journalPath,
      rotateBytes: 1_000_000,
      record: {
        v: 1,
        atMs: now,
        mode: "warn",
        providerId: "opencode-go",
        modelId: "m1",
        decision: "allow",
        reason: "within_thresholds",
        thresholds: { warnRemainingPercent: 20, blockRemainingPercent: 5 },
        windows: [],
        partialBlind: false,
      },
    });
    assert.equal(statSync(journalPath).mode & 0o777, 0o600);
  });
});
