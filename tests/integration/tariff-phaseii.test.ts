import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { asDeviceId, asUlid, createUlid } from "../../src/domain/identity.js";
import { tokenCount } from "../../src/domain/tokens.js";
import { listPriceUsdMicrosPerMillionTokens } from "../../src/domain/money.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { parseOpenAiCatalog } from "../../src/adapters/catalog/normalize.js";
import {
  parseCostLinesJson,
  priceMessage,
  serializeCostLines,
  type PricedLine,
} from "../../src/core/pricing.js";
import { NORM_GENERATION } from "../../src/core/token-shape-go.js";
import { extractSessionEvidence } from "../../src/core/observations.js";

const FETCHED_AT = Date.UTC(2026, 0, 1);
const DEVICE = asDeviceId(createUlid(FETCHED_AT, new Uint8Array(10).fill(3)));
const SNAPSHOT_ID = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV");

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "modeltally-phaseii-"));
}

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("phase ii payload blobs, observations and retention", () => {
  test("metadata does not consume byte budget and expired restoration is refused", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "retention.db"), { create: true });
    const now = Date.now();
    const bytes = new TextEncoder().encode("restore");
    const hash = sha("restore");
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO payload_blob(id, content_hash, byte_size, media_type, redacted, data, created_at, retention_expires_at)
           VALUES (?, ?, ?, 'application/json', 0, NULL, ?, ?)`,
          [hash, hash, bytes.length, now, now + 100_000],
        );
        tx.execute(
          `INSERT INTO payload_blob(id, content_hash, byte_size, media_type, redacted, data, created_at, retention_expires_at)
           VALUES ('metadata', 'metadata', 1000000000, 'application/json', 0, NULL, ?, ?)`,
          [now, now + 100_000],
        );
        assert.equal(opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes,
          createdAtMs: now, retentionExpiresAtMs: now - 1,
        }), false);
        assert.equal(opened.store.getPayloadBlob(tx, hash)?.bytes, undefined);
        assert.equal(opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes, createdAtMs: now,
        }), true);
        assert.deepEqual(opened.store.getPayloadBlob(tx, hash)?.bytes, bytes);
        assert.ok(opened.store.getPayloadBlob(tx, "metadata"));
      });
    } finally {
      opened.database.close();
    }
  });

  test("observation retry and re-import preserve evicted local availability", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "retry.db"), { create: true });
    const now = Date.now();
    const bytes = new TextEncoder().encode("retry");
    const hash = sha("retry");
    const observation = {
      id: "retry", kind: "catalog_fetch", sourceKind: "zen",
      sourceUrl: "https://example.invalid/models", observedAtMs: now,
      acceptedAtMs: now, httpStatus: 304, contentHash: hash, status: "success" as const,
    };
    try {
      opened.database.transaction((tx) => {
        opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes,
          createdAtMs: now, retentionExpiresAtMs: now + 1,
        });
        opened.store.insertObservation(tx, observation);
        const exported = opened.store.exportTables(tx);
        opened.store.evictPayloadBlobs(tx, now + 2);
        assert.deepEqual(opened.store.insertObservation(tx, observation), {
          inserted: false, bound: false,
        });
        opened.store.importTables(tx, exported);
        const row = tx.queryOne(
          "SELECT payload_blob_id, content_hash FROM observation WHERE id = ?", ["retry"], (r) => r,
        );
        assert.equal(row?.["payload_blob_id"], null);
        assert.equal(row?.["content_hash"], hash);
        assert.throws(
          () => opened.store.insertObservation(tx, { ...observation, contentHash: "different" }),
          /different content/,
        );
      });
    } finally {
      opened.database.close();
    }
  });

  test("blob dedupe/hash/oversize, 304 binding, eviction keeps provenance", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    const bytes = new TextEncoder().encode("catalog-bytes");
    const hash = sha("catalog-bytes");
    try {
      const results = opened.database.transaction((tx) => ({
        first: opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes, createdAtMs: FETCHED_AT,
        }),
        dup: opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes, createdAtMs: FETCHED_AT,
        }),
        obsOk: opened.store.insertObservation(tx, {
          id: "obs-1", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models?secret=1",
          observedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT + 1,
          httpStatus: 200, contentHash: hash, status: "success",
        }),
        obs304: opened.store.insertObservation(tx, {
          id: "obs-304", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 2, acceptedAtMs: FETCHED_AT + 3,
          httpStatus: 304, contentHash: hash, status: "success",
        }),
        obs304NoBlob: opened.store.insertObservation(tx, {
          id: "obs-304-empty", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 4, acceptedAtMs: FETCHED_AT + 5,
          httpStatus: 304, status: "success",
        }),
        obs304CrossScope: opened.store.insertObservation(tx, {
          id: "obs-304-cross", kind: "catalog_fetch", sourceKind: "go",
          sourceUrl: "https://example.invalid/other",
          scope: "other-account",
          observedAtMs: FETCHED_AT + 6, acceptedAtMs: FETCHED_AT + 7,
          httpStatus: 304, contentHash: hash, status: "success",
        }),
      }));
      assert.equal(results.first, true);
      assert.equal(results.dup, false);
      assert.deepEqual(results.obsOk, { inserted: true, bound: true });
      assert.deepEqual(results.obs304, { inserted: true, bound: true });
      assert.deepEqual(results.obs304NoBlob, { inserted: true, bound: false });
      // Same hash but another source/URL/scope is not a revalidation.
      assert.deepEqual(results.obs304CrossScope, { inserted: true, bound: false });

      opened.database.transaction((tx) => {
        const rows = tx.query(
          "SELECT id, status, payload_blob_id, source_url FROM observation ORDER BY id",
          [],
          (r) => r,
        );
        const byId = new Map(rows.map((r) => [String(r["id"]), r]));
        // 304 without a validated blob is stored unavailable, never success.
        assert.equal(String(byId.get("obs-304-empty")?.["status"]), "unavailable");
        assert.equal(byId.get("obs-304-empty")?.["payload_blob_id"], null);
        // Query/userinfo secrets never reach storage.
        assert.equal(String(byId.get("obs-1")?.["source_url"]), "https://example.invalid/models");
        assert.throws(
          () => opened.store.insertPayloadBlob(tx, {
            contentHash: "0".repeat(64), mediaType: "application/json",
            bytes, createdAtMs: FETCHED_AT,
          }),
          /content hash does not match/,
        );
        assert.throws(
          () => opened.store.insertPayloadBlob(tx, {
            contentHash: "0".repeat(64), mediaType: "application/json",
            bytes: new Uint8Array(4 * 1024 * 1024 + 1), createdAtMs: FETCHED_AT,
          }),
          /exceeds/,
        );
        assert.throws(
          () => opened.store.insertObservation(tx, {
            id: "obs-missing", kind: "catalog_fetch", sourceKind: "zen",
            sourceUrl: "https://example.invalid/models",
            observedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
            httpStatus: 200, contentHash: "f".repeat(64), status: "success",
          }),
          /not found/,
        );
      });

      // Retention: an already-expired blob is evicted; observation
      // provenance (hash/status row) survives with a null blob ref.
      const secondHash = sha("second");
      opened.database.transaction((tx) => {
        opened.store.insertPayloadBlob(tx, {
          contentHash: secondHash, mediaType: "application/json",
          bytes: new TextEncoder().encode("second"), createdAtMs: FETCHED_AT,
          retentionExpiresAtMs: FETCHED_AT + 1000,
        });
        opened.store.insertObservation(tx, {
          id: "obs-expired", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          httpStatus: 200, contentHash: secondHash, status: "success",
        });
        const evicted = opened.store.evictPayloadBlobs(tx, FETCHED_AT + 1001);
        assert.equal(evicted, 1);
        assert.equal(opened.store.getPayloadBlob(tx, secondHash), undefined);
        assert.ok(opened.store.getPayloadBlob(tx, hash));
        const row = tx.queryOne(
          "SELECT payload_blob_id, content_hash FROM observation WHERE id = 'obs-expired'",
          [],
          (r) => r,
        );
        assert.equal(row?.["payload_blob_id"], null);
        assert.equal(String(row?.["content_hash"]), secondHash);
      });
    } finally {
      opened.database.close();
    }
  });

  test("immutable phase ii records reject same-id different content", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      opened.database.transaction((tx) => {
        const hash = sha("x");
        opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json",
          bytes: new TextEncoder().encode("x"), createdAtMs: FETCHED_AT,
        });
        opened.store.insertObservation(tx, {
          id: "obs-1", kind: "poll", sourceKind: "zen",
          sourceUrl: "https://example.invalid/m",
          observedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          contentHash: hash, status: "success",
        });
        assert.equal(opened.store.insertInterpretation(tx, {
          id: "int-1", observationId: "obs-1", interpreter: "norm-v1",
          interpretedAtMs: FETCHED_AT,
        }), true);
        assert.equal(opened.store.insertInterpretation(tx, {
          id: "int-1", observationId: "obs-1", interpreter: "norm-v1",
          interpretedAtMs: FETCHED_AT,
        }), false);
        assert.throws(() => opened.store.insertInterpretation(tx, {
          id: "int-1", observationId: "obs-1", interpreter: "norm-v2",
          interpretedAtMs: FETCHED_AT,
        }), /different content/);
        assert.throws(() => opened.store.insertInterpretation(tx, {
          id: "int-1", observationId: "obs-1", interpreter: "norm-v1",
          interpretedAtMs: FETCHED_AT, resultJson: '{"notes":"changed"}',
        }), /different content/);
        // Arbitrary nested/unknown JSON never enters the structural columns.
        assert.throws(() => opened.store.insertInterpretation(tx, {
          id: "int-3", observationId: "obs-1", interpreter: "norm-v1",
          interpretedAtMs: FETCHED_AT, resultJson: '{"secret":{"workspace":"/home/x"}}',
        }), /not allowed/);
        assert.throws(() => opened.store.insertInterpretation(tx, {
          id: "int-2", observationId: "obs-missing", interpreter: "norm-v1",
          interpretedAtMs: FETCHED_AT,
        }), /not found/);

        assert.equal(opened.store.insertRuleAssertion(tx, {
          id: "rule-1", category: "price", valueJson: '{"usd":1}',
          recordedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          ruleFormat: "v1", interpreterStamp: "interp-v1",
        }), true);
        assert.throws(() => opened.store.insertRuleAssertion(tx, {
          id: "rule-1", category: "price", valueJson: '{"usd":2}',
          recordedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          ruleFormat: "v1", interpreterStamp: "interp-v1",
        }), /different content/);
        assert.throws(() => opened.store.insertRuleAssertion(tx, {
          id: "rule-1", category: "price", valueJson: '{"usd":1}',
          effectiveFromMs: FETCHED_AT, effectiveToMs: FETCHED_AT + 1000,
          recordedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          ruleFormat: "v1", interpreterStamp: "interp-v1",
        }), /different content/);

        assert.equal(opened.store.insertBoundaryEvidence(tx, {
          id: "ev-1", category: "price", observedBeforeMs: 1, observedAfterMs: 2,
          method: "poll", recordedAtMs: FETCHED_AT,
        }), true);
        assert.throws(() => opened.store.insertBoundaryEvidence(tx, {
          id: "ev-2", category: "price", observedBeforeMs: 3, observedAfterMs: 2,
          method: "poll", recordedAtMs: FETCHED_AT,
        }), /observed_after/);

        assert.equal(opened.store.insertLaunch(tx, {
          id: "launch-1", deviceId: DEVICE, runId: "run-1", anchor: "setup",
          source: "client", launchedAtMs: FETCHED_AT,
        }), true);
        assert.throws(() => opened.store.insertLaunch(tx, {
          id: "launch-2", deviceId: DEVICE, runId: "run-1", anchor: "setup",
          source: "client", launchedAtMs: FETCHED_AT,
        }), /already exists/);
      });
    } finally {
      opened.database.close();
    }
  });

  test("imported blob metadata is not validated payload until bytes arrive", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const hash = sha("meta-bytes");
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO payload_blob(id, content_hash, byte_size, media_type, redacted, data, created_at, retention_expires_at)
           VALUES (?, ?, 10, 'application/json', 0, NULL, ?, ?)`,
          [hash, hash, FETCHED_AT, FETCHED_AT + 1000],
        );
        const unbound = opened.store.insertObservation(tx, {
          id: "obs-meta-304", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          httpStatus: 304, contentHash: hash, status: "success",
        });
        assert.deepEqual(unbound, { inserted: true, bound: false });
        const filled = opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json",
          bytes: new TextEncoder().encode("meta-bytes"), createdAtMs: FETCHED_AT,
        });
        assert.equal(filled, true);
        // A 304 revalidates a prior same-source/URL/scope observation.
        const prior = opened.store.insertObservation(tx, {
          id: "obs-filled-200", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 1, acceptedAtMs: FETCHED_AT + 1,
          httpStatus: 200, contentHash: hash, status: "success",
        });
        assert.deepEqual(prior, { inserted: true, bound: true });
        const bound = opened.store.insertObservation(tx, {
          id: "obs-filled-304", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 2, acceptedAtMs: FETCHED_AT + 2,
          httpStatus: 304, contentHash: hash, status: "success",
        });
        assert.deepEqual(bound, { inserted: true, bound: true });
        // Raw payload bytes in an import envelope are rejected, not dropped.
        assert.throws(() => opened.store.importTables(tx, {
          payload_blob: [{
            id: "raw-1", content_hash: "raw-1", byte_size: 3,
            media_type: "text/plain", redacted: 0, data: "raw",
            created_at: FETCHED_AT, retention_expires_at: null,
          }],
        }), /never imported/);
      });
    } finally {
      opened.database.close();
    }
  });

  test("explicit zero date multiplier survives store/export/import", () => {
    const root = tmpRoot();
    const snapshot: CatalogSnapshot = {
      id: SNAPSHOT_ID,
      sourceKind: "zen",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "zero-factor-hash",
      models: [{
        providerId: "opencode",
        modelId: "zero-factor-model",
        aliases: [],
        rates: [{
          kind: "input" as const, unit: "tokens" as const,
          usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(1_000_000), tierMinContextTokens: 0,
        }],
        timeMultipliers: [],
        dateMultipliers: [{ factorScaled: 0, fromMs: FETCHED_AT }],
      }],
    };
    const a = openSidecar(join(root, "zf-a.db"), { create: true });
    const exported = a.database.transaction((tx) => {
      a.store.saveSnapshot(tx, snapshot);
      return a.store.exportTables(tx);
    });
    a.database.close();
    const b = openSidecar(join(root, "zf-b.db"), { create: true });
    try {
      b.database.transaction((tx) => {
        b.store.importTables(tx, exported);
      });
      const reloaded = b.database.transaction((tx) => b.store.listSnapshots(tx));
      assert.equal(reloaded[0]?.models[0]?.dateMultipliers?.[0]?.factorScaled, 0);
    } finally {
      b.database.close();
    }
  });
});

