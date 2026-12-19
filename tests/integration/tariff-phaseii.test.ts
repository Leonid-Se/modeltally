import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { asDeviceId, asUlid, createUlid, type EntityId } from "../../src/domain/identity.js";
import { tokenCount } from "../../src/domain/tokens.js";
import { listPriceUsdMicrosPerMillionTokens } from "../../src/domain/money.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import { openSidecar, SIDECAR_SCHEMA_DDL } from "../../src/adapters/sidecar/sidecar.js";
import { parseOpenAiCatalog } from "../../src/adapters/catalog/normalize.js";
import {
  parseCostLinesJson,
  priceMessage,
  serializeCostLines,
  PRICE_GENERATION,
  type PricedLine,
} from "../../src/core/pricing.js";
import { NORM_GENERATION } from "../../src/core/token-shape-go.js";
import { extractSessionEvidence, type RuleAssertionInput } from "../../src/core/observations.js";
import { runPricing } from "../../src/core/pricing-run.js";
import { rawDataCutoffMs } from "../../src/core/ingest.js";
import {
  resolveTariffRuleFactorAt,
  validateImportedTariffRule,
  TARIFF_RULE_FORMAT,
} from "../../src/core/tariff-rules.js";
import { buildTariffReport } from "../../src/core/tariff-report.js";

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

  test("snapshot counts exclude archived snapshots like the list", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "snapshot-counts.db"), { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, {
          id: SNAPSHOT_ID, sourceKind: "zen", sourceUrl: "https://example.invalid/models",
          fetchedAtMs: FETCHED_AT, contentHash: "snap-1",
          models: [{
            providerId: "opencode", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
          }],
        });
        assert.equal(opened.store.countSnapshots(tx), 1);
        opened.store.setMetaValue(tx, `snapshot_archive:${SNAPSHOT_ID}`, "1");
        assert.equal(opened.store.countSnapshots(tx), 0);
        assert.equal(opened.store.countStaleSnapshots(tx, FETCHED_AT + 1), 0);
        assert.equal(opened.store.listSnapshots(tx).length, 0);
        assert.equal(opened.store.listArchivedSnapshots(tx).length, 1);
      });
    } finally {
      opened.database.close();
    }
  });

  test("raw-data cutoff clamps a very long retention to zero", () => {
    const now = Date.UTC(2026, 5, 1);
    assert.equal(rawDataCutoffMs(1, now), now - 86_400_000);
    assert.equal(rawDataCutoffMs(30_000, now), 0);
  });

  test("raw-data retention trims only old revisions with a current norm", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "raw-retention.db"), { create: true });
    try {
      const old = FETCHED_AT - 1000;
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-1', ?, 'msg-1', 1, 'sess-1', 'assistant', 0, ?, ?, '{"raw":1}', 'h1', ?)`,
          [DEVICE, old, old, old],
        );
        tx.execute(
          `INSERT INTO revision_norm(revision_id, norm_version, norm_status, created_at)
           VALUES ('rev-1', ?, 'ok', ?)`,
          [NORM_GENERATION, old],
        );
        // Old revision without a current norm: raw must survive for renorm.
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-2', ?, 'msg-2', 2, 'sess-1', 'assistant', 0, ?, ?, '{"raw":2}', 'h2', ?)`,
          [DEVICE, old, old, old],
        );
        // Recent revision with a current norm: not old enough.
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-3', ?, 'msg-3', 3, 'sess-1', 'assistant', 0, ?, ?, '{"raw":3}', 'h3', ?)`,
          [DEVICE, FETCHED_AT, FETCHED_AT, FETCHED_AT],
        );
        tx.execute(
          `INSERT INTO revision_norm(revision_id, norm_version, norm_status, created_at)
           VALUES ('rev-3', ?, 'ok', ?)`,
          [NORM_GENERATION, FETCHED_AT],
        );
        // Old revision whose norm FAILED: raw must survive for a retry.
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-4', ?, 'msg-4', 4, 'sess-1', 'assistant', 0, ?, ?, '{"raw":4}', 'h4', ?)`,
          [DEVICE, old, old, old],
        );
        tx.execute(
          `INSERT INTO revision_norm(revision_id, norm_version, norm_status, created_at)
           VALUES ('rev-4', ?, 'error', ?)`,
          [NORM_GENERATION, old],
        );
      });
      const evicted = opened.database.transaction((tx) => opened.store.evictRawData(tx, FETCHED_AT - 500));
      assert.equal(evicted, 1);
      const raws = opened.database.transaction((tx) =>
        tx.query("SELECT revision_id, raw_data FROM src_message_revision ORDER BY revision_id",
          [], (r) => [String(r["revision_id"]), String(r["raw_data"])]),
      );
      assert.deepEqual(raws, [
        ["rev-1", ""],
        ["rev-2", "{\"raw\":2}"],
        ["rev-3", "{\"raw\":3}"],
        ["rev-4", "{\"raw\":4}"],
      ]);
      // A very long retention clamps to cutoff 0: accepted, evicts nothing.
      assert.equal(opened.database.transaction((tx) => opened.store.evictRawData(tx, 0)), 0);
    } finally {
      opened.database.close();
    }
  });

  test("opening for write sweeps expired payload blobs", async () => {
    const root = tmpRoot();
    const path = join(root, "sweep.db");
    const first = openSidecar(path, { create: true, retention: { ttlMs: 1 } });
    try {
      first.database.transaction((tx) => first.store.insertPayloadBlob(tx, {
        contentHash: sha("sweep"), mediaType: "application/json",
        bytes: new TextEncoder().encode("sweep"), createdAtMs: Date.now(),
      }));
    } finally {
      first.database.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    // create:false is still a write-open (the observer's path).
    const second = openSidecar(path, { create: false, retention: { ttlMs: 1 } });
    try {
      assert.equal(second.database.transaction((tx) =>
        tx.queryOne("SELECT COUNT(*) AS c FROM payload_blob", [], (r) => Number(r["c"]))), 0);
    } finally {
      second.database.close();
    }
  });

  test("observer attempt markers stay bounded and delete-all clears them", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "observer-meta.db"), { create: true });
    try {
      opened.database.transaction((tx) => {
        const lease = opened.store.observerLease(tx, { owner: "owner", nowMs: 1000, ttlMs: 1_000_000 });
        assert.ok(lease);
        for (let i = 0; i < 300; i++) {
          opened.store.observerCommitAttempt(tx, {
            attemptId: `attempt-${String(i).padStart(4, "0")}`,
            fence: lease.fence,
            nowMs: 1000 + i,
            state: "committed",
          });
        }
        const kept = Number(tx.queryOne(
          "SELECT COUNT(*) AS c FROM meta WHERE key LIKE 'observer_attempt:%'", [], (r) => r["c"]));
        assert.ok(kept <= 256, String(kept));
      });
      opened.database.transaction((tx) => opened.store.deleteAllData(tx));
      const left = opened.database.transaction((tx) => Number(tx.queryOne(
        `SELECT COUNT(*) AS c FROM meta WHERE key LIKE 'observer_attempt:%'
           OR key LIKE 'observer_lease%' OR key = 'observer_fence'`, [], (r) => r["c"])));
      assert.equal(left, 0);
    } finally {
      opened.database.close();
    }
  });

  test("owner retention limits override the core defaults", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "retention-config.db"), {
      create: true,
      retention: { maxBlobBytes: 4, ttlMs: 1000, budgetBytes: 4 },
    });
    try {
      const now = Date.now();
      const first = sha("abcd");
      const second = sha("efgh");
      opened.database.transaction((tx) => {
        assert.throws(() => opened.store.insertPayloadBlob(tx, {
          contentHash: sha("abcde"), mediaType: "application/json",
          bytes: new TextEncoder().encode("abcde"), createdAtMs: now,
        }), /exceeds 4 bytes/);
        assert.equal(opened.store.insertPayloadBlob(tx, {
          contentHash: first, mediaType: "application/json",
          bytes: new TextEncoder().encode("abcd"), createdAtMs: now,
        }), true);
        const row = tx.queryOne("SELECT retention_expires_at FROM payload_blob WHERE id = ?",
          [first], (r) => r);
        assert.equal(Number(row?.["retention_expires_at"]), now + 1000);
        assert.equal(opened.store.insertPayloadBlob(tx, {
          contentHash: second, mediaType: "application/json",
          bytes: new TextEncoder().encode("efgh"), createdAtMs: now + 1,
        }), true);
        // The 4-byte budget evicts the oldest blob, not the new one.
        const ids = tx.query("SELECT id FROM payload_blob ORDER BY id", [], (r) => String(r["id"]));
        assert.deepEqual(ids, [second]);
      });
      assert.throws(() => openSidecar(join(root, "bad-retention.db"), {
        create: true, retention: { ttlMs: -1 },
      }), /retention/);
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
      provenanceJson: '{"etag":"\\"retry\\""}',
    };
    try {
      opened.database.transaction((tx) => {
        opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes,
          createdAtMs: now, retentionExpiresAtMs: now + 1,
        });
        opened.store.insertObservation(tx, { ...observation, id: "original", httpStatus: 200 });
        assert.deepEqual(opened.store.insertObservation(tx, observation), { inserted: true, bound: true });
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

  test("304 cannot combine validator records or use an imported observation", () => {
    const root = tmpRoot();
    const source = openSidecar(join(root, "validators.db"), { create: true });
    const target = openSidecar(join(root, "imported-validators.db"), { create: true });
    const blob = {
      contentHash: sha("validator-test"), bytes: new TextEncoder().encode("validator-test"),
      mediaType: "application/json", createdAtMs: FETCHED_AT,
    };
    const base = {
      kind: "catalog_fetch", sourceKind: "zen", sourceUrl: "https://example.invalid/models",
      status: "success" as const, contentHash: blob.contentHash,
    };
    const observe = (id: string, httpStatus: number, at: number, provenance: object) => ({
      ...base, id, httpStatus, observedAtMs: FETCHED_AT + at, acceptedAtMs: FETCHED_AT + at,
      provenanceJson: JSON.stringify(provenance),
    });
    const etag = { etag: '"catalog"' };
    const lastModified = { lastModified: "2026-01-01T00:00:00Z" };
    try {
      const archive = source.database.transaction((tx) => {
        source.store.insertPayloadBlob(tx, blob);
        source.store.insertObservation(tx, observe("etag", 200, 1, etag));
        source.store.insertObservation(tx, observe("last-modified", 200, 2, lastModified));
        const mixed = source.store.insertObservation(tx,
          observe("mixed", 304, 3, { ...etag, ...lastModified }));
        assert.equal(mixed.bound, false);
        return source.store.exportTables(tx);
      });
      target.database.transaction((tx) => {
        target.store.insertPayloadBlob(tx, blob);
        target.store.importTables(tx, archive);
        assert.equal(target.store.insertObservation(tx, observe("import-only", 304, 4, etag)).bound, false);
        target.store.insertObservation(tx, observe("local", 200, 5, { ...etag, ...lastModified }));
        assert.equal(target.store.insertObservation(tx,
          observe("local-304", 304, 6, { ...etag, ...lastModified })).bound, true);
      });
    } finally {
      source.database.close();
      target.database.close();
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
          provenanceJson: JSON.stringify({ etag: '"catalog-v1"' }),
        }),
        obs304: opened.store.insertObservation(tx, {
          id: "obs-304", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 2, acceptedAtMs: FETCHED_AT + 3,
          httpStatus: 304, contentHash: hash, status: "success",
          provenanceJson: JSON.stringify({ etag: '"catalog-v1"' }),
        }),
        obs304WrongEtag: opened.store.insertObservation(tx, {
          id: "obs-304-wrong-etag", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 8, acceptedAtMs: FETCHED_AT + 9,
          httpStatus: 304, contentHash: hash, status: "success",
          provenanceJson: JSON.stringify({ etag: '"catalog-v2"' }),
        }),
        obs304NoValidator: opened.store.insertObservation(tx, {
          id: "obs-304-no-validator", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 10, acceptedAtMs: FETCHED_AT + 11,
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
      assert.deepEqual(results.obs304WrongEtag, { inserted: true, bound: false });
      assert.deepEqual(results.obs304NoValidator, { inserted: true, bound: false });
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
          provenanceJson: JSON.stringify({ etag: '"meta-v1"' }),
        });
        assert.deepEqual(prior, { inserted: true, bound: true });
        const bound = opened.store.insertObservation(tx, {
          id: "obs-filled-304", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 2, acceptedAtMs: FETCHED_AT + 2,
          httpStatus: 304, contentHash: hash, status: "success",
          provenanceJson: JSON.stringify({ etag: '"meta-v1"' }),
        });
        assert.deepEqual(bound, { inserted: true, bound: true });
        // A matching validator is required; absent provenance does not bind.
        const unvalidated = opened.store.insertObservation(tx, {
          id: "obs-filled-304-no-etag", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT + 3, acceptedAtMs: FETCHED_AT + 3,
          httpStatus: 304, contentHash: hash, status: "success",
        });
        assert.deepEqual(unvalidated, { inserted: true, bound: false });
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
        b.store.importTables(tx, {
          ...exported,
          price_snapshot: (exported["price_snapshot"] as Record<string, unknown>[]).map((row) => ({ ...row, trusted: true })),
          meta: [{ key: `snapshot_archive:${SNAPSHOT_ID}`, value: null }],
        });
      });
      assert.equal(b.database.transaction((tx) => b.store.listSnapshots(tx)).length, 0);
      assert.equal(b.database.transaction((tx) => b.store.listLatestSnapshots(tx)).length, 0);
      const beforeTrust = priceMessage({
        counts: [tokenCount("input", "tokens", 1000)],
        timestampMs: FETCHED_AT, providerId: "opencode", modelId: "zero-factor-model",
        snapshots: b.database.transaction((tx) => b.store.listSnapshots(tx)),
        options: { reasoningUsesOutputRate: false },
      });
      assert.equal(beforeTrust.status, "unknown");
      assert.equal(b.database.transaction((tx) => b.store.listArchivedSnapshots(tx)).length, 1);
      const report = JSON.parse(execFileSync(process.execPath, [
        join(process.cwd(), "dist", "src", "cli", "main.js"), "catalog", "trust",
        "--snapshot", SNAPSHOT_ID, "--sidecar", join(root, "zf-b.db"), "--db", join(root, "absent.db"),
      ], { encoding: "utf8" })) as { activated: { id: string } };
      assert.equal(report.activated.id, SNAPSHOT_ID);
      const roundTrip = b.database.transaction((tx) => {
        b.store.importTables(tx, exported);
        assert.equal(b.store.listArchivedSnapshots(tx).length, 0);
        assert.equal(b.store.exportTables(tx)["price_rate"]?.length, exported["price_rate"]?.length);
        return b.store.exportTables(tx);
      });
      const c = openSidecar(join(root, "zf-c.db"), { create: true });
      try {
        c.database.transaction((tx) => {
          c.store.importTables(tx, roundTrip);
          assert.equal(c.store.listSnapshots(tx).length, 0);
          assert.equal(c.store.listArchivedSnapshots(tx).length, 1);
        });
      } finally {
        c.database.close();
      }
      const reloaded = b.database.transaction((tx) => b.store.listSnapshots(tx));
      assert.equal(reloaded[0]?.models[0]?.dateMultipliers?.[0]?.factorScaled, 0);
    } finally {
      b.database.close();
    }
  });

  test("foreign match cannot change local dates or add snapshot children", () => {
    const root = tmpRoot();
    const a = openSidecar(join(root, "match.db"), { create: true });
    const snapshot = parseOpenAiCatalog({
      payload: { data: [{ id: "local", cost: { text: { input: { price: 1 } } } }] },
      sourceKind: "zen", providerId: "opencode", sourceUrl: "https://example.invalid",
      fetchedAtMs: FETCHED_AT, contentHash: "same", snapshotId: SNAPSHOT_ID,
    });
    try {
      a.database.transaction((tx) => {
        a.store.saveSnapshot(tx, snapshot);
        const payload = a.store.exportTables(tx);
        const rows = payload["price_snapshot"] as Record<string, unknown>[];
        const rates = payload["price_rate"] as Record<string, unknown>[];
        const forged = {
          ...payload,
          price_snapshot: rows.map((r) => ({ ...r, fetched_at: 1, last_seen_at: FETCHED_AT + 9999 })),
          price_rate: [...rates, { ...rates[0], model_id: "injected" }],
          model_alias: [{ snapshot_id: SNAPSHOT_ID, provider_id: "opencode", owner_model_id: "injected", alias: "a", canonical_model_id: "injected" }],
          go_monthly_usage: [{ snapshot_id: SNAPSHOT_ID }],
          peak_multiplier: [{ snapshot_id: SNAPSHOT_ID }],
          model_privacy: [{ snapshot_id: SNAPSHOT_ID }],
        };
        const counts = a.store.importTables(tx, forged);
        assert.equal(counts["price_rate_dropped_existing_snapshot"], rates.length + 1);
        for (const table of ["model_alias", "go_monthly_usage", "peak_multiplier", "model_privacy"]) {
          assert.equal(counts[`${table}_dropped_existing_snapshot`], 1);
        }
        const after = a.store.listSnapshots(tx)[0]!;
        assert.equal(after.fetchedAtMs, FETCHED_AT);
        assert.equal(after.lastSeenAtMs, FETCHED_AT);
        assert.equal(after.models.some((m) => m.modelId === "injected"), false);
      });
    } finally {
      a.database.close();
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
           exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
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

describe("import boundary validation", () => {
  test("malformed time/privacy/peak values are rejected, not coerced", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      opened.database.transaction((tx) => {
        assert.throws(() => opened.store.importTables(tx, {
          price_snapshot: [{
            id: "snap-bad", source_kind: "go", source_url: "x",
            fetched_at: "abc", last_seen_at: "abc", content_hash: "h-bad",
          }],
        }), /must be an integer/);
        for (const [id, bad] of [["snap-neg", -1], ["snap-big", Number.MAX_SAFE_INTEGER + 1]] as const) {
          assert.throws(() => opened.store.importTables(tx, {
            price_snapshot: [{
              id, source_kind: "go", source_url: "x",
              fetched_at: bad, last_seen_at: bad, content_hash: `h-${id}`,
            }],
          }), /fetched_at/);
        }
        assert.throws(() => opened.store.importTables(tx, {
          price_snapshot: [{
            id: "snap-p", source_kind: "go", source_url: "x",
            fetched_at: FETCHED_AT, last_seen_at: FETCHED_AT, content_hash: "h-p",
          }],
          model_privacy: [{
            snapshot_id: "snap-p", provider_id: "opencode-go", model_id: "m",
            training: 2, zdr: 1, limited_regions: null,
          }],
        }), /model_privacy\.training/);
        assert.throws(() => opened.store.importTables(tx, {
          price_snapshot: [{
            id: "snap-q", source_kind: "go", source_url: "x",
            fetched_at: FETCHED_AT, last_seen_at: FETCHED_AT, content_hash: "h-q",
          }],
          peak_multiplier: [{
            snapshot_id: "snap-q", provider_id: "p", model_id: "m",
            factor_scaled: 10_000, utc_days: "1", utc_windows: "not-json",
            rule_kind: "time", date_from: 0,
          }],
        }), /utc_windows/);
      });
    } finally {
      opened.database.close();
    }
  });

  test("a non-PK unique collision is a conflict, never a silent drop", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      opened.database.transaction((tx) => {
        assert.throws(() => opened.store.importTables(tx, {
          src_message_revision: [{
            revision_id: "rev-imp", device_id: DEVICE, message_id: "msg-imp",
            src_rowid: 1, session_id: "s", source_type: "assistant", seq: 0,
            time_created: FETCHED_AT, time_updated: FETCHED_AT,
            raw_data: "", raw_hash: "h-imp", created_at: FETCHED_AT,
          }],
          msg_cost: [
            {
              revision_id: "rev-imp", norm_version: "n", algo_version: "pricegen-test",
              snapshot_id: "", pricing_basis: "at_time", exact_scaled_usd: "1",
              priced_at: FETCHED_AT, accepted_at: FETCHED_AT, fact_id: "deadbeef",
            },
            {
              revision_id: "rev-imp", norm_version: "n", algo_version: "pricegen-test",
              snapshot_id: "", pricing_basis: "retroactive_estimate", exact_scaled_usd: "2",
              priced_at: FETCHED_AT, accepted_at: FETCHED_AT, fact_id: "deadbeef",
            },
          ],
        }), /conflicting msg_cost row on UNIQUE/);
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
        b.store.trustSnapshot(tx, SNAPSHOT_ID);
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

    const badClockPath = join(root, "bad-clock.db");
    const badClock = new DatabaseSync(badClockPath);
    badClock.exec(SIDECAR_SCHEMA_DDL.replace(
      "CHECK(typeof(accepted_at) = 'integer' AND accepted_at BETWEEN 0 AND 9007199254740991)", "",
    ));
    badClock.prepare("INSERT INTO meta(key, value) VALUES ('layout', 'current')").run();
    badClock.close();
    assert.throws(() => openSidecar(badClockPath, { create: false }), /accepted_at integer range/);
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

describe("phase ii explicit zero multiplier end-to-end", () => {
  test("normalize -> price -> store lines -> parse accepts explicit zero factor", () => {
    const snapshot = parseOpenAiCatalog({
      payload: {
        data: [{
          id: "free-window-model",
          cost: {
            text: { input: { price: 1 }, output: { price: 2 } },
            multipliers: [{
              when: { date: { gte: "2026-01-01T00:00:00Z" } },
              factor: 0,
            }],
          },
        }],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "zero-factor-normalized",
      snapshotId: SNAPSHOT_ID,
    });
    const model = snapshot.models[0];
    assert.deepEqual(model?.dateMultipliers, [{ factorScaled: 0, fromMs: FETCHED_AT }]);
    const result = priceMessage({
      counts: [tokenCount("input", "tokens", 1000)],
      timestampMs: FETCHED_AT,
      providerId: "opencode",
      modelId: "free-window-model",
      snapshots: [snapshot],
      options: { reasoningUsesOutputRate: false },
    });
    assert.equal(result.status, "priced");
    if (result.status !== "priced") return;
    assert.equal(result.lines[0]?.factorScaled, 0);
    assert.equal(result.exactScaledUsd, 0n);
    const linesJson = serializeCostLines({
      completeness: "full", lines: result.lines, unknownLines: [],
    });
    const parsed = parseCostLinesJson(linesJson, { expectedExactScaledUsd: 0n });
    assert.equal(parsed.lines[0]?.factorScaled, 0);
    assert.equal(parsed.lines[0]?.exactScaledUsd, 0n);
  });

  test("explicit zero time multiplier survives normalization", () => {
    const snapshot = parseOpenAiCatalog({
      payload: {
        data: [{
          id: "free-daytime-model",
          cost: {
            text: { input: { price: 1 }, output: { price: 2 } },
            multipliers: [{
              when: {
                utc_days: { in: ["thu"] },
                all: [
                  { utc_hours: { gte: "00:00" } },
                  { utc_hours: { lt: "23:59" } },
                ],
              },
              factor: 0,
            }],
          },
        }],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "zero-time-factor-normalized",
      snapshotId: SNAPSHOT_ID,
    });
    assert.equal(snapshot.models[0]?.timeMultipliers[0]?.factorScaled, 0);
  });

  test("negative and tiny positive factors cannot become zero rules", () => {
    const snapshot = parseOpenAiCatalog({
      payload: {
        data: [{
          id: "no-zero-rules",
          cost: {
            text: { input: { price: 1 }, output: { price: 2 } },
            multipliers: [
              { when: { date: { gte: "2026-01-01T00:00:00Z" } }, factor: -1 },
              { when: { date: { gte: "2026-01-02T00:00:00Z" } }, factor: 0.00001 },
            ],
          },
        }],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "no-zero-rules",
      snapshotId: SNAPSHOT_ID,
    });
    assert.equal(snapshot.models[0]?.dateMultipliers, undefined);
  });
});

describe("phase iii dated rules, retraction and separate acceptedAt", () => {
  function pricedModelSnapshot(contentHash: string, fetchedAtMs: number, includeModel: boolean): CatalogSnapshot {
    return {
      id: asUlid(contentHash === "snap-1" ? "01ARZ3NDEKTSV4RRFFQ69G5FAV" : "01ARZ3NDEKTSV4RRFFQ69G5FWV"),
      sourceKind: "zen",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs,
      contentHash,
      models: includeModel ? [{
        providerId: "opencode",
        modelId: "m1",
        aliases: [],
        rates: [{
          kind: "input" as const,
          unit: "tokens" as const,
          usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(1_000_000),
          tierMinContextTokens: 0,
        }],
        timeMultipliers: [],
      }] : [],
    };
  }

  function seedRevision(opened: ReturnType<typeof openSidecar>): void {
    opened.database.transaction((tx) => {
      tx.execute(
        `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
           session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
           raw_data, raw_hash, created_at)
         VALUES ('rev-1', ?, 'msg-1', 1, 'sess-1', 'assistant', 0, ?, ?, 'opencode', 'm1',
           '{}', 'h1', ?)`,
        [DEVICE, FETCHED_AT, FETCHED_AT, FETCHED_AT],
      );
      tx.execute(
        `INSERT INTO revision_norm(revision_id, norm_version, norm_status, created_at)
         VALUES ('rev-1', ?, 'ok', ?)`,
        [NORM_GENERATION, FETCHED_AT],
      );
      tx.execute(
        `INSERT INTO token_count(revision_id, norm_version, kind, unit, count)
         VALUES ('rev-1', ?, 'input', 'tokens', 1000)`,
        [NORM_GENERATION],
      );
    });
  }

  function rule(id: string, factorScaled: number, overrides?: Partial<RuleAssertionInput>): RuleAssertionInput {
    return {
      id,
      category: "multiplier",
      scopeJson: JSON.stringify({ providerId: "opencode", modelId: "m1" }),
      valueJson: JSON.stringify({ factorScaled }),
      effectiveFromMs: FETCHED_AT,
      recordedAtMs: FETCHED_AT,
      acceptedAtMs: FETCHED_AT,
      ruleFormat: TARIFF_RULE_FORMAT,
      interpreterStamp: "test-v1",
      ...overrides,
    };
  }

  test("rule corrections affect only overlapping windows and cyclic graphs stay unknown", () => {
    const resolve = (rules: RuleAssertionInput[], atMs = FETCHED_AT) => resolveTariffRuleFactorAt({
      rules, atMs, providerId: "opencode", modelId: "m1", sourceKind: "zen",
    });
    const original = rule("base", 10_000);
    const correction = rule("new", 0, {
      supersedes: original.id, effectiveFromMs: FETCHED_AT + 1, effectiveToMs: FETCHED_AT + 2,
    });
    const unsupported = rule("future", 0, {
      ruleFormat: "future-format", valueJson: "{", effectiveFromMs: FETCHED_AT + 3,
    });
    assert.deepEqual(resolve([original, correction, unsupported]),
      { status: "resolved", factorScaled: 10_000, ruleId: "base", factorRuleId: "base" });
    assert.deepEqual(resolve([original, correction], FETCHED_AT + 1),
      { status: "resolved", factorScaled: 0, ruleId: "new", factorRuleId: "new" });
    assert.deepEqual(resolve([original, correction], FETCHED_AT + 2),
      { status: "resolved", factorScaled: 10_000, ruleId: "base", factorRuleId: "base" });
    assert.deepEqual(resolve([
      { ...original, supersedes: correction.id },
      { ...correction, effectiveFromMs: FETCHED_AT },
    ]), { status: "unknown", reason: "invalid_rule_graph" });
  });

  test("predicate identity cannot be spoofed, dangling supersedes is invalid, scan is bounded", () => {
    const resolve = (rules: RuleAssertionInput[], extra?: { predicateInputs?: Record<string, string> }) =>
      resolveTariffRuleFactorAt({
        rules, atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
        ...(extra?.predicateInputs !== undefined ? { predicateInputs: extra.predicateInputs } : {}),
      });
    const spoof = rule("spoof", 10_000, {
      valueJson: JSON.stringify({
        factorScaled: 10_000,
        when: { op: "eq", field: "providerId", value: "evil" },
      }),
    });
    // The canonical provider wins over a caller-supplied predicate input.
    assert.equal(resolve([spoof], { predicateInputs: { providerId: "evil" } }).status, "none");
    assert.deepEqual(resolve([rule("a", 10_000, { supersedes: "missing" })]),
      { status: "unknown", reason: "invalid_rule_graph" });
    const many = Array.from({ length: 10_001 }, (_, i) =>
      rule(`r-${i}`, 10_000, { scopeJson: '{"modelId":"other"}' }));
    assert.deepEqual(resolve(many), { status: "unknown", reason: "rule_limit" });
  });

  test("rule limit is scoped and agreeing rules retain bounded provenance", () => {
    const irrelevant = Array.from({ length: 2050 }, (_, i) =>
      rule(`other-${i}`, 0, { scopeJson: '{"modelId":"another-model"}' }));
    const matching = ["a", "b", "c"].map((id) => rule(id.repeat(2000), 0));
    const resolve = (rules: RuleAssertionInput[]) => resolveTariffRuleFactorAt({
      rules, atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
    });
    assert.deepEqual(resolve([...irrelevant, ...matching]), {
      status: "resolved", factorScaled: 0, ruleId: matching[0]?.id, factorRuleId: matching[0]?.id,
    });
    assert.deepEqual(resolve(irrelevant.map((row) => ({ ...row, scopeJson: "{}" }))),
      { status: "unknown", reason: "rule_limit" });
  });

  test("import archives active tariff rules without executing them", () => {
    const root = tmpRoot();
    const source = openSidecar(join(root, "rule-source.db"), { create: true });
    const target = openSidecar(join(root, "rule-target.db"), { create: true });
    try {
      const envelope = source.database.transaction((tx) => {
        source.store.insertRuleAssertion(tx, rule("free", 0, { scopeJson: "{}" }));
        source.store.insertRuleAssertion(tx, rule("inactive", 0, { status: "inactive" }));
        return source.store.exportTables(tx);
      });
      target.database.transaction((tx) => {
        target.store.importTables(tx, envelope);
        target.store.importTables(tx, envelope);
        const rules = target.store.listRuleAssertions(tx);
        assert.deepEqual(rules.map(({ id, status }) => [id, status]),
          [["free", "imported_unverified"], ["inactive", "inactive"]]);
        assert.deepEqual(resolveTariffRuleFactorAt({
          rules, atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
        }), { status: "none" });
      });
      assert.throws(() => target.database.transaction((tx) => target.store.importTables(tx, {
        ...envelope,
        rule_assertion: (envelope["rule_assertion"] as Record<string, unknown>[])
          .slice(0, 1).map((row) => ({ ...row, value_json: '{"factorScaled":-1}' })),
      })), /factorScaled/);
    } finally {
      source.database.close();
      target.database.close();
    }
  });

  test("stored dated multiplier rule applies during pricing; conflicts stay unknown", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "rules.db"), { create: true });
    try {
      seedRevision(opened);
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, pricedModelSnapshot("snap-1", FETCHED_AT, true));
        opened.store.insertRuleAssertion(tx, rule("rule-free", 0));
      });
      const first = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: opened.database.transaction((tx) => opened.store.listSnapshots(tx)),
      });
      assert.equal(first.priced, 1);
      const fact = opened.database.transaction((tx) => opened.store.listPricedFacts(tx))[0];
      assert.equal(fact?.completeness, "full");
      if (fact?.completeness === "full") assert.equal(fact.exactScaledUsd, 0n);
      const linesJson = opened.database.transaction((tx) =>
        tx.queryOne("SELECT lines_json FROM msg_cost WHERE revision_id = 'rev-1'", [], (r) => r),
      );
      const parsed = parseCostLinesJson(String(linesJson?.["lines_json"]));
      assert.equal(parsed.lines[0]?.factorScaled, 0);
      assert.equal(parsed.lines[0]?.ruleAssertionId, "rule-free");
      // A conflicting applicable rule makes the reprice unknown and retracts
      // the previous active fact instead of silently picking one.
      opened.database.transaction((tx) => {
        opened.store.insertRuleAssertion(tx, rule("rule-paid", 20_000));
      });
      const conflict = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: opened.database.transaction((tx) => opened.store.listSnapshots(tx)),
        retroactive: true,
        reprice: true,
      });
      assert.equal(conflict.unknown, 1);
      assert.equal(conflict.superseded, 1);
      assert.deepEqual(
        opened.database.transaction((tx) => opened.store.listPricedFacts(tx)),
        [],
      );
      // Resolving the conflict restores the price as a NEW fact that
      // supersedes the retracted one, never a silent skipped re-insert.
      opened.database.transaction((tx) => {
        tx.execute("UPDATE rule_assertion SET status = 'inactive' WHERE id = 'rule-paid'");
      });
      const restored = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: opened.database.transaction((tx) => opened.store.listSnapshots(tx)),
        reprice: true,
      });
      assert.equal(restored.priced, 1);
      const restoredFacts = opened.database.transaction((tx) => opened.store.listPricedFacts(tx));
      assert.equal(restoredFacts.length, 1);
      assert.equal(restoredFacts[0]?.completeness, "full");
      if (restoredFacts[0]?.completeness === "full") {
        assert.equal(restoredFacts[0].exactScaledUsd, 0n);
      }
      const history = opened.database.transaction((tx) =>
        tx.queryOne("SELECT COUNT(*) AS c FROM msg_cost WHERE revision_id = 'rev-1'", [], (r) => r),
      );
      assert.equal(Number(history?.["c"]), 2);
    } finally {
      opened.database.close();
    }
  });

  function rateRule(
    id: string,
    overrides: readonly Record<string, unknown>[],
    factorScaled?: number,
    extra?: Partial<RuleAssertionInput>,
  ): RuleAssertionInput {
    return rule(id, factorScaled ?? 10_000, {
      valueJson: JSON.stringify({
        ...(factorScaled !== undefined ? { factorScaled } : {}),
        rateOverrides: overrides,
      }),
      ...extra,
    });
  }

  test("rate overrides resolve deterministically and conflicts stay unknown", () => {
    const resolve = (rules: RuleAssertionInput[]) => resolveTariffRuleFactorAt({
      rules, atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
    });
    const override = { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "2000000" };
    const single = resolve([rateRule("b-rule", [override])]);
    assert.equal(single.status, "resolved");
    if (single.status === "resolved") {
      assert.equal(single.factorScaled, 10_000);
      assert.deepEqual(single.rateOverrides?.map((o) => [o.ruleId, o.kind, o.unit, o.usdMicrosPerMillionTokens]),
        [["b-rule", "input", "tokens", "2000000"]]);
    }
    // Same dimension and rate agree; the smaller assertion ID is kept.
    const agreeing = resolve([rateRule("b-rule", [override]), rateRule("a-rule", [override])]);
    assert.equal(agreeing.status === "resolved" ? agreeing.rateOverrides?.[0]?.ruleId : undefined, "a-rule");
    // Different exact rates for the same dimension never pick a winner.
    assert.deepEqual(
      resolve([rateRule("b-rule", [override]),
        rateRule("c-rule", [{ ...override, usdMicrosPerMillionTokens: "3000000" }])]),
      { status: "unknown", reason: "conflicting_rules" },
    );
    // A superseded assertion no longer contributes its rate.
    const superseded = resolve([
      rateRule("old", [{ ...override, usdMicrosPerMillionTokens: "9000000" }]),
      rateRule("new", [override], undefined, { supersedes: "old", effectiveFromMs: FETCHED_AT }),
    ]);
    assert.equal(superseded.status === "resolved" ? superseded.rateOverrides?.[0]?.ruleId : undefined, "new");
  });

  test("a rate-only rule still honors its predicate and validates it", () => {
    const rateOnly = (when: unknown): RuleAssertionInput => rule("rate-only", 10_000, {
      valueJson: JSON.stringify({
        rateOverrides: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "1000000" }],
        when,
      }),
    });
    const resolve = (row: RuleAssertionInput) => resolveTariffRuleFactorAt({
      rules: [row], atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
    });
    assert.equal(resolve(rateOnly({ op: "eq", field: "modelId", value: "other" })).status, "none");
    assert.equal(resolve(rateOnly({ op: "eq", field: "modelId", value: "m1" })).status, "resolved");
    assert.deepEqual(resolve(rateOnly({ op: "eq", field: "unknownField", value: "x" })),
      { status: "unknown", reason: "predicate_unknown" });
    // An invalid predicate is rejected at import/approval time even
    // when the rule carries no multiplier.
    assert.throws(() => validateImportedTariffRule(rateOnly({ op: "bogus" })), /predicate/);
    // A rate-only rule is neutral, not a multiplier claim: it must not
    // conflict with a separate explicit multiplier.
    const combined = resolveTariffRuleFactorAt({
      rules: [rateOnly({ op: "eq", field: "modelId", value: "m1" }), rule("multiplier", 20_000)],
      atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
    });
    assert.equal(combined.status, "resolved");
    if (combined.status === "resolved") {
      assert.equal(combined.factorScaled, 20_000);
      assert.equal(combined.factorRuleId, "multiplier");
      assert.equal(combined.rateOverrides?.[0]?.usdMicrosPerMillionTokens, "1000000");
    }
  });

  test("rate overrides reject a null tier instead of treating it as 0", () => {
    assert.throws(() => validateImportedTariffRule(rule("null-tier", 10_000, {
      valueJson: JSON.stringify({
        rateOverrides: [{
          kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "1",
          tierMinContextTokens: null,
        }],
      }),
    })), /tierMinContextTokens/);
  });

  test("a rate override competes with the catalog tier ladder", () => {
    const snapshot: CatalogSnapshot = {
      id: SNAPSHOT_ID, sourceKind: "zen", sourceUrl: "x",
      fetchedAtMs: FETCHED_AT, contentHash: "tier-ladder",
      models: [{
        providerId: "opencode", modelId: "m1", aliases: [],
        rates: [
          { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(1_000_000), tierMinContextTokens: 0 },
          { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(2_000_000), tierMinContextTokens: 100 },
        ],
        timeMultipliers: [],
      }],
    };
    const call = (tier: number, rate: string) => priceMessage({
      counts: [tokenCount("input", "tokens", 1000n)],
      timestampMs: FETCHED_AT, providerId: "opencode", modelId: "m1",
      snapshots: [snapshot],
      options: {
        reasoningUsesOutputRate: false,
        ruleAssertions: [rule("override", 10_000, {
          valueJson: JSON.stringify({
            rateOverrides: [{
              kind: "input", unit: "tokens", usdMicrosPerMillionTokens: rate,
              tierMinContextTokens: tier,
            }],
          }),
        })],
      },
    });
    const lineOf = (result: ReturnType<typeof call>) => {
      assert.equal(result.status, "priced");
      return result.status === "priced" ? result.lines[0] : undefined;
    };
    // A less specific override does not beat the catalog's higher tier.
    const low = lineOf(call(0, "9000000"));
    assert.equal(low?.rateUsdMicrosPerMillionTokens, 2_000_000n);
    assert.equal(low?.rateRuleAssertionId, undefined);
    // Equal tier: the explicit dated assertion wins.
    const tie = lineOf(call(100, "3000000"));
    assert.equal(tie?.rateUsdMicrosPerMillionTokens, 3_000_000n);
    assert.equal(tie?.rateRuleAssertionId, "override");
    // A tier above the context (1000 tokens) does not apply.
    const high = lineOf(call(5000, "4000000"));
    assert.equal(high?.rateUsdMicrosPerMillionTokens, 2_000_000n);
  });

  test("reasoning rate overrides take precedence over the output fallback", () => {
    const makeSnapshot = (withOutputRate: boolean): CatalogSnapshot => ({
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "zen",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: `reasoning-rates-${withOutputRate}`,
      models: [{
        providerId: "opencode",
        modelId: "m1",
        aliases: [],
        rates: withOutputRate
          ? [{
              kind: "output" as const,
              unit: "tokens" as const,
              usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(1_000_000),
              tierMinContextTokens: 0,
            }]
          : [],
        timeMultipliers: [],
      }],
    });
    const call = (snapshot: CatalogSnapshot, valueJson: string) => priceMessage({
      counts: [tokenCount("reasoning", "tokens", 100n)],
      timestampMs: FETCHED_AT,
      providerId: "opencode",
      modelId: "m1",
      snapshots: [snapshot],
      options: {
        reasoningUsesOutputRate: true,
        ruleAssertions: [rule("reasoning-rule", 10_000, { valueJson })],
      },
    });
    // An explicit reasoning override wins over an existing output rate.
    const explicit = call(makeSnapshot(true), JSON.stringify({
      rateOverrides: [{ kind: "reasoning", unit: "tokens", usdMicrosPerMillionTokens: "5000000" }],
    }));
    assert.equal(explicit.status, "priced");
    if (explicit.status === "priced") {
      assert.equal(explicit.lines[0]?.rateUsdMicrosPerMillionTokens, 5_000_000n);
      assert.equal(explicit.lines[0]?.rateKind, "reasoning");
      assert.equal(explicit.lines[0]?.rateRuleAssertionId, "reasoning-rule");
    }
    // With no reasoning rate at all, an output override is a valid
    // fallback, and the line records the output rate kind.
    const fallback = call(makeSnapshot(false), JSON.stringify({
      rateOverrides: [{ kind: "output", unit: "tokens", usdMicrosPerMillionTokens: "7000000" }],
    }));
    assert.equal(fallback.status, "priced");
    if (fallback.status === "priced") {
      assert.equal(fallback.lines[0]?.rateUsdMicrosPerMillionTokens, 7_000_000n);
      assert.equal(fallback.lines[0]?.rateKind, "output");
      assert.equal(fallback.lines[0]?.rateRuleAssertionId, "reasoning-rule");
    }
  });

  test("a dated rate override prices a dimension the catalog lacks, with provenance", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "rate-override.db"), { create: true });
    try {
      seedRevision(opened);
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO token_count(revision_id, norm_version, kind, unit, count)
           VALUES ('rev-1', ?, 'image', 'image', 2)`,
          [NORM_GENERATION],
        );
        opened.store.saveSnapshot(tx, pricedModelSnapshot("snap-1", FETCHED_AT, true));
        // Context is 1000 input tokens: the tier-100 rate applies, the
        // tier-5000 one does not, and the base one is less specific.
        opened.store.insertRuleAssertion(tx, rateRule("image-rate", [
          { kind: "image", unit: "image", usdMicrosPerMillionTokens: "400000" },
          { kind: "image", unit: "image", usdMicrosPerMillionTokens: "500000", tierMinContextTokens: 100 },
          { kind: "image", unit: "image", usdMicrosPerMillionTokens: "600000", tierMinContextTokens: 5000 },
        ]));
      });
      const result = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: opened.database.transaction((tx) => opened.store.listSnapshots(tx)),
      });
      assert.equal(result.priced, 1);
      const fact = opened.database.transaction((tx) => opened.store.listPricedFacts(tx))[0];
      assert.equal(fact?.completeness, "full");
      const linesJson = opened.database.transaction((tx) =>
        tx.queryOne("SELECT lines_json FROM msg_cost WHERE revision_id = 'rev-1'", [], (r) => r),
      );
      const parsed = parseCostLinesJson(String(linesJson?.["lines_json"]));
      const image = parsed.lines.find((line) => line.kind === "image");
      assert.equal(image?.rateUsdMicrosPerMillionTokens, 500_000n);
      assert.equal(image?.rateRuleAssertionId, "image-rate");
      assert.equal(image?.exactScaledUsd, 500_000n * 2n * 10_000n);
      // The serialized fact round-trips the new provenance field.
      assert.equal(parseCostLinesJson(serializeCostLines(parsed)).lines
        .find((line) => line.kind === "image")?.rateRuleAssertionId, "image-rate");
    } finally {
      opened.database.close();
    }
  });

  test("all override tiers are carried deterministically for the pricing layer", () => {
    const resolved = resolveTariffRuleFactorAt({
      rules: [rateRule("base", [
        { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "1000000" },
        { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "2000000", tierMinContextTokens: 100 },
        { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "3000000", tierMinContextTokens: 500 },
      ])],
      atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
    });
    assert.equal(resolved.status, "resolved");
    if (resolved.status === "resolved") {
      assert.deepEqual(resolved.rateOverrides?.map((o) => o.tierMinContextTokens), [0, 100, 500]);
    }
  });

  test("an old-generation active fact never suppresses a current-generation fact", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "generation-boundary.db"), { create: true });
    try {
      seedRevision(opened);
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, pricedModelSnapshot("snap-1", FETCHED_AT, true));
      });
      const run = () => runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: opened.database.transaction((tx) => opened.store.listSnapshots(tx)),
      });
      assert.equal(run().priced, 1);
      // Replace the current fact with an equivalent one from a previous
      // calculation generation (identity computed under that stamp).
      let oldFactId = "";
      opened.database.transaction((tx) => {
        const row = tx.queryOne("SELECT * FROM msg_cost", [], (r) => ({ ...r }))!;
        tx.execute("DELETE FROM msg_cost");
        opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as unknown as EntityId,
          normVersion: NORM_GENERATION,
          algoVersion: "pricegen-old",
          snapshotId: asUlid(String(row["snapshot_id"])),
          exactScaledUsd: BigInt(String(row["exact_scaled_usd"])),
          linesJson: String(row["lines_json"]),
          pricingBasis: String(row["pricing_basis"]),
          recordedAtMs: Number(row["priced_at"]),
          acceptedAtMs: Number(row["accepted_at"]),
        });
        oldFactId = String(tx.queryOne(
          "SELECT fact_id FROM msg_cost WHERE algo_version = 'pricegen-old'", [], (r) => r["fact_id"]));
      });
      const second = run();
      assert.equal(second.priced, 1);
      assert.equal(second.skippedAlreadyPriced, 0);
      assert.equal(second.superseded, 1);
      // One head only: the new fact supersedes the old-generation one,
      // so the report selector cannot see two independent heads.
      const head = opened.database.transaction((tx) => ({
        active: opened.store.activeFact(tx, "rev-1", "at_time"),
        supersedes: tx.queryOne("SELECT supersedes_fact_id FROM msg_cost WHERE algo_version = ?",
          [PRICE_GENERATION], (r) => r["supersedes_fact_id"]),
      }));
      assert.equal(head.supersedes, oldFactId);
      assert.ok(head.active);
      assert.notEqual(head.active?.factId, oldFactId);
      const generations = opened.database.transaction((tx) =>
        tx.query("SELECT algo_version, COUNT(*) AS c FROM msg_cost GROUP BY algo_version", [], (r) => ({ ...r })),
      );
      assert.deepEqual(
        generations.map((r) => [String(r["algo_version"]), Number(r["c"])]).sort(),
        [["pricegen-old", 1], [PRICE_GENERATION, 1]],
      );
    } finally {
      opened.database.close();
    }
  });

  test("CLI approval appends an active assertion and leaves the imported row immutable", () => {
    const root = tmpRoot();
    const path = join(root, "approve.db");
    const opened = openSidecar(path, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.insertRuleAssertion(tx, rule("imported", 20_000, { status: "imported_unverified" }));
      });
      const cli = join(process.cwd(), "dist", "src", "cli", "main.js");
      const args = [cli, "tariff", "approve", "--rule", "imported",
        "--sidecar", path, "--db", join(root, "absent-source.db")];
      const dry = JSON.parse(execFileSync(process.execPath, [...args, "--dry-run"], { encoding: "utf8" })) as {
        assertionId: string; dryRun: boolean;
      };
      assert.equal(dry.dryRun, true);
      assert.deepEqual(
        opened.database.transaction((tx) => opened.store.listRuleAssertions(tx)).map((r) => r.id),
        ["imported"],
      );
      // A dry run is read-only: no device row and no retention write.
      assert.equal(opened.database.transaction((tx) => opened.store.deviceId(tx)), undefined);
      const approved = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" })) as {
        assertionId: string; approvedRuleId: string;
      };
      assert.equal(approved.approvedRuleId, "imported");
      const rules = opened.database.transaction((tx) => opened.store.listRuleAssertions(tx));
      assert.equal(rules.find((r) => r.id === "imported")?.status, "imported_unverified");
      const assertion = rules.find((r) => r.id === approved.assertionId);
      assert.equal(assertion?.status, "active");
      assert.equal(assertion?.supersedes, "imported");
      assert.deepEqual(resolveTariffRuleFactorAt({
        rules, atMs: FETCHED_AT, providerId: "opencode", modelId: "m1", sourceKind: "zen",
      }), {
        status: "resolved", factorScaled: 20_000,
        ruleId: approved.assertionId, factorRuleId: approved.assertionId,
      });
      // A pre-epoch --as-of is not a valid acceptance clock.
      let refusedTime = "";
      try {
        execFileSync(process.execPath, [...args, "--as-of", "1969-12-31T23:59:59Z"],
          { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        refusedTime = String((err as { stderr?: Buffer }).stderr ?? "");
      }
      assert.match(refusedTime, /non-negative/);
      // A second approval is refused instead of forking another head.
      let refused = "";
      try {
        execFileSync(process.execPath, args, { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        refused = String((err as { stderr?: Buffer }).stderr ?? "");
      }
      assert.match(refused, /already approved/);
    } finally {
      opened.database.close();
    }
  });

  test("export projects imported JSON and free text through allowlists", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "export-allowlist.db"), { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.insertBoundaryEvidence(tx, {
          id: "ev-1", category: "price", method: "official", recordedAtMs: FETCHED_AT,
          claimedEffectiveDate: "2026-01-10",
          evidenceJson: JSON.stringify({ effectiveDate: "2026-01-10", secret: "TOPSECRET" }),
        });
        opened.store.insertBoundaryEvidence(tx, {
          id: "ev-legacy", category: "price", method: "official", recordedAtMs: FETCHED_AT,
          scopeJson: JSON.stringify({ providerId: "opencode", secret: "TOPSECRET" }),
          evidenceJson: JSON.stringify(["missing-clock-reference", "TOPSECRET"]),
        });
        opened.store.insertRuleAssertion(tx, rule("rule-evidence", 10_000, {
          evidenceJson: JSON.stringify([{
            kind: "local_approval", approvedRuleId: "rule-evidence",
            approvedAtMs: 5, secret: "TOPSECRET",
          }]),
        }));
        opened.store.insertRuleAssertion(tx, rule("rule-private", 10_000, {
          scopeJson: JSON.stringify({ providerId: "opencode", privateScope: "TOPSECRET" }),
          valueJson: JSON.stringify({
            factorScaled: 10_000,
            when: { op: "eq", field: "modelId", value: "m1" },
            privateValue: "TOPSECRET",
          }),
        }));
        opened.store.insertLaunch(tx, {
          id: "launch-1", runId: "run-1", anchor: "window", source: "client",
          launchedAtMs: FETCHED_AT,
          provenanceJson: JSON.stringify({ secret: "TOPSECRET" }),
        });
        opened.store.saveResidualObservation(tx, {
          id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
          accountScope: "opencode-go", kind: "observed", observedAtMs: FETCHED_AT,
          payloadJson: JSON.stringify({
            capturedAtMs: 1,
            windows: [{ key: "weekly", percent: 5, resetsAtMs: 2, status: "ok", secret: "TOPSECRET" }],
            secret: "TOPSECRET",
          }),
        });
        opened.store.insertDecisionEvent(tx, {
          id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"), shownAtMs: FETCHED_AT,
          providerId: "opencode", modelId: "m1", taskClass: "coding",
          recommendationJson: JSON.stringify({
            providerId: "opencode", modelId: "m1", variant: null,
            taskClass: "coding", secret: "TOPSECRET",
          }),
          reaction: "TOPSECRET", source: "manual",
        });
      });
      const exported = opened.database.transaction((tx) => opened.store.exportTables(tx));
      for (const [table, rows] of Object.entries(exported)) {
        assert.equal(JSON.stringify(rows).includes("TOPSECRET"), false, table);
      }
      const boundaryRows = exported["boundary_evidence"] as Array<Record<string, unknown>>;
      const boundary = boundaryRows.find((r) => r["id"] === "ev-1");
      assert.equal(JSON.parse(String(boundary?.["evidence_json"]))["effectiveDate"], "2026-01-10");
      // Legacy clock marker survives; unknown scope keys and array text do not.
      const legacy = boundaryRows.find((r) => r["id"] === "ev-legacy");
      assert.equal(legacy?.["evidence_json"], JSON.stringify(["missing-clock-reference"]));
      assert.deepEqual(JSON.parse(String(legacy?.["scope_json"])), { providerId: "opencode" });
      const launch = (exported["launch"] as Array<Record<string, unknown>>)[0];
      assert.equal(launch?.["provenance_json"], "{}");
      const privateRule = (exported["rule_assertion"] as Array<Record<string, unknown>>)
        .find((r) => r["id"] === "rule-private");
      // Unknown scope fields withhold the whole scope; unknown value
      // fields are dropped while the documented predicate survives.
      assert.equal(privateRule?.["scope_json"], "{}");
      assert.deepEqual(JSON.parse(String(privateRule?.["value_json"])), {
        factorScaled: 10_000,
        when: { op: "eq", field: "modelId", value: "m1" },
      });
      const residual = (exported["residual_observation"] as Array<Record<string, unknown>>)[0];
      assert.deepEqual(JSON.parse(String(residual?.["payload_json"])), {
        capturedAtMs: 1,
        windows: [{ key: "weekly", percent: 5, resetsAtMs: 2, status: "ok" }],
      });
      const journal = (exported["decision_journal"] as Array<Record<string, unknown>>)[0];
      assert.equal(journal?.["reaction"], "");
      assert.deepEqual(JSON.parse(String(journal?.["recommendation_json"])), {
        providerId: "opencode", modelId: "m1", taskClass: "coding",
      });
    } finally {
      opened.database.close();
    }
  });

  test("an unresolved catalog multiplier is stored and cannot be resurrected by a rate override", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "multiplier-unknown.db"), { create: true });
    try {
      seedRevision(opened);
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, {
          id: SNAPSHOT_ID, sourceKind: "zen", sourceUrl: "x",
          fetchedAtMs: FETCHED_AT, contentHash: "multiplier-unknown",
          models: [{
            providerId: "opencode", modelId: "m1", aliases: [],
            rates: [], timeMultipliers: [], multiplierUnknown: true,
          }],
        });
        opened.store.insertRuleAssertion(tx, rule("override", 10_000, {
          valueJson: JSON.stringify({
            rateOverrides: [
              { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "1000000" },
              { kind: "output", unit: "tokens", usdMicrosPerMillionTokens: "2000000" },
            ],
          }),
        }));
      });
      const listed = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(listed[0]?.models[0]?.multiplierUnknown, true);
      const result = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: listed,
      });
      assert.equal(result.priced, 0);
      assert.equal(result.unknown, 1);
      assert.deepEqual(
        opened.database.transaction((tx) => opened.store.listPricedFacts(tx)),
        [],
      );
    } finally {
      opened.database.close();
    }
  });

  test("reprice unknown retracts a head from an earlier generation", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "unknown-retract.db"), { create: true });
    try {
      seedRevision(opened);
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, pricedModelSnapshot("snap-1", FETCHED_AT, true));
      });
      const run = (reprice = false) => runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: opened.database.transaction((tx) => opened.store.listSnapshots(tx)),
        ...(reprice ? { reprice: true } : {}),
      });
      assert.equal(run().priced, 1);
      opened.database.transaction((tx) => {
        // Simulate the head left by an earlier calculation generation.
        tx.execute("UPDATE msg_cost SET algo_version = 'pricegen-old'");
        opened.store.insertRuleAssertion(tx, rule("rule-a", 10_000));
        opened.store.insertRuleAssertion(tx, rule("rule-b", 20_000));
      });
      const conflict = run(true);
      assert.equal(conflict.unknown, 1);
      assert.equal(conflict.superseded, 1);
      assert.deepEqual(
        opened.database.transaction((tx) => opened.store.listPricedFacts(tx)),
        [],
      );
    } finally {
      opened.database.close();
    }
  });

  test("reprice to unknown retracts the active fact idempotently", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "retract.db"), { create: true });
    try {
      seedRevision(opened);
      const snap1 = pricedModelSnapshot("snap-1", FETCHED_AT, true);
      opened.database.transaction((tx) => {
        // Price the message after the model-removal snapshot was fetched.
        tx.execute(
          "UPDATE src_message_revision SET time_created = ?, time_updated = ? WHERE revision_id = 'rev-1'",
          [FETCHED_AT + 5000, FETCHED_AT + 5000],
        );
        opened.store.saveSnapshot(tx, snap1);
      });
      const first = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: [snap1],
      });
      assert.equal(first.priced, 1);
      const snap2 = pricedModelSnapshot("snap-2", FETCHED_AT + 1000, false);
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, snap2);
      });
      const retracted = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: [snap1, snap2],
        reprice: true,
      });
      assert.equal(retracted.unknown, 1);
      assert.equal(retracted.superseded, 1);
      const state = opened.database.transaction((tx) => ({
        facts: opened.store.listPricedFacts(tx),
        active: opened.store.activeFact(tx, "rev-1", "at_time"),
        costRows: tx.queryOne("SELECT COUNT(*) AS c FROM msg_cost WHERE revision_id = 'rev-1'", [], (r) => r),
        attempt: tx.queryOne(
          "SELECT reason, supersedes_fact_id FROM pricing_attempt WHERE revision_id = 'rev-1'",
          [],
          (r) => r,
        ),
      }));
      assert.deepEqual(state.facts, []);
      assert.equal(state.active, undefined);
      assert.equal(Number(state.costRows?.["c"]), 1);
      assert.equal(String(state.attempt?.["reason"]), "unknown_model");
      assert.match(String(state.attempt?.["supersedes_fact_id"]), /^[0-9a-f]{64}$/);
      const again = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: [snap1, snap2],
        reprice: true,
      });
      assert.equal(again.unknown, 0);
      assert.ok(again.skippedAlreadyPriced >= 1);
    } finally {
      opened.database.close();
    }
  });

  test("normal retry completes an existing partial by appending one correction", () => {
    const opened = openSidecar(join(tmpRoot(), "partial-retry.db"), { create: true });
    try {
      seedRevision(opened);
      const snap = pricedModelSnapshot("snap-1", FETCHED_AT, true);
      const complete: CatalogSnapshot = {
        ...pricedModelSnapshot("snap-2", FETCHED_AT, true),
        models: snap.models.map((model) => ({
          ...model,
          rates: [...model.rates, { ...model.rates[0]!, kind: "output" }],
        })),
      };
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, snap);
        opened.store.saveSnapshot(tx, complete);
        tx.execute(`INSERT INTO token_count(revision_id, norm_version, kind, unit, count)
          VALUES ('rev-1', ?, 'output', 'tokens', 1000)`, [NORM_GENERATION]);
      });
      const run = (snapshot: CatalogSnapshot) => runPricing({
        database: opened.database, store: opened.store, snapshots: [snapshot],
      });
      assert.equal(run(snap).partial, 1);
      assert.equal(run(snap).partialAlreadyPresent, 1);
      assert.equal(run(complete).superseded, 1);
      opened.database.transaction((tx) => {
        const history = opened.store.tariffReportInputs(tx, "rev-1").facts;
        assert.equal(history.length, 2);
        assert.equal(history[1]?.supersedesId, history[0]?.factId);
        assert.equal(opened.store.listPricedFacts(tx)[0]?.completeness, "full");
      });
    } finally {
      opened.database.close();
    }
  });

  test("fact links are scoped on write and imported graph rejects invalid edges", () => {
    const opened = openSidecar(join(tmpRoot(), "fact-links.db"), { create: true });
    try {
      seedRevision(opened);
      const fact = {
        revisionId: "rev-1" as never, normVersion: NORM_GENERATION, algoVersion: "pricegen-test",
        exactScaledUsd: 0n, factId: "base", pricingBasis: "at_time",
      };
      opened.database.transaction((tx) => {
        opened.store.insertCostRow(tx, fact);
        assert.throws(() => opened.store.insertPricingAttempt(tx, {
          ...fact, revisionId: "other" as never, reason: "unknown_model", supersedesFactId: "base",
        }), /revision and basis/);
        assert.throws(() => opened.store.insertCostRow(tx, {
          ...fact, factId: "child", pricingBasis: "retroactive_estimate", supersedesFactId: "base",
        }), /revision and basis/);
      });
      const envelope = opened.database.transaction((tx) => opened.store.exportTables(tx));
      const [base] = envelope["msg_cost"] as Record<string, unknown>[];
      const attempt = {
        revision_id: "rev-1", norm_version: NORM_GENERATION, algo_version: "pricegen-test",
        pricing_basis: "retroactive_estimate", attempted_at: FETCHED_AT, reason: "unknown_model",
        attempt_id: "foreign-basis", supersedes_fact_id: "base",
      };
      const importWith = (replacement: Record<string, unknown[]>) => opened.database.transaction((tx) =>
        opened.store.importTables(tx, { ...envelope, ...replacement }));
      const child = (id: string, parent: string) => ({
        ...base, fact_id: id, supersedes_fact_id: parent, idempotency_key: id,
      });
      assert.throws(() => importWith({ pricing_attempt: [attempt] }), /revision and basis/);
      assert.throws(() => importWith({
        msg_cost: [child("wrong-basis", "base")].map((row) => ({ ...row, pricing_basis: "retroactive_estimate" })),
      }), /revision and basis/);
      assert.throws(() => importWith({ msg_cost: [child("a", "b"), child("b", "a")] }), /cycle/);
      assert.throws(() => importWith({ msg_cost: [child("a", "base"), child("b", "base")] }), /fork/);
    } finally {
      opened.database.close();
    }
  });

  test("current fact import requires an explicit non-negative acceptance clock", () => {
    const opened = openSidecar(join(tmpRoot(), "acceptance-import.db"), { create: true });
    try {
      seedRevision(opened);
      const envelope = opened.database.transaction((tx) => {
        opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION, algoVersion: "pricegen-test",
          exactScaledUsd: 0n, factId: "clock", recordedAtMs: 1000, acceptedAtMs: 0,
        });
        assert.equal(opened.store.tariffReportInputs(tx, "rev-1").facts[0]?.acceptedAtMs, 0);
        return opened.store.exportTables(tx);
      });
      const [fact] = envelope["msg_cost"] as Record<string, unknown>[];
      assert.ok(fact);
      for (const acceptedAt of [undefined, -1]) {
        assert.throws(() => opened.database.transaction((tx) => opened.store.importTables(tx, {
          ...envelope, msg_cost: [{ ...fact, accepted_at: acceptedAt }],
        })), /accepted_at/);
      }
    } finally {
      opened.database.close();
    }
  });

  test("recordedAt and local acceptedAt persist separately and survive export/import", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "accepted.db"), { create: true });
    try {
      seedRevision(opened);
      const linesJson = serializeCostLines({
        completeness: "full",
        lines: [{
          kind: "input", unit: "tokens", count: 1000n,
          rateUsdMicrosPerMillionTokens: 0n, tierMinContextTokens: 0,
          factorScaled: 10_000, exactScaledUsd: 0n,
        }],
        unknownLines: [],
      });
      opened.database.transaction((tx) => {
        opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never,
          normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test",
          exactScaledUsd: 0n,
          linesJson,
          pricingBasis: "at_time",
          recordedAtMs: 1111,
          acceptedAtMs: 5555,
        });
      });
      const inputs = opened.database.transaction((tx) => opened.store.tariffReportInputs(tx, "rev-1"));
      assert.equal(inputs.facts[0]?.recordedAtMs, 1111);
      assert.equal(inputs.facts[0]?.acceptedAtMs, 5555);
      const exported = opened.database.transaction((tx) => opened.store.exportTables(tx));
      const imported = openSidecar(join(root, "accepted-import.db"), { create: true });
      try {
        imported.database.transaction((tx) => imported.store.importTables(tx, exported));
        const fact = imported.database.transaction((tx) =>
          tx.queryOne("SELECT priced_at, accepted_at FROM msg_cost WHERE revision_id = 'rev-1'", [], (r) => r),
        );
        assert.equal(Number(fact?.["priced_at"]), 1111);
        assert.equal(Number(fact?.["accepted_at"]), 5555);
      } finally {
        imported.database.close();
      }
    } finally {
      opened.database.close();
    }
  });

  test("normStatus error during reprice retracts the previous active fact", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "norm-error.db"), { create: true });
    try {
      seedRevision(opened);
      const snap = pricedModelSnapshot("snap-1", FETCHED_AT, true);
      opened.database.transaction((tx) => {
        opened.store.saveSnapshot(tx, snap);
      });
      const first = runPricing({ database: opened.database, store: opened.store, snapshots: [snap] });
      assert.equal(first.priced, 1);
      opened.database.transaction((tx) => {
        tx.execute("UPDATE revision_norm SET norm_status = 'error' WHERE revision_id = 'rev-1'");
      });
      const retracted = runPricing({
        database: opened.database,
        store: opened.store,
        snapshots: [snap],
        reprice: true,
      });
      assert.equal(retracted.unknown, 1);
      assert.equal(retracted.superseded, 1);
      const state = opened.database.transaction((tx) => ({
        facts: opened.store.listPricedFacts(tx),
        active: opened.store.activeFact(tx, "rev-1", "at_time"),
        attempt: tx.queryOne(
          "SELECT reason, supersedes_fact_id FROM pricing_attempt WHERE revision_id = 'rev-1'",
          [],
          (r) => r,
        ),
      }));
      assert.deepEqual(state.facts, []);
      assert.equal(state.active, undefined);
      assert.equal(String(state.attempt?.["reason"]), "unknown_token_semantics");
      assert.match(String(state.attempt?.["supersedes_fact_id"]), /^[0-9a-f]{64}$/);
    } finally {
      opened.database.close();
    }
  });

  test("tariff report keeps the full fact chain and applies retraction as-of", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "history.db"), { create: true });
    try {
      seedRevision(opened);
      const linesJson = serializeCostLines({
        completeness: "full",
        lines: [{
          kind: "input", unit: "tokens", count: 1000n,
          rateUsdMicrosPerMillionTokens: 0n, tierMinContextTokens: 0,
          factorScaled: 10_000, exactScaledUsd: 0n,
        }],
        unknownLines: [],
      });
      const ids = opened.database.transaction((tx) => {
        opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION, algoVersion: "pricegen-test",
          exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
          recordedAtMs: 1000, acceptedAtMs: 1000,
        });
        const first = opened.store.tariffReportInputs(tx, "rev-1").facts[0];
        assert.ok(first);
        opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: NORM_GENERATION, algoVersion: "pricegen-test",
          exactScaledUsd: 0n, linesJson, pricingBasis: "at_time",
          recordedAtMs: 2000, acceptedAtMs: 2000, supersedesFactId: first.factId,
        });
        const chain = opened.store.tariffReportInputs(tx, "rev-1").facts;
        assert.equal(chain.length, 2);
        return { first: chain[0]?.factId, second: chain[1]?.factId };
      });
      assert.ok(ids.second);
      const boundary = {
        modelUsedInInterval: false, hiddenChangesPossible: false, clockReliable: true,
      };
      const before = buildTariffReport({
        revisionId: "rev-1", asOfMs: 1500, clock: "accepted",
        facts: opened.database.transaction((tx) => opened.store.tariffReportInputs(tx, "rev-1").facts
          .map((f) => ({ ...f, id: f.factId }))),
        boundary, usage: "positive",
      });
      assert.equal(before.projection.status, "selected");
      if (before.projection.status === "selected") {
        assert.equal(before.projection.fact.id, ids.first);
      }
      opened.database.transaction((tx) => {
        opened.store.insertPricingAttempt(tx, {
          revisionId: "rev-1" as never,
          normVersion: NORM_GENERATION,
          algoVersion: "pricegen-test",
          pricingBasis: "at_time",
          reason: "unknown_model",
          supersedesFactId: ids.second,
        });
      });
      const after = buildTariffReport({
        revisionId: "rev-1", asOfMs: Date.now() + 60_000, clock: "accepted",
        facts: opened.database.transaction((tx) => opened.store.tariffReportInputs(tx, "rev-1").facts
          .map((f) => ({ ...f, id: f.factId }))),
        boundary, usage: "positive",
      });
      assert.equal(after.boundary.status, "unknown");
      assert.deepEqual(after.projection, { status: "unknown", reason: "no_fact" });
    } finally {
      opened.database.close();
    }
  });

  test("observation provenance hashes validators before storage/export/import", () => {
    const root = tmpRoot();
    const opened = openSidecar(join(root, "prov.db"), { create: true });
    try {
      const exported = opened.database.transaction((tx) => {
        opened.store.insertObservation(tx, {
          id: "obs-prov", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid/models",
          observedAtMs: FETCHED_AT, acceptedAtMs: FETCHED_AT,
          httpStatus: 200, status: "success",
          provenanceJson: JSON.stringify({ etag: '"super-secret-token"' }),
        });
        return opened.store.exportTables(tx);
      });
      const exportedText = JSON.stringify(exported["observation"]);
      assert.equal(exportedText.includes("super-secret-token"), false);
      assert.match(exportedText, /sha256:[0-9a-f]{64}/);
      const imported = openSidecar(join(root, "prov-import.db"), { create: true });
      try {
        imported.database.transaction((tx) => imported.store.importTables(tx, exported));
        const row = imported.database.transaction((tx) =>
          tx.queryOne("SELECT provenance_json FROM observation WHERE id = 'obs-prov'", [], (r) => r),
        );
        assert.equal(String(row?.["provenance_json"]).includes("super-secret-token"), false);
        assert.match(String(row?.["provenance_json"]), /sha256:[0-9a-f]{64}/);
      } finally {
        imported.database.close();
      }
    } finally {
      opened.database.close();
    }
  });
});