describe("phase ii fact identity and supersedes", () => {
  test("zero fact is stamped, idempotent, conflict-checked, supersible", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const line: PricedLine = {
        kind: "input", unit: "tokens", count: 100n,
        rateUsdMicrosPerMillionTokens: 0n, tierMinContextTokens: 0,
        factorScaled: 10_000, exactScaledUsd: 0n,
      };
      const linesJson = serializeCostLines({
        completeness: "full", lines: [line], unknownLines: [],
      });
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-1', ?, 'msg-1', 1, 'sess-1', 'assistant', 0, ?, ?, '{}', 'h1', ?)`,
          [DEVICE, FETCHED_AT, FETCHED_AT, FETCHED_AT],
        );
        const inserted = opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test", snapshotId: SNAPSHOT_ID,
          exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
        });
        assert.equal(inserted, true);
        const row = tx.queryOne(
          "SELECT fact_id, idempotency_key FROM msg_cost WHERE revision_id = 'rev-1'",
          [],
          (r) => r,
        );
        const factId = String(row?.["fact_id"]);
        assert.match(factId, /^[0-9a-f]{64}$/);
        assert.match(String(row?.["idempotency_key"]), /^[0-9a-f]{64}$/);
        // Identical re-insert is a no-op. Different content is a NEW fact
        // (fact_id in the PK): Phase iii corrections append instead of
        // colliding, and only the non-superseded head is active.
        assert.equal(opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test", snapshotId: SNAPSHOT_ID,
          exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
        }), false);
        assert.equal(opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test", snapshotId: SNAPSHOT_ID,
          exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
          correctionOpId: "op-0",
        }), true);
        // Supersede with a new snapshot; unknown supersedes target throws.
        assert.throws(() => opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test",
          snapshotId: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"),
          exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
          supersedesFactId: "nope",
        }), /not found/);
        assert.equal(opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test",
          snapshotId: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"),
          exactScaledUsd: 0n, linesJson, pricingBasis: "retroactive_estimate",
          supersedesFactId: factId, correctionOpId: "op-1",
        }), true);
      });
      // Self-contained: lines verify arithmetically without pricing code.
      const parsed = parseCostLinesJson(linesJson, { expectedExactScaledUsd: 0n });
      assert.equal(parsed.lines[0]?.exactScaledUsd, 0n);
      assert.throws(
        () => parseCostLinesJson(linesJson, { expectedExactScaledUsd: 1n }),
        /does not equal|!=/,
      );
    } finally {
      opened.database.close();
    }
  });
});

describe("phase iii supersedes foundation", () => {
  test("superseding facts stay stored, exactly one active, no double count", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const lineOf = (rate: bigint): PricedLine => ({
        kind: "input", unit: "tokens", count: 100n,
        rateUsdMicrosPerMillionTokens: rate, tierMinContextTokens: 0,
        factorScaled: 10_000, exactScaledUsd: rate * 100n * 10_000n,
      });
      const linesA = serializeCostLines({ completeness: "full", lines: [lineOf(1_000_000n)], unknownLines: [] });
      const linesB = serializeCostLines({ completeness: "full", lines: [lineOf(2_000_000n)], unknownLines: [] });
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-2', ?, 'msg-2', 2, 'sess-1', 'assistant', 0, ?, ?, '{}', 'h2', ?)`,
          [DEVICE, FETCHED_AT, FETCHED_AT, FETCHED_AT],
        );
        const insert = (exact: bigint, lines: string, supersedes?: string) =>
          opened.store.insertCostRow(tx, {
            revisionId: "rev-2" as never, normVersion: NORM_GENERATION,
            algoVersion: "pricegen-test", snapshotId: SNAPSHOT_ID,
            exactScaledUsd: exact, linesJson: lines, pricingBasis: "at_time",
            ...(supersedes !== undefined ? { supersedesFactId: supersedes } : {}),
          });
        assert.equal(insert(1_000_000n * 100n * 10_000n, linesA), true);
        const a = opened.store.activeFact(tx, "rev-2", "at_time");
        assert.ok(a);
        assert.equal(insert(2_000_000n * 100n * 10_000n, linesB, a.factId), true);
        const b = opened.store.activeFact(tx, "rev-2", "at_time");
        assert.ok(b);
        assert.notEqual(b.factId, a.factId);
        // Both rows remain (history), but only the head is active.
        const stored = tx.queryOne("SELECT COUNT(*) AS c FROM msg_cost WHERE revision_id = 'rev-2'", [], (r) => r);
        assert.equal(Number(stored?.["c"]), 2);
        const facts = opened.store.listPricedFacts(tx);
        const forRevision = facts.filter((f) => f.revisionId === "rev-2");
        assert.equal(forRevision.length, 1);
        assert.equal(forRevision[0]?.completeness, "full");
        if (forRevision[0]?.completeness === "full") {
          assert.equal(forRevision[0].exactScaledUsd, 2_000_000n * 100n * 10_000n);
        }
        // Identical attempt retry is a no-op; a distinct reason appends.
        const attempt = {
          revisionId: "rev-2" as never, normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test", pricingBasis: "at_time",
          reason: "unknown_token_semantics" as const,
        };
        assert.equal(opened.store.insertPricingAttempt(tx, attempt), true);
        assert.equal(opened.store.insertPricingAttempt(tx, attempt), false);
        assert.equal(opened.store.insertPricingAttempt(tx, { ...attempt, reason: "unknown_model" }), true);
        const attempts = tx.queryOne("SELECT COUNT(*) AS c FROM pricing_attempt WHERE revision_id = 'rev-2'", [], (r) => r);
        assert.equal(Number(attempts?.["c"]), 2);
        // A second head with no supersedes link is a broken chain:
        // reported as a conflict, never silently picked by rowid.
        assert.equal(insert(3_000_000n * 100n * 10_000n, serializeCostLines({
          completeness: "full", lines: [lineOf(3_000_000n)], unknownLines: [],
        })), true);
        assert.throws(
          () => opened.store.activeFact(tx, "rev-2", "at_time"),
          /conflicting active facts/,
        );
      });
    } finally {
      opened.database.close();
    }
  });
});

describe("phase ii x0 round-trip and open shape gate", () => {
  test("normalize -> price zero -> store -> export/import -> compare", () => {
    const root = tmpRoot();
    const payload = {
      data: [
        {
          id: "free-model",
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
        },
        {
          id: "char-model",
          cost: {
            text: {
              input: { unit: "character", price: 1 },
              output: { price: 0 },
            },
          },
        },
      ],
    };
    const snapshot = parseOpenAiCatalog({
      payload, sourceKind: "zen", providerId: "opencode",
      sourceUrl: "https://example.invalid/models", fetchedAtMs: FETCHED_AT,
      contentHash: "rt-hash", snapshotId: SNAPSHOT_ID,
    });
    const options = { reasoningUsesOutputRate: false };
    const free = priceMessage({
      counts: [tokenCount("input", "tokens", 1000)],
      timestampMs: FETCHED_AT, providerId: "opencode", modelId: "free-model",
      snapshots: [snapshot], options,
    });
    assert.equal(free.status, "priced");
    if (free.status === "priced") assert.equal(free.exactScaledUsd, 0n);
    // Missing dimension never becomes known zero.
    const charAsTokens = priceMessage({
      counts: [tokenCount("input", "tokens", 1000)],
      timestampMs: FETCHED_AT, providerId: "opencode", modelId: "char-model",
      snapshots: [snapshot], options,
    });
    assert.equal(charAsTokens.status, "unknown");

    const a = openSidecar(join(root, "a.db"), { create: true });
    const exported = a.database.transaction((tx) => {
      a.store.saveSnapshot(tx, snapshot);
      return a.store.exportTables(tx);
    });
    a.database.close();
    // Blob bytes are never in the export surface.
    assert.deepEqual(exported["payload_blob"], []);
    const b = openSidecar(join(root, "b.db"), { create: true });
    try {
      b.database.transaction((tx) => {
        b.store.importTables(tx, exported);
      });
      const reloaded = b.database.transaction((tx) => b.store.listSnapshots(tx));
      assert.equal(reloaded.length, 1);
      const charRate = reloaded[0]?.models
        .find((m) => m.modelId === "char-model")
        ?.rates.find((r) => r.kind === "input");
      assert.equal(charRate?.unit, "character");
      const freeAgain = priceMessage({
        counts: [tokenCount("input", "tokens", 1000)],
        timestampMs: FETCHED_AT, providerId: "opencode", modelId: "free-model",
        snapshots: reloaded, options,
      });
      assert.equal(freeAgain.status, "priced");
      if (freeAgain.status === "priced") assert.equal(freeAgain.exactScaledUsd, 0n);
    } finally {
      b.database.close();
    }
  });

  test("open refuses a sidecar whose actual shape drifted from current DDL", () => {
    const root = tmpRoot();
    const path = join(root, "drift.db");
    const opened = openSidecar(path, { create: true });
    opened.database.close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE launch");
    raw.close();
    assert.throws(() => openSidecar(path, { create: false }), /incompatible shape.*launch/);

    const metaOnly = join(root, "meta-only.db");
    const raw2 = new DatabaseSync(metaOnly);
    raw2.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    raw2.prepare("INSERT INTO meta(key, value) VALUES ('layout', 'current')").run();
    raw2.close();
    assert.throws(() => openSidecar(metaOnly, { create: false }), /incompatible shape/);
  });

  test("session evidence extractor is structural-only", () => {
    const evidence = extractSessionEvidence({
      type: "assistant",
      dataJson: JSON.stringify({
        error: { type: "provider.quota", status: 429 },
        time: { created: FETCHED_AT, completed: FETCHED_AT + 5 },
      }),
      timeCreatedMs: FETCHED_AT,
      timeUpdatedMs: FETCHED_AT + 5,
    });
    assert.equal(evidence?.errorType, "provider.quota");
    assert.equal(evidence?.errorStatus, 429);
    assert.equal(evidence?.completedAtMs, FETCHED_AT + 5);
    // Free text mentioning 429/quota is not structural evidence.
    const noise = extractSessionEvidence({
      type: "assistant",
      dataJson: JSON.stringify({ text: "got 429 provider.quota FreeLimitGoActiveError" }),
      timeCreatedMs: FETCHED_AT,
      timeUpdatedMs: FETCHED_AT,
    });
    assert.equal(noise?.errorStatus, undefined);
    assert.equal(noise?.errorType, undefined);
    const switched = extractSessionEvidence({
      type: "model-switched",
      dataJson: JSON.stringify({ model: "m2", previous: "m1" }),
      timeCreatedMs: FETCHED_AT,
      timeUpdatedMs: FETCHED_AT,
    });
    assert.equal(switched?.modelId, "m2");
    assert.equal(switched?.previousModelId, "m1");
  });
});
