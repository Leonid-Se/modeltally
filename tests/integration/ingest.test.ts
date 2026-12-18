import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asDeviceId, createUlid } from "../../src/domain/identity.js";
import { OpencodeDbReader } from "../../src/adapters/opencode-db/reader.js";
import { SchemaGateError } from "../../src/adapters/opencode-db/reader.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import {
  parseModelsDevCatalog,
  parseOpenAiCatalog,
} from "../../src/adapters/catalog/normalize.js";
import { runIngest } from "../../src/core/ingest.js";
import { runPricing } from "../../src/core/pricing-run.js";
import { snapshotInEffectAt } from "../../src/core/catalog.js";
import { PRICE_GENERATION, serializeCostLines } from "../../src/core/pricing.js";
import type { PricedFact } from "../../src/core/ports.js";
import { NORM_GENERATION } from "../../src/core/token-shape-go.js";
import {
  createSourceDb,
  insertMessage,
  insertRawMessage,
  insertSession,
} from "../helpers/sourceDb.js";
import { seedPrivacySnapshot } from "../helpers/privacySnapshot.js";
import { privacyAttributesFor } from "../../src/core/privacy.js";
import { resolveCatalogModel } from "../../src/core/catalog.js";

const FETCHED_AT = Date.UTC(2026, 0, 1);
const DEVICE = asDeviceId(createUlid(FETCHED_AT, new Uint8Array(10).fill(7)));

/** Exact total of a full fact (undefined for partial/absent). */
function fullExactOf(fact: PricedFact | undefined): bigint | undefined {
  return fact !== undefined && fact.completeness === "full" ? fact.exactScaledUsd : undefined;
}

/** Valid full lines_json for a manually inserted current-gen row:
 * one input line with count*rate*factor == exact. */
function fullLinesJson(exact: bigint, count: bigint = exact, rate: bigint = 1n): string {
  return serializeCostLines({
    completeness: "full",
    lines: [{
      kind: "input", unit: "tokens", count,
      rateUsdMicrosPerMillionTokens: rate,
      tierMinContextTokens: 0, factorScaled: 1,
      exactScaledUsd: exact, rateKind: "input",
    }],
    unknownLines: [],
  });
}

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "modeltally test-"));
}

function seedMessages(db: DatabaseSync): void {
  insertSession(db, "sess-1", FETCHED_AT);
  // Monday 2026-01-05 02:00 UTC — deepseek peak window (factor 2)
  insertMessage(db, {
    id: "msg-deepseek-peak", sessionId: "sess-1", providerId: "opencode-go",
    modelId: "deepseek-v4.1-flash", timeCreatedMs: Date.UTC(2026, 0, 5, 2),
    tokens: { input: 1_000_000, output: 500_000, reasoning: 100_000, cacheRead: 200_000 },
  });
  insertMessage(db, {
    id: "msg-glm", sessionId: "sess-1", providerId: "opencode-go",
    modelId: "glm-5.3", timeCreatedMs: Date.UTC(2026, 0, 7, 12),
    tokens: { input: 100_000, output: 20_000, cacheRead: 10_000, cacheWrite: 5_000 },
  });
  insertMessage(db, {
    id: "msg-grok-tier", sessionId: "sess-1", providerId: "opencode-go",
    modelId: "grok-4.7", timeCreatedMs: Date.UTC(2026, 0, 7, 13),
    tokens: { input: 300_000, cacheRead: 50_000 },
  });
  insertMessage(db, {
    id: "msg-compaction", sessionId: "sess-1", type: "compaction",
    providerId: "opencode-go", modelId: "glm-5.3",
    timeCreatedMs: Date.UTC(2026, 0, 7, 14),
    tokens: { input: 2_000, output: 500 },
  });
  insertRawMessage(db, {
    id: "msg-user", sessionId: "sess-1", type: "user",
    timeMs: Date.UTC(2026, 0, 5, 1), data: JSON.stringify({ text: "hello" }),
  });
  // Before the fixture snapshot: pricing must be unknown, never zero.
  insertMessage(db, {
    id: "msg-before-snapshot", sessionId: "sess-1", providerId: "opencode-go",
    modelId: "glm-5.3", timeCreatedMs: FETCHED_AT - 3600_000,
    tokens: { input: 1_000 },
  });
}

function loadFixtureSnapshot() {
  const path = join(process.cwd(), "tests", "fixtures", "catalog-go-truncated.json");
  const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parseOpenAiCatalog({
    payload,
    sourceKind: "go",
    providerId: "opencode-go",
    sourceUrl: "https://example.invalid/go/models",
    fetchedAtMs: FETCHED_AT,
    contentHash: "fixture-hash",
    snapshotId: createUlid(FETCHED_AT, new Uint8Array(10).fill(3)),
  });
}

describe("malformed source JSON becomes a norm error, never a zero price", () => {
  test("broken assistant row ingests as error and prices unknown", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-broken", FETCHED_AT);
    insertRawMessage(db, {
      id: "msg-broken", sessionId: "sess-broken", type: "assistant",
      timeMs: FETCHED_AT + 1000, data: "{not json",
    });
    insertMessage(db, {
      id: "msg-good", sessionId: "sess-broken", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 2000,
      tokens: { input: 1000 },
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const report = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      assert.equal(report.normErrors, 1);
      const snapshot = loadFixtureSnapshot();
      sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
      const pricing = runPricing({
        database: sidecar.database, store: sidecar.store, snapshots: [snapshot],
      });
      assert.equal(pricing.priced, 1);
      assert.equal(pricing.unknown, 1);
      const unpriced = sidecar.database.transaction((tx) =>
        sidecar.store.countUnpricedRevisions(tx),
      );
      assert.equal(unpriced, 1);
      const byProvider = sidecar.database.transaction((tx) =>
        sidecar.store.countUnpricedByProvider(tx),
      );
      assert.deepEqual(byProvider, [
        { providerId: "", reason: "unknown_token_semantics", count: 1 },
      ]);
    } finally {
      sidecar.database.close();
    }
  });

  test("unknown token keys are unknown semantics, never a zero-priced revision", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-unknown-token", FETCHED_AT);
    insertRawMessage(db, {
      id: "msg-unknown-token",
      sessionId: "sess-unknown-token",
      type: "assistant",
      timeMs: FETCHED_AT + 1000,
      data: JSON.stringify({
        model: { providerID: "opencode-go", id: "glm-5.3" },
        tokens: { input: 100, thinking: 999 },
        finish: "stop",
      }),
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const report = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database,
        store: sidecar.store,
        deviceId: DEVICE,
      });
      assert.equal(report.normErrors, 1);
      const pricing = runPricing({
        database: sidecar.database,
        store: sidecar.store,
        snapshots: [],
      });
      assert.equal(pricing.unknown, 1);
      assert.equal(pricing.unknownByReason["unknown_token_semantics"], 1);
      assert.equal(
        sidecar.database.transaction((tx) => sidecar.store.countCostRows(tx, "priced")),
        0,
      );
      const attempts = sidecar.database.transaction((tx) =>
        tx.query(
          "SELECT reason, norm_version FROM pricing_attempt",
          [],
          (row) => ({
            reason: String(row["reason"]),
            normVersion: String(row["norm_version"]),
          }),
        ),
      );
      assert.deepEqual(attempts, [{
        reason: "unknown_token_semantics",
        normVersion: NORM_GENERATION,
      }]);
    } finally {
      sidecar.database.close();
    }
  });
});

describe("absent tokens semantics", () => {
  test("old raw revisions gain current normalization on re-ingest", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-old", FETCHED_AT);
    const raw = JSON.stringify({ model: { providerID: "opencode-go", id: "glm-5.3" } });
    const rowid = insertRawMessage(db, { id: "old", sessionId: "sess-old", type: "assistant", timeMs: FETCHED_AT, data: raw });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      sidecar.database.transaction((tx) => sidecar.store.insertRevision(tx, {
        deviceId: DEVICE, messageId: "old", srcRowid: rowid, sessionId: "sess-old",
        sourceType: "assistant", seq: 1, timeCreatedMs: FETCHED_AT, timeUpdatedMs: FETCHED_AT,
        providerId: "opencode-go", modelId: "glm-5.3", rawDataJson: raw,
        rawHash: createHash("sha256").update(raw).digest("hex"),
        normVersion: "normgen-1", normStatus: "ok", tokenCounts: [],
      }));
      const before = runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [] });
      assert.equal(before.unknown, 1);
      const result = runIngest({ reader: new OpencodeDbReader(sourcePath), database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(result.revisionsInserted, 0);
      const revisions = sidecar.database.transaction((tx) => sidecar.store.listRevisionsForPricing(tx, "", 10));
      assert.equal(revisions.length, 1);
      assert.equal(revisions[0]?.normStatus, "error");
      const priced = runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [] });
      assert.equal(priced.priced, 0);
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.countCostRows(tx, "priced")), 0);
    } finally { sidecar.database.close(); }
  });

  test("full audit renorms stored raw for revisions deleted from source", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-gone", FETCHED_AT);
    // Keep a surviving usage row in source; otherwise the explicit
    // empty-source guard correctly refuses to infer mass deletion.
    insertRawMessage(db, {
      id: "surviving-compaction",
      sessionId: "sess-gone",
      type: "compaction",
      timeMs: FETCHED_AT + 1000,
      data: JSON.stringify({ error: "no usage" }),
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const raw = JSON.stringify({
        model: { providerID: "opencode-go", id: "glm-5.3" },
        finish: "stop",
        time: { created: FETCHED_AT, completed: FETCHED_AT + 1000 },
      });
      sidecar.database.transaction((tx) => sidecar.store.insertRevision(tx, {
        deviceId: DEVICE, messageId: "gone-1", srcRowid: 42, sessionId: "sess-gone",
        sourceType: "assistant", seq: 1, timeCreatedMs: FETCHED_AT, timeUpdatedMs: FETCHED_AT,
        providerId: "opencode-go", modelId: "glm-5.3", rawDataJson: raw,
        rawHash: createHash("sha256").update(raw).digest("hex"),
        normVersion: "normgen-1", normStatus: "ok", tokenCounts: [],
      }));
      const result = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
        options: { fullResync: true },
      });
      assert.equal(result.revokedRevisions, 1);
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx)), 2);
      const norms = sidecar.database.transaction((tx) =>
        tx.query(
          `SELECT norm_version, norm_status FROM revision_norm
           WHERE revision_id = (
             SELECT revision_id FROM src_message_revision WHERE message_id = 'gone-1'
             ORDER BY rowid DESC LIMIT 1
           ) ORDER BY norm_version`,
          [],
          (r) => ({ v: String(r["norm_version"]), s: String(r["norm_status"]) }),
        ));
      assert.deepEqual(norms, [
        { v: "normgen-1", s: "ok" },
        { v: NORM_GENERATION, s: "error" },
      ]);
      runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [] });
      const attempts = sidecar.database.transaction((tx) =>
        tx.query(
          `SELECT p.reason FROM pricing_attempt p
           JOIN src_message_revision r USING (revision_id)
           WHERE r.message_id = 'gone-1'`,
          [],
          (r) => String(r["reason"]),
        ),
      );
      assert.deepEqual(attempts, ["unknown_token_semantics"]);
    } finally {
      sidecar.database.close();
    }
  });

  test("renorm from sanitized raw attaches error norm to the same revision, never a false new one", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-sanitized", FETCHED_AT);
    insertRawMessage(db, {
      id: "surviving-compaction",
      sessionId: "sess-sanitized",
      type: "compaction",
      timeMs: FETCHED_AT + 1000,
      data: JSON.stringify({ error: "no usage" }),
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const originalRaw = JSON.stringify({
        model: { providerID: "opencode-go", id: "glm-5.3" },
        tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
        time: { created: FETCHED_AT, completed: FETCHED_AT + 1000 },
      });
      let revisionId = "";
      sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, {
          deviceId: DEVICE, messageId: "imp-sanitized", srcRowid: 7, sessionId: "sess-sanitized",
          sourceType: "assistant", seq: 1, timeCreatedMs: FETCHED_AT, timeUpdatedMs: FETCHED_AT,
          providerId: "opencode-go", modelId: "glm-5.3", rawDataJson: "",
          rawHash: createHash("sha256").update(originalRaw).digest("hex"),
          normVersion: "normgen-1", normStatus: "ok",
          tokenCounts: [{ kind: "input", unit: "tokens", count: 100n }],
        });
        const rows = tx.query("SELECT revision_id FROM src_message_revision", [], (r) => String(r["revision_id"]));
        revisionId = rows[0] ?? "";
        tx.execute(
          "INSERT INTO msg_cost(revision_id, norm_version, algo_version, snapshot_id, exact_scaled_usd, pricing_basis, priced_at) VALUES (?, 'normgen-1', 'pricegen-policy1', 'snap', '500', 'at_time', ?)",
          [revisionId, FETCHED_AT + 5000],
        );
      });
      const result = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
        options: { fullResync: true },
      });
      assert.equal(result.revokedRevisions, 1);
      // No false new revision for the imported message; one surviving
      // source compaction was ingested to keep the empty-source guard off.
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx)), 2);
      const norms = sidecar.database.transaction((tx) =>
        tx.query(
          `SELECT norm_version, norm_status FROM revision_norm
           WHERE revision_id = ? ORDER BY norm_version`,
          [revisionId],
          (r) => ({ v: String(r["norm_version"]), s: String(r["norm_status"]) }),
        ));
      assert.deepEqual(norms, [
        { v: "normgen-1", s: "ok" },
        { v: NORM_GENERATION, s: "error" },
      ]);
      // The old priced fact remains displayable under its own generation.
      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.equal(facts.length, 1);
      assert.equal(fullExactOf(facts[0]), 500n);
      assert.equal(facts[0]?.algoVersion, "pricegen-policy1");
    } finally {
      sidecar.database.close();
    }
  });

  test("empty object and array are unknown, explicit zero counts remain valid", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-shapes", FETCHED_AT);
    for (const [id, tokens] of [["array", []], ["empty", {}], ["zero", { input: 0 }]] as const) {
      insertRawMessage(db, { id, sessionId: "sess-shapes", type: "assistant", timeMs: FETCHED_AT,
        data: JSON.stringify({ tokens }) });
    }
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const result = runIngest({ reader: new OpencodeDbReader(sourcePath), database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(result.normErrors, 2);
      const resultPrice = runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [] });
      assert.equal(resultPrice.unknown, 2);
      assert.equal(resultPrice.priced, 1);
    } finally { sidecar.database.close(); }
  });
  test("non-error assistant without tokens is a norm error; error turns and compaction stay no-usage", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-tokens", FETCHED_AT);
    const noTokens = (extra: Record<string, unknown>) =>
      JSON.stringify({
        model: { providerID: "opencode-go", id: "glm-5.3" },
        ...extra,
      });
    insertRawMessage(db, {
      id: "msg-no-tokens-ok", sessionId: "sess-tokens", type: "assistant",
      timeMs: FETCHED_AT + 1000, data: noTokens({ finish: "stop" }),
    });
    insertRawMessage(db, {
      id: "msg-no-tokens-error", sessionId: "sess-tokens", type: "assistant",
      timeMs: FETCHED_AT + 2000, data: noTokens({ finish: "error", error: { name: "AbortError" } }),
    });
    insertRawMessage(db, {
      id: "msg-compaction-no-tokens", sessionId: "sess-tokens", type: "compaction",
      timeMs: FETCHED_AT + 3000, data: noTokens({}),
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const report = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      assert.equal(report.normErrors, 1);
      const snapshot = loadFixtureSnapshot();
      sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
      const pricing = runPricing({
        database: sidecar.database, store: sidecar.store, snapshots: [snapshot],
      });
      // Error turn + compaction price as exact zero usage; the
      // non-error no-tokens row stays unknown, never a silent zero.
      assert.equal(pricing.priced, 2);
      assert.equal(pricing.unknown, 1);
    } finally {
      sidecar.database.close();
    }
  });
});

describe("ingest over a generated V2 database (WAL, spaces/cyrillic paths)", () => {
  test("reader accepts current, legacy and bare revert envelopes; missing boundaries are ignored", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    const specs = [
      ["revert-current", JSON.stringify({ source: "current", revert: { messageID: "u-current" } }), "u-current", 4],
      ["revert-legacy", JSON.stringify({ source: "legacy", revert: { messageID: "u-legacy" } }), "u-legacy", 5],
      ["revert-bare", JSON.stringify({ messageID: "u-bare" }), "u-bare", 6],
    ] as const;
    for (const [sessionId, revert, messageId, seq] of specs) {
      insertSession(db, sessionId, FETCHED_AT, { revert });
      insertRawMessage(db, {
        id: messageId,
        sessionId,
        type: "user",
        seq,
        timeMs: FETCHED_AT + seq,
        data: JSON.stringify({ text: "prompt" }),
      });
    }
    insertSession(db, "revert-missing", FETCHED_AT, {
      revert: JSON.stringify({ source: "current", revert: { messageID: "not-present" } }),
    });
    insertSession(db, "revert-invalid", FETCHED_AT, { revert: "{bad json" });
    insertSession(db, "revert-unknown-codec", FETCHED_AT, {
      revert: JSON.stringify({ source: "future", revert: { messageID: "unknown" } }),
    });
    db.close();

    const boundaries = new OpencodeDbReader(sourcePath).withSnapshot((snap) =>
      snap.readRevertBoundaries(),
    );
    assert.deepEqual(
      [...boundaries].sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
      [
        { sessionId: "revert-bare", boundarySeq: 6 },
        { sessionId: "revert-current", boundarySeq: 4 },
        { sessionId: "revert-legacy", boundarySeq: 5 },
      ],
    );
  });

  test("ingests usage rows, is idempotent, tail update appends a revision", () => {
    const root = tmpRoot();
    const cyrillicDir = join(root, "проект с пробелами");
    const sourcePath = join(cyrillicDir, "opencode.db");
    const sidecarPath = join(cyrillicDir, "sidecar", "modeltally.db");
    const sourceDb = createSourceDb(sourcePath);
    seedMessages(sourceDb);

    const sidecar = openSidecar(sidecarPath, { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      const first = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(first.revisionsInserted, 5); // 4 usage + compaction, user excluded... plus before-snapshot = 5 usage rows
      assert.equal(first.normErrors, 0);

      const second = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(second.revisionsInserted, 0);
      assert.equal(second.fingerprintChanged, false); // identity stable, cursor path

      const countAfterTwo = sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx));
      assert.equal(countAfterTwo, 5);

      // Live writer updates msg-glm in place (same rowid, new tokens).
      const updated = JSON.stringify({
        model: { id: "glm-5.3", providerID: "opencode-go" },
        tokens: { input: 222_000, output: 33_000, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { created: Date.UTC(2026, 0, 7, 12), completed: Date.UTC(2026, 0, 7, 12, 1) },
      });
      sourceDb.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'msg-glm'")
        .run(updated, Date.UTC(2026, 0, 7, 15));

      const third = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      // WAL changed but source identity did not: cursor retained,
      // the in-place update is caught by the tail/watermark passes.
      assert.equal(third.fingerprintChanged, false);
      assert.equal(third.revisionsInserted, 1);
      const countAfterUpdate = sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx));
      assert.equal(countAfterUpdate, 6);
    } finally {
      sidecar.database.close();
      sourceDb.close();
    }
  });

  test("dry-run writes nothing", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    seedMessages(db);
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const report = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
        options: { dryRun: true },
      });
      assert.equal(report.dryRun, true);
      assert.equal(report.revisionsInserted, 5);
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx)), 0);
    } finally {
      sidecar.database.close();
    }
  });

  test("live writer: rows committed between ingests are picked up by cursor", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const writer = createSourceDb(sourcePath);
    insertSession(writer, "s-live", FETCHED_AT);
    insertMessage(writer, {
      id: "live-1", sessionId: "s-live", providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: FETCHED_AT + 1000, tokens: { input: 10 },
    });
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      const first = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(first.revisionsInserted, 1);
      insertMessage(writer, {
        id: "live-2", sessionId: "s-live", providerId: "opencode-go", modelId: "glm-5.3",
        timeCreatedMs: FETCHED_AT + 2000, tokens: { input: 20 },
      });
      const second = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(second.revisionsInserted, 1);
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx)), 2);
    } finally {
      sidecar.database.close();
      writer.close();
    }
  });

  test("kill between chunk insert and cursor write rolls back both", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      assert.throws(() =>
        sidecar.database.transaction((tx) => {
          sidecar.store.insertRevision(tx, {
            deviceId: DEVICE, messageId: "m1", srcRowid: 1, sessionId: "s1",
            sourceType: "assistant", seq: 1, timeCreatedMs: 1, timeUpdatedMs: 1,
            rawDataJson: "{}", rawHash: "h1", normVersion: "v1", normStatus: "ok",
            tokenCounts: [],
          });
          sidecar.store.setIngestState(tx, DEVICE, {
            cursorRowid: 1, updatedWatermarkMs: 0, identityJson: "{}", changeJson: "{}",
          });
          throw new Error("simulated kill");
        }),
      );
      const after = sidecar.database.transaction((tx) => ({
        revisions: sidecar.store.countRevisions(tx),
        state: sidecar.store.getIngestState(tx, DEVICE),
      }));
      assert.equal(after.revisions, 0);
      assert.equal(after.state, undefined);
    } finally {
      sidecar.database.close();
    }
  });

  test("old-row update beyond the last-300 tail is caught by the watermark pass", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-bulk", FETCHED_AT);
    for (let i = 0; i < 350; i++) {
      insertMessage(db, {
        id: `bulk-${i}`, sessionId: "sess-bulk", providerId: "opencode-go",
        modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + (i + 1) * 60_000,
        tokens: { input: 10 },
      });
    }
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      const first = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(first.revisionsInserted, 350);
      // Old row updated in place at +355m (within previous watermark
      // overlap), plus one brand-new row at +500m advancing the watermark.
      const updatedData = JSON.stringify({
        model: { id: "glm-5.3", providerID: "opencode-go" },
        tokens: { input: 999, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { created: FETCHED_AT + 60_000, completed: FETCHED_AT + 355 * 60_000 },
      });
      db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'bulk-0'")
        .run(updatedData, FETCHED_AT + 355 * 60_000);
      insertMessage(db, {
        id: "bulk-new", sessionId: "sess-bulk", providerId: "opencode-go",
        modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 500 * 60_000,
        tokens: { input: 10 },
      });
      const second = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(second.fingerprintChanged, false);
      assert.equal(second.revisionsInserted, 2); // new row + updated old row
    } finally {
      sidecar.database.close();
      db.close();
    }
  });

  test("updated-since pass paginates instead of stopping at a cap", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-page", FETCHED_AT);
    // 2100 rows within 35 minutes: all inside the 1h overlap window.
    for (let i = 0; i < 2100; i++) {
      insertMessage(db, {
        id: `page-${i}`, sessionId: "sess-page", providerId: "opencode-go",
        modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + (i + 1) * 1000,
        tokens: { input: 10 },
      });
    }
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      const opts = { updatedBatchSize: 1000 };
      const first = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE, options: opts });
      assert.equal(first.revisionsInserted, 2100);
      // The oldest row (first in updated order would be page-0 after
      // its update jumps it to the END of the updated ordering —
      // beyond a single 1000-row batch capped implementation).
      const updatedData = JSON.stringify({
        model: { id: "glm-5.3", providerID: "opencode-go" },
        tokens: { input: 777, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { created: FETCHED_AT + 1000, completed: FETCHED_AT + 2200 * 1000 },
      });
      db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'page-0'")
        .run(updatedData, FETCHED_AT + 2200 * 1000);
      insertMessage(db, {
        id: "page-new", sessionId: "sess-page", providerId: "opencode-go",
        modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 2300 * 1000,
        tokens: { input: 10 },
      });
      const second = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE, options: opts });
      assert.equal(second.revisionsInserted, 2); // updated page-0 + new row
    } finally {
      sidecar.database.close();
      db.close();
    }
  });

  test("snapshot refetch preserves fetched_at (in-effect key) and updates last_seen", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const mk = (fetchedAtMs: number, hash: string, seed: number) => ({
        id: createUlid(fetchedAtMs, new Uint8Array(10).fill(seed)),
        sourceKind: "go" as const, sourceUrl: "https://example.invalid/models",
        fetchedAtMs, contentHash: hash, models: [],
      });
      sidecar.database.transaction((tx) => {
        assert.equal(sidecar.store.saveSnapshot(tx, mk(1000, "hash-a", 1)), true);
        assert.equal(sidecar.store.saveSnapshot(tx, mk(3000, "hash-b", 2)), true);
        // Refetch of A at t=5000 (new ULID, same content hash)
        assert.equal(sidecar.store.saveSnapshot(tx, mk(5000, "hash-a", 3)), false);
      });
      const snaps = sidecar.database.transaction((tx) => sidecar.store.listSnapshots(tx));
      const a = snaps.find((s) => s.contentHash === "hash-a");
      assert.equal(a?.fetchedAtMs, 1000);
      assert.equal(a?.lastSeenAtMs, 5000);
      // Historical lookup at t=2000 must still find A.
      assert.equal(snapshotInEffectAt(snaps, 2000)?.contentHash, "hash-a");
    } finally {
      sidecar.database.close();
    }
  });

  test("facts view prefers at_time over retroactive/fallback rows (no double count)", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const revisionId = sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, {
          deviceId: DEVICE, messageId: "m-basis", srcRowid: 1, sessionId: "s1",
          sourceType: "assistant", seq: 1, timeCreatedMs: 1000, timeUpdatedMs: 1000,
          providerId: "opencode-go", modelId: "glm-5.3",
          rawDataJson: "{}", rawHash: "hb", normVersion: NORM_GENERATION,
          normStatus: "ok", tokenCounts: [],
        });
        const factsStart = sidecar.store.listRevisionsForPricing(tx, "", 10);
        return factsStart[0]?.revisionId as never;
      });
      sidecar.database.transaction((tx) => {
        for (const [basis, amount] of [
          ["fallback_assumption", 555n],
          ["retroactive_estimate", 999n],
          ["at_time", 100n],
        ] as const) {
          sidecar.store.insertCostRow(tx, {
            revisionId, normVersion: NORM_GENERATION,
            algoVersion: PRICE_GENERATION,
            exactScaledUsd: amount, pricingBasis: basis,
            linesJson: fullLinesJson(amount),
          });
        }
      });
      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.equal(facts.length, 1);
      assert.equal(fullExactOf(facts[0]), 100n);
      assert.equal(facts[0]?.pricingBasis, "at_time");

      // A newer revision of the same message supersedes the old one
      // in the facts view (no double count from mid-stream ingests).
      const rev2 = sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, {
          deviceId: DEVICE, messageId: "m-basis", srcRowid: 1, sessionId: "s1",
          sourceType: "assistant", seq: 1, timeCreatedMs: 1000, timeUpdatedMs: 2000,
          providerId: "opencode-go", modelId: "glm-5.3",
          rawDataJson: "{}", rawHash: "h2", normVersion: NORM_GENERATION,
          normStatus: "ok", tokenCounts: [],
        });
        return sidecar.store.listRevisionsForPricing(tx, "", 10)
          .find((r) => r.messageId === "m-basis" && r.revisionId !== revisionId)?.revisionId as never;
      });
      sidecar.database.transaction((tx) =>
        sidecar.store.insertCostRow(tx, {
          revisionId: rev2, normVersion: NORM_GENERATION,
          algoVersion: PRICE_GENERATION,
          exactScaledUsd: 200n, pricingBasis: "at_time",
          linesJson: fullLinesJson(200n),
        }),
      );
      const facts2 = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.equal(facts2.length, 1);
      assert.equal(fullExactOf(facts2[0]), 200n);
    } finally {
      sidecar.database.close();
    }
  });

  test("export/import round-trip is idempotent", async () => {
    const { buildExportEnvelope, verifyExportEnvelope } =
      await import("../../src/core/export.js");
    const { createHash } = await import("node:crypto");
    const hash = (t: string) => createHash("sha256").update(t).digest("hex");
    const root = tmpRoot();
    const source = openSidecar(join(root, "a.db"), { create: true });
    const target = openSidecar(join(root, "b.db"), { create: true });
    try {
      const snapshot = loadFixtureSnapshot();
      source.database.transaction((tx) => {
        source.store.saveSnapshot(tx, snapshot);
        source.store.insertRevision(tx, {
          deviceId: DEVICE, messageId: "m-export", srcRowid: 1, sessionId: "s1",
          sourceType: "assistant", seq: 1, timeCreatedMs: 1000, timeUpdatedMs: 1000,
          providerId: "opencode-go", modelId: "glm-5.3",
          rawDataJson: JSON.stringify({ secret: "must-not-export" }),
          rawHash: "hx", normVersion: NORM_GENERATION, normStatus: "ok",
          tokenCounts: [{ kind: "input", unit: "tokens", count: 10n }],
        });
      });
      const revId = source.database.transaction((tx) =>
        source.store.listRevisionsForPricing(tx, "", 1),
      )[0]?.revisionId as never;
      source.database.transaction((tx) =>
        source.store.insertCostRow(tx, {
          revisionId: revId, normVersion: NORM_GENERATION,
          algoVersion: PRICE_GENERATION,
          exactScaledUsd: 100n, pricingBasis: "at_time",
          linesJson: fullLinesJson(100n, 10n, 10n),
        }),
      );
      source.database.transaction((tx) =>
        source.store.upsertSession(tx, DEVICE, {
          id: "s1", projectId: "p1", forkSessionId: "parent-1",
          title: "SECRET TITLE", directory: "/secret/path",
          timeCreatedMs: 1000, timeUpdatedMs: 1000,
        }),
      );
      const payload = source.database.transaction((tx) => source.store.exportTables(tx));
      assert.equal(JSON.stringify(payload).includes("must-not-export"), false);
      assert.equal(JSON.stringify(payload).includes("SECRET TITLE"), false);
      assert.equal(JSON.stringify(payload).includes("/secret/path"), false);
      const exportedSessions = payload["src_session"] as Array<Record<string, unknown>>;
      assert.equal(exportedSessions.length, 1);
      assert.equal(exportedSessions[0]?.["fork_session_id"], "parent-1");
      const envelope = buildExportEnvelope({
        deviceId: DEVICE, cursor: "1", exportedAtMs: 2000, payload, hash,
      });
      assert.equal(verifyExportEnvelope(envelope, hash), true);

      const first = target.database.transaction((tx) =>
        target.store.importTables(tx, payload),
      );
      assert.ok((first["msg_cost"] ?? 0) > 0);
      assert.ok((first["price_snapshot"] ?? 0) > 0);
      assert.equal(first["src_session"], 1);
      const second = target.database.transaction((tx) =>
        target.store.importTables(tx, payload),
      );
      for (const [table, n] of Object.entries(second)) {
        if (table.endsWith("_dropped_existing_snapshot")) continue;
        assert.equal(n, 0, `second import inserted into ${table}`);
      }
      assert.equal(second["price_rate_dropped_existing_snapshot"], payload["price_rate"]?.length);
      const facts = target.database.transaction((tx) => target.store.listPricedFacts(tx));
      assert.equal(facts.length, 1);
      const report = JSON.parse(execFileSync(process.execPath, [
        join(process.cwd(), "dist", "src", "cli", "main.js"), "report",
        "--db", join(root, "absent-source.db"), "--sidecar", join(root, "b.db"),
      ], { encoding: "utf8", env: { ...process.env, MODELTALLY_GO_API_KEY: "" } })) as {
        coverage: { devicesIncluded: string[] };
      };
      assert.deepEqual(report.coverage.devicesIncluded, [DEVICE]);
    } finally {
      source.database.close();
      target.database.close();
    }
  });

  test("fork copies are excluded from facts; deleted source rows are revoked on ordinary ingest", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-parent", FETCHED_AT);
    insertSession(db, "sess-fork", FETCHED_AT + 100_000, {
      forkSessionId: "sess-parent",
      forkBoundary: "msg-copied",
    });
    // Copied pre-fork history inside the fork session (time before fork creation)
    insertMessage(db, {
      id: "msg-copied", sessionId: "sess-fork", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 1000, tokens: { input: 5000 },
    });
    // Genuinely new work after the fork
    insertMessage(db, {
      id: "msg-after-fork", sessionId: "sess-fork", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 200_000, tokens: { input: 7000 },
    });
    insertMessage(db, {
      id: "msg-will-delete", sessionId: "sess-parent", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 3000, tokens: { input: 9000 },
    });
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      const snapshot = loadFixtureSnapshot();
      sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
      runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [snapshot] });
      const facts1 = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.deepEqual(
        facts1.map((f) => f.messageId).sort(),
        ["msg-after-fork", "msg-will-delete"],
      );
      const lastFullResyncBefore = sidecar.database.transaction((tx) =>
        sidecar.store.getIngestState(tx, DEVICE)?.lastFullResyncAt,
      );
      const stableIngest = runIngest({
        reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      assert.equal(stableIngest.fingerprintChanged, false);
      assert.equal(stableIngest.revokedRevisions, 0);
      assert.equal(
        sidecar.database.transaction((tx) =>
          sidecar.store.getIngestState(tx, DEVICE)?.lastFullResyncAt,
        ),
        lastFullResyncBefore,
      );
      // Delete a source row, then ordinary ingest: the revision is revoked
      // (active-content divergence) but STAYS in quota facts — the
      // provider already billed it; deleting locally is not a refund.
      db.prepare("DELETE FROM session_message WHERE id = 'msg-will-delete'").run();
      const ingest = runIngest({
        reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      assert.equal(ingest.revokedRevisions, 1);
      const facts2 = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.deepEqual(
        facts2.map((f) => f.messageId).sort(),
        ["msg-after-fork", "msg-will-delete"],
      );
    } finally {
      sidecar.database.close();
      db.close();
    }
  });

  test("ordinary ingest revokes only this device's missing revisions", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-device-revoke", FETCHED_AT);
    insertMessage(db, {
      id: "source-live", sessionId: "sess-device-revoke",
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: FETCHED_AT + 1000, tokens: { input: 10 },
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const importedDevice = asDeviceId(createUlid(FETCHED_AT, new Uint8Array(10).fill(8)));
    const raw = JSON.stringify({ tokens: { input: 1 } });
    try {
      sidecar.database.transaction((tx) => {
        for (const [deviceId, messageId, rowid] of [
          [DEVICE, "missing-local", 101],
          [importedDevice, "missing-imported", 102],
        ] as const) {
          sidecar.store.insertRevision(tx, {
            deviceId,
            messageId,
            srcRowid: rowid,
            sessionId: "sess-device-revoke",
            sourceType: "assistant",
            seq: rowid,
            timeCreatedMs: FETCHED_AT + 10_000,
            timeUpdatedMs: FETCHED_AT + 10_000,
            providerId: "opencode-go",
            modelId: "glm-5.3",
            rawDataJson: raw,
            rawHash: createHash("sha256").update(raw).digest("hex"),
            normVersion: NORM_GENERATION,
            normStatus: "ok",
            tokenCounts: [],
          });
        }
      });
      const report = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database,
        store: sidecar.store,
        deviceId: DEVICE,
      });
      assert.equal(report.revokedRevisions, 1);
      const statuses = sidecar.database.transaction((tx) =>
        tx.query(
          "SELECT device_id, message_id, revoked_at FROM src_message_revision WHERE message_id IN ('missing-local', 'missing-imported') ORDER BY message_id",
          [],
          (row) => ({
            deviceId: String(row["device_id"]),
            messageId: String(row["message_id"]),
            revoked: row["revoked_at"] !== null,
          }),
        ),
      );
      assert.deepEqual(statuses, [
        { deviceId: importedDevice, messageId: "missing-imported", revoked: false },
        { deviceId: DEVICE, messageId: "missing-local", revoked: true },
      ]);
    } finally {
      sidecar.database.close();
    }
  });

  test("empty-source guard reports a warning instead of revoking active local history", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const raw = JSON.stringify({ tokens: { input: 1 } });
    try {
      sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, {
          deviceId: DEVICE,
          messageId: "keep-on-empty-source",
          srcRowid: 44,
          sessionId: "empty-source-session",
          sourceType: "assistant",
          seq: 1,
          timeCreatedMs: FETCHED_AT,
          timeUpdatedMs: FETCHED_AT,
          providerId: "opencode-go",
          modelId: "glm-5.3",
          rawDataJson: raw,
          rawHash: createHash("sha256").update(raw).digest("hex"),
          normVersion: NORM_GENERATION,
          normStatus: "ok",
          tokenCounts: [],
        });
      });
      const report = runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database,
        store: sidecar.store,
        deviceId: DEVICE,
      });
      assert.equal(report.revokedRevisions, 0);
      assert.match(report.revocationWarning ?? "", /skipping revocation/);
      assert.equal(
        sidecar.database.transaction((tx) => sidecar.store.countRevokedRevisions(tx)),
        0,
      );
    } finally {
      sidecar.database.close();
    }
  });

  test("fork guard survives export/import to a fresh sidecar", async () => {
    const { buildExportEnvelope } = await import("../../src/core/export.js");
    const { createHash } = await import("node:crypto");
    const hash = (t: string) => createHash("sha256").update(t).digest("hex");
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "fork-parent", FETCHED_AT);
    insertSession(db, "fork-child", FETCHED_AT + 100_000, {
      forkSessionId: "fork-parent",
      forkBoundary: "msg-old",
    });
    insertMessage(db, {
      id: "msg-old", sessionId: "fork-child", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 1000, tokens: { input: 5000 },
    });
    insertMessage(db, {
      id: "msg-new", sessionId: "fork-child", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 200_000, tokens: { input: 7000 },
    });
    db.close();
    const a = openSidecar(join(root, "a.db"), { create: true });
    const b = openSidecar(join(root, "b.db"), { create: true });
    try {
      const snapshot = loadFixtureSnapshot();
      a.database.transaction((tx) => a.store.saveSnapshot(tx, snapshot));
      runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: a.database, store: a.store, deviceId: DEVICE,
      });
      runPricing({ database: a.database, store: a.store, snapshots: [snapshot] });
      const payload = a.database.transaction((tx) => a.store.exportTables(tx));
      const envelope = buildExportEnvelope({
        deviceId: DEVICE, cursor: "0", exportedAtMs: Date.now(), payload, hash,
      });
      b.database.transaction((tx) => b.store.importTables(tx, envelope.payload as Record<string, unknown[]>));
      const factsB = b.database.transaction((tx) => b.store.listPricedFacts(tx));
      assert.deepEqual(factsB.map((f) => f.messageId), ["msg-new"]);
    } finally {
      a.database.close();
      b.database.close();
    }
  });

  test("read-only open of an outdated sidecar fails explicitly", () => {
    const root = tmpRoot();
    const path = join(root, "old.db");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('layout', 'old-layout');
      CREATE TABLE msg_cost (revision_id TEXT NOT NULL, norm_version TEXT NOT NULL,
        algo_version TEXT NOT NULL, snapshot_id TEXT, plan_version_id TEXT,
        status TEXT NOT NULL, unknown_reason TEXT, exact_scaled_usd TEXT,
        lines_json TEXT, priced_at INTEGER NOT NULL);
      CREATE TABLE price_snapshot (id TEXT PRIMARY KEY, source_kind TEXT NOT NULL,
        source_url TEXT NOT NULL, fetched_at INTEGER NOT NULL, content_hash TEXT NOT NULL);
    `);
    old.close();
    assert.throws(
      () => openSidecar(path, { create: false }),
      /unsupported layout old-layout; export data first, then rebuild the sidecar from source/,
    );
    // No migrations: create=true rejects old schemas too, file untouched.
    const before = createHash("sha256").update(readFileSync(path)).digest("hex");
    assert.throws(
      () => openSidecar(path, { create: true }),
      /unsupported layout old-layout; export data first, then rebuild the sidecar from source/,
    );
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), before);
  });

  test("writable open preserves derived rows of other generations (tariff-era history)", () => {
    const root = tmpRoot();
    const path = join(root, "purge.db");
    const sidecar = openSidecar(path, { create: true });
    let revisionId = "";
    try {
      sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, {
          deviceId: DEVICE, messageId: "purge-1", srcRowid: 1, sessionId: "s",
          sourceType: "assistant", seq: 0, timeCreatedMs: FETCHED_AT, timeUpdatedMs: FETCHED_AT,
          providerId: "opencode-go", modelId: "glm-5.3", rawDataJson: "{}", rawHash: "purge-hash",
          normVersion: NORM_GENERATION, normStatus: "ok",
          tokenCounts: [{ kind: "input", unit: "tokens", count: 5n }],
        });
        const rows = tx.query(
          "SELECT revision_id FROM src_message_revision", [],
          (r) => String(r["revision_id"]),
        );
        revisionId = rows[0] ?? "";
        tx.execute(
          "INSERT INTO msg_cost(revision_id, norm_version, algo_version, snapshot_id, exact_scaled_usd, pricing_basis, priced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [revisionId, NORM_GENERATION, PRICE_GENERATION, "snap", "100", "at_time", FETCHED_AT],
        );
      });
    } finally {
      sidecar.database.close();
    }
    assert.ok(revisionId);
    const raw = new DatabaseSync(path);
    raw.prepare("INSERT INTO revision_norm VALUES (?, 'old-norm', 'ok', ?)").run(revisionId, FETCHED_AT);
    raw.prepare("INSERT INTO token_count VALUES (?, 'old-norm', 'input', 'tokens', 7)").run(revisionId);
    raw.prepare("INSERT INTO msg_cost(revision_id, norm_version, algo_version, snapshot_id, exact_scaled_usd, pricing_basis, priced_at) VALUES (?, 'old-norm', 'old-algo', 'snap', '200', 'at_time', ?)")
      .run(revisionId, FETCHED_AT);
    raw.prepare("INSERT INTO pricing_attempt(revision_id, norm_version, algo_version, snapshot_id, pricing_basis, reason, attempted_at) VALUES (?, 'old-norm', 'old-algo', 'snap', 'at_time', 'unknown_model', ?)")
      .run(revisionId, FETCHED_AT);
    raw.prepare("INSERT INTO pricing_attempt(revision_id, norm_version, algo_version, snapshot_id, pricing_basis, reason, attempted_at) VALUES (?, ?, ?, 'snap', 'at_time', 'unknown_model', ?)")
      .run(revisionId, NORM_GENERATION, PRICE_GENERATION, FETCHED_AT);
    raw.close();
    const reopened = openSidecar(path, { create: true });
    reopened.database.close();
    const check = new DatabaseSync(path, { readOnly: true });
    const counts = check.prepare(
      `SELECT
        (SELECT COUNT(*) FROM token_count) tokens,
        (SELECT COUNT(*) FROM token_count WHERE norm_version = '${NORM_GENERATION}') tokensCurrent,
        (SELECT COUNT(*) FROM revision_norm) norms,
        (SELECT COUNT(*) FROM msg_cost) costs,
        (SELECT COUNT(*) FROM pricing_attempt) attempts`,
    ).get() as Record<string, number>;
    check.close();
    // Old-generation rows are historical facts of their tariff era:
    // opening must not delete them. Current-generation views filter
    // by stamp; the old rows simply remain stored alongside.
    assert.deepEqual({ ...counts }, { tokens: 2, tokensCurrent: 1, norms: 2, costs: 2, attempts: 2 });
  });

  test("priced facts display under their first-priced generation; retroactive-only prefers latest", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const ids = new Map<string, string>();
      sidecar.database.transaction((tx) => {
        for (const [messageId, ts] of [["era-old", FETCHED_AT], ["era-retro", FETCHED_AT + 1000], ["era-only-old", FETCHED_AT + 2000]] as const) {
          sidecar.store.insertRevision(tx, {
            deviceId: DEVICE, messageId, srcRowid: 1, sessionId: "s-era",
            sourceType: "assistant", seq: 0, timeCreatedMs: ts, timeUpdatedMs: ts,
            providerId: "opencode-go", modelId: "glm-5.3", rawDataJson: "{}", rawHash: `h-${messageId}`,
            normVersion: NORM_GENERATION, normStatus: "ok", tokenCounts: [],
          });
        }
        for (const r of tx.query("SELECT revision_id, message_id FROM src_message_revision", [], (x) => ({
          id: String(x["revision_id"]), m: String(x["message_id"]),
        }))) ids.set(r.m, r.id);
        const cost = (mid: string, algo: string, norm: string, exact: string, basis: string, at: number) =>
          tx.execute(
            "INSERT INTO msg_cost(revision_id, norm_version, algo_version, snapshot_id, exact_scaled_usd, pricing_basis, priced_at, lines_json) VALUES (?, ?, ?, 'snap', ?, ?, ?, ?)",
            [
              ids.get(mid) as string, norm, algo, exact, basis, at,
              algo === PRICE_GENERATION ? fullLinesJson(BigInt(exact)) : null,
            ],
          );
        cost("era-old", "pricing-v1", "go-tokens-v1", "100", "at_time", FETCHED_AT + 10_000);
        cost("era-old", PRICE_GENERATION, NORM_GENERATION, "200", "at_time", FETCHED_AT + 20_000);
        cost("era-retro", "pricing-v1", "go-tokens-v1", "100", "retroactive_estimate", FETCHED_AT + 10_000);
        cost("era-retro", PRICE_GENERATION, NORM_GENERATION, "200", "retroactive_estimate", FETCHED_AT + 20_000);
        cost("era-only-old", "pricing-v1", "go-tokens-v1", "300", "at_time", FETCHED_AT + 10_000);
      });
      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      const byMsg = new Map(facts.map((f) => [f.messageId, f]));
      assert.equal(fullExactOf(byMsg.get("era-old")), 100n);
      assert.equal(byMsg.get("era-old")?.algoVersion, "pricing-v1");
      assert.equal(byMsg.get("era-old")?.normVersion, "go-tokens-v1");
      assert.equal(fullExactOf(byMsg.get("era-retro")), 200n);
      assert.equal(byMsg.get("era-retro")?.algoVersion, PRICE_GENERATION);
      assert.equal(fullExactOf(byMsg.get("era-only-old")), 300n);
      const currentOnly = sidecar.database.transaction((tx) =>
        sidecar.store.listPricedFacts(tx, { algoVersion: PRICE_GENERATION, normVersion: NORM_GENERATION }),
      );
      const currentByMsg = new Map(currentOnly.map((f) => [f.messageId, f]));
      assert.equal(fullExactOf(currentByMsg.get("era-old")), 200n);
      assert.equal(currentByMsg.has("era-only-old"), false);
      const breakdown = sidecar.database.transaction((tx) => sidecar.store.generationBreakdown(tx));
      assert.deepEqual(
        breakdown.map((g) => [g.algoVersion, g.rows]),
        [[PRICE_GENERATION, 2], ["pricing-v1", 3]],
      );
    } finally {
      sidecar.database.close();
    }
  });

  test("pre-layout sidecar without layout stamp is rejected, never adopted", () => {
    const root = tmpRoot();
    const path = join(root, "pre-layout.db");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '2');
      CREATE TABLE msg_cost (revision_id TEXT NOT NULL);
    `);
    old.close();
    const before = createHash("sha256").update(readFileSync(path)).digest("hex");
    assert.throws(() => openSidecar(path, { create: true }), /unsupported layout <missing>; export data first/);
    assert.equal(createHash("sha256").update(readFileSync(path)).digest("hex"), before);
  });

  test("fullResync option forces an audit pass without duplicating revisions", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-audit", FETCHED_AT);
    insertMessage(db, {
      id: "audit-1", sessionId: "sess-audit", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 1000, tokens: { input: 10 },
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const reader = new OpencodeDbReader(sourcePath);
      const base = { reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE };
      assert.equal(runIngest(base).revisionsInserted, 1);
      const audit = runIngest({ ...base, options: { fullResync: true } });
      assert.equal(audit.fingerprintChanged, true);
      assert.equal(audit.revisionsInserted, 0);
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.countRevisions(tx)), 1);
    } finally {
      sidecar.database.close();
    }
  });

  test("crash mid-resync keeps the old source identity so the revoke audit reruns", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-crash", FETCHED_AT);
    for (const [i, id] of ["msg-keep", "msg-third", "msg-delete"].entries()) {
      insertMessage(db, {
        id, sessionId: "sess-crash", providerId: "opencode-go",
        modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 1000 * (i + 1), tokens: { input: 10 },
      });
    }
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      // Simulate a replaced source file: tamper the stored identity,
      // then delete one source row so the audit has work to do.
      const staleIdentity = JSON.stringify({
        schemaHash: "stale-old", userVersion: 0, headerSchemaCookie: 0, fileInode: 0,
      });
      sidecar.database.transaction((tx) => {
        const st = sidecar.store.getIngestState(tx, DEVICE);
        assert.ok(st);
        sidecar.store.setIngestState(tx, DEVICE, { ...st, identityJson: staleIdentity });
      });
      db.prepare("DELETE FROM session_message WHERE id = 'msg-delete'").run();
      // Crash after the first chunk commit of the resync.
      let inserts = 0;
      const crashing = new Proxy(sidecar.store, {
        get(target, prop) {
          if (prop === "insertRevision") {
            return (...args: unknown[]) => {
              inserts++;
              if (inserts > 1) throw new Error("simulated crash");
              return (target.insertRevision as (...a: unknown[]) => unknown)(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      assert.throws(
        () => runIngest({
          reader, database: sidecar.database, store: crashing as typeof sidecar.store,
          deviceId: DEVICE, options: { chunkSize: 1 },
        }),
        /simulated crash/,
      );
      // Identity must still be the stale one: the resync did not
      // silently mark itself complete before the revoke audit.
      const afterCrash = sidecar.database.transaction((tx) =>
        sidecar.store.getIngestState(tx, DEVICE),
      );
      assert.equal(afterCrash?.identityJson, staleIdentity);
      // The next clean run re-detects the change and revokes.
      const audit = runIngest({
        reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      assert.equal(audit.fingerprintChanged, true);
      assert.equal(audit.revokedRevisions, 1);
    } finally {
      sidecar.database.close();
      db.close();
    }
  });

  test("interrupted explicit full audit retries even when identity is unchanged", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-audit", FETCHED_AT);
    for (const id of ["keep1", "keep2", "deleted"]) {
      insertMessage(db, { id, sessionId: "sess-audit", providerId: "opencode-go",
        modelId: "glm-5.3", timeCreatedMs: FETCHED_AT, tokens: { input: 10 } });
    }
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const base = { reader: new OpencodeDbReader(sourcePath), database: sidecar.database, store: sidecar.store, deviceId: DEVICE };
    try {
      runIngest(base);
      db.prepare("DELETE FROM session_message WHERE id = ?").run("deleted");
      let calls = 0;
      const crashing = new Proxy(sidecar.store, {
        get(target, prop) {
          if (prop === "insertRevision") return (...args: Parameters<typeof target.insertRevision>) => {
            if (++calls > 1) throw new Error("audit crash");
            return target.insertRevision(...args);
          };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      assert.throws(() => runIngest({ ...base, store: crashing, options: { fullResync: true, chunkSize: 1 } }), /audit crash/);
      assert.equal(sidecar.database.transaction((tx) => sidecar.store.getIngestState(tx, DEVICE)?.lastFullResyncAt), -1);
      const resumed = runIngest(base);
      assert.equal(resumed.fingerprintChanged, true);
      assert.equal(resumed.revokedRevisions, 1);
      assert.notEqual(sidecar.database.transaction((tx) => sidecar.store.getIngestState(tx, DEVICE)?.lastFullResyncAt), -1);
    } finally { sidecar.database.close(); db.close(); }
  });

  test("clock moving backwards on an updated row is still caught within overlap", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-skew", FETCHED_AT);
    insertMessage(db, {
      id: "skew-1", sessionId: "sess-skew", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 60_000, tokens: { input: 10 },
    });
    insertMessage(db, {
      id: "skew-2", sessionId: "sess-skew", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 120_000, tokens: { input: 10 },
    });
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    const reader = new OpencodeDbReader(sourcePath);
    try {
      runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      // time_updated moves BACKWARD (+60k -> +30k) with changed data.
      const updated = JSON.stringify({
        model: { id: "glm-5.3", providerID: "opencode-go" },
        tokens: { input: 4242, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { created: FETCHED_AT + 60_000, completed: FETCHED_AT + 30_000 },
      });
      db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'skew-1'")
        .run(updated, FETCHED_AT + 30_000);
      const second = runIngest({ reader, database: sidecar.database, store: sidecar.store, deviceId: DEVICE });
      assert.equal(second.revisionsInserted, 1);
    } finally {
      sidecar.database.close();
      db.close();
    }
  });

  test("sync command runs ingest+price+reconcile end to end (offline, seeded snapshots)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    const msgNow = Date.now();
    insertSession(db, "sess-sync", msgNow - 7200_000);
    insertMessage(db, {
      id: "sync-go", sessionId: "sess-sync", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: msgNow - 3600_000, tokens: { input: 100_000, output: 10_000 },
    });
    insertMessage(db, {
      id: "sync-zen", sessionId: "sess-sync", providerId: "opencode",
      modelId: "zen-test-sonnet", timeCreatedMs: msgNow - 3300_000, tokens: { input: 50_000, output: 5_000 },
    });
    insertMessage(db, {
      id: "sync-byok", sessionId: "sess-sync", providerId: "anthropic",
      modelId: "claude-test", timeCreatedMs: msgNow - 3000_000, tokens: { input: 80_000, output: 8_000 },
    });
    db.close();
    const sidecarPath = join(root, "sidecar.db");
    const sidecar = openSidecar(sidecarPath, { create: true });
    const now = Date.now();
    const loadJson = (name: string) =>
      JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", name), "utf8")) as unknown;
    const goSnap = loadFixtureSnapshot();
    const zenSnap = parseOpenAiCatalog({
      payload: loadJson("catalog-zen-truncated.json"),
      sourceKind: "zen", providerId: "opencode",
      sourceUrl: "https://example.invalid/zen/models",
      fetchedAtMs: now, contentHash: "zen-seed", snapshotId: createUlid(now, new Uint8Array(10).fill(5)),
    });
    const mdSnap = parseModelsDevCatalog({
      payload: loadJson("catalog-modelsdev-truncated.json"),
      sourceUrl: "https://example.invalid/api.json",
      fetchedAtMs: now, contentHash: "md-seed", snapshotId: createUlid(now, new Uint8Array(10).fill(6)),
    });
    sidecar.database.transaction((tx) => {
      sidecar.store.saveSnapshot(tx, { ...goSnap, fetchedAtMs: now });
      sidecar.store.saveSnapshot(tx, zenSnap);
      sidecar.store.saveSnapshot(tx, mdSnap);
    });
    sidecar.database.close();
    const usageFile = join(root, "usage.json");
    writeFileSync(usageFile, JSON.stringify({
      capturedAtMs: now,
      windows: [
        { key: "rolling", status: "ok", percent: 0, resetsAtMs: now + 3600_000 },
        { key: "weekly", status: "ok", percent: 10, resetsAtMs: now + 3 * 86400_000 },
        { key: "monthly", status: "ok", percent: 5, resetsAtMs: now + 20 * 86400_000 },
      ],
    }));
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const stdout = execFileSync(
      process.execPath,
      [cliPath, "sync", "--db", sourcePath, "--sidecar", sidecarPath, "--usage-file", usageFile],
      { encoding: "utf8", env: { ...process.env, MODELTALLY_GO_API_KEY: "" } },
    );
    const out = JSON.parse(stdout) as {
      basis: string;
      windows: Array<{ key: string }>;
      listUsdByProvider: Array<{ providerId: string }>;
      pricingSummary: { pricedRows: number };
    };
    assert.equal(out.basis, "derived_from_provider_resetsAt");
    assert.deepEqual(out.windows.map((w) => w.key), ["rolling", "weekly", "monthly"]);
    assert.ok(out.listUsdByProvider.some((p) => p.providerId === "opencode-go"));
    assert.ok(out.listUsdByProvider.some((p) => p.providerId === "anthropic"));
    assert.ok(out.pricingSummary.pricedRows >= 3);
  });

  test("pricing attributes the latest effective plan version per provider", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-plans", FETCHED_AT);
    insertMessage(db, {
      id: "plan-early", sessionId: "sess-plans", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 50_000, tokens: { input: 1000 },
    });
    insertMessage(db, {
      id: "plan-late", sessionId: "sess-plans", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 200_000, tokens: { input: 1000 },
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const snapshot = loadFixtureSnapshot();
      const mkPlan = (tier: string, versionIdSeed: number, effectiveFromMs: number) => ({
        id: createUlid(FETCHED_AT, new Uint8Array(10).fill(versionIdSeed)),
        providerId: "opencode-go",
        tierKey: tier,
        versions: [{
          id: createUlid(FETCHED_AT, new Uint8Array(10).fill(versionIdSeed + 10)),
          version: 1,
          monthlyPriceUsdMicros: 10_000_000n as never,
          effectiveFromMs,
          tierKey: tier,
          windows: [],
        }],
      });
      const goPlan = mkPlan("go", 21, FETCHED_AT);
      const plusPlan = mkPlan("go-plus", 22, FETCHED_AT + 100_000);
      sidecar.database.transaction((tx) => {
        sidecar.store.saveSnapshot(tx, snapshot);
        sidecar.store.savePlan(tx, goPlan as never);
        sidecar.store.savePlan(tx, plusPlan as never);
      });
      runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      const report = runPricing({
        database: sidecar.database, store: sidecar.store,
        snapshots: [snapshot], plans: [goPlan, plusPlan] as never,
      });
      assert.equal(report.plansPriced, 2);
      const rows = sidecar.database.transaction((tx) =>
        tx.query(
          `SELECT r.message_id, c.plan_version_id FROM msg_cost c
           JOIN src_message_revision r ON r.revision_id = c.revision_id
           ORDER BY r.message_id`,
          [],
          (row) => ({ messageId: String(row["message_id"]), planVersionId: String(row["plan_version_id"]) }),
        ),
      );
      assert.deepEqual(rows, [
        { messageId: "plan-early", planVersionId: String(goPlan.versions[0]?.id) },
        { messageId: "plan-late", planVersionId: String(plusPlan.versions[0]?.id) },
      ]);
    } finally {
      sidecar.database.close();
    }
  });

  test("free-period era vs paid era: plan set kinds, attribution gap, compare CLI", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-eras", FETCHED_AT);
    insertMessage(db, {
      id: "era-free", sessionId: "sess-eras", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 50_000, tokens: { input: 100_000 },
    });
    insertMessage(db, {
      id: "era-gap", sessionId: "sess-eras", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 150_000, tokens: { input: 100_000 },
    });
    insertMessage(db, {
      id: "era-paid", sessionId: "sess-eras", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 250_000, tokens: { input: 100_000 },
    });
    db.close();
    const sidecarPath = join(root, "sidecar.db");
    const sidecar = openSidecar(sidecarPath, { create: true });
    sidecar.database.transaction((tx) => {
      sidecar.store.saveSnapshot(tx, loadFixtureSnapshot());
    });
    sidecar.database.close();
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as Record<string, unknown>;
    const iso = (ms: number) => new Date(ms).toISOString();
    const anchor = iso(FETCHED_AT + 30 * 86400_000);
    // Backdated bounded free period [FETCHED_AT, +100s), gap, then paid.
    const freeSet = run([
      "plan", "set", "--tier", "go", "--kind", "free_period",
      "--monthly-price-usd", "0", "--anchor", anchor,
      "--effective-from", iso(FETCHED_AT), "--effective-to", iso(FETCHED_AT + 100_000),
      "--db", sourcePath, "--sidecar", sidecarPath,
    ]);
    assert.equal(freeSet["kind"], "free_period");
    const paidSet = run([
      "plan", "set", "--tier", "go-plus", "--kind", "subscription",
      "--monthly-price-usd", "40", "--anchor", anchor,
      "--effective-from", iso(FETCHED_AT + 200_000),
      "--db", sourcePath, "--sidecar", sidecarPath,
    ]);
    assert.equal(paidSet["kind"], "subscription");
    // Free period without an explicit price defaults to $0/month (A2),
    // and window caps/lengths are flag-configurable (A3).
    run([
      "plan", "set", "--tier", "go-free-default", "--kind", "free_period",
      "--anchor", anchor, "--effective-from", iso(FETCHED_AT + 300_000),
      "--rolling-cap", "10", "--weekly-cap", "25", "--monthly-cap", "80",
      "--rolling-hours", "2", "--weekly-days", "3",
      "--db", sourcePath, "--sidecar", sidecarPath,
    ]);
    run(["ingest", "--db", sourcePath, "--sidecar", sidecarPath]);
    run(["price", "--sidecar", sidecarPath]);
    const cmp = run(["compare", "--sidecar", sidecarPath]) as {
      eras: Array<{
        modelId: string; kind: string; tierKey?: string; facts: number;
        monthlyPriceUsdMicros?: string;
        quotaSharePercentScaled?: string;
        counterfactual?: { kind: string; sharePercentScaled?: string };
      }>;
      modelEras: Array<{
        modelId: string; era: string; facts: number;
        tokens: Array<{ kind: string; count: string }>;
      }>;
    };
    // Model-side eras (catalog snapshot eras): glm priced paid in all
    // three facts; token totals span free/gap/paid plan eras alike.
    const glmModelEras = cmp.modelEras.filter((e) => e.modelId === "glm-5.3");
    assert.equal(glmModelEras.length, 1);
    assert.equal(glmModelEras[0]?.era, "paid");
    assert.equal(glmModelEras[0]?.facts, 3);
    assert.equal(
      glmModelEras[0]?.tokens.find((t) => t.kind === "input")?.count,
      "300000",
    );
    const glm = cmp.eras.filter((e) => e.modelId === "glm-5.3");
    assert.equal(glm.length, 3);
    const free = glm.find((e) => e.kind === "free_period");
    const paid = glm.find((e) => e.kind === "subscription");
    const gap = glm.find((e) => e.kind === "unknown");
    assert.equal(free?.facts, 1);
    assert.equal(free?.tierKey, "go");
    assert.equal(free?.monthlyPriceUsdMicros, "0");
    assert.ok(free?.quotaSharePercentScaled !== undefined);
    assert.equal(free?.counterfactual?.kind, "subscription");
    assert.ok(free?.counterfactual?.sharePercentScaled !== undefined);
    assert.equal(paid?.facts, 1);
    assert.equal(paid?.tierKey, "go-plus");
    assert.equal(paid?.monthlyPriceUsdMicros, "40000000");
    assert.equal(paid?.counterfactual?.kind, "free_period");
    // The gap fact (trial expired, paid not yet started) is unattributed,
    // never silently assigned to the expired free version.
    assert.equal(gap?.facts, 1);
    assert.equal(gap?.tierKey, undefined);
    assert.equal(gap?.counterfactual, undefined);
    // A2/A3 assertions on the stored plan version.
    const check = openSidecar(sidecarPath, { create: true });
    try {
      const plans = check.database.transaction((tx) => check.store.listPlans(tx));
      const freeDefault = plans.find((p) => p.tierKey === "go-free-default");
      const v = freeDefault?.versions[0];
      assert.equal(v?.monthlyPriceUsdMicros, 0n);
      assert.equal(v?.kind, "free_period");
      assert.equal(v?.windows[0]?.capPercent, 10);
      assert.equal(v?.windows[0]?.lengthMs, 2 * 3600_000);
      assert.equal(v?.windows[1]?.capPercent, 25);
      assert.equal(v?.windows[1]?.lengthMs, 3 * 86400_000);
      assert.equal(v?.windows[2]?.capPercent, 80);
    } finally {
      check.database.close();
    }
  });

  test("journal record, outcome marks and shadow/advise recommendation via CLI", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "journal-sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const configPath = join(root, "recommend.json");
    writeFileSync(configPath, JSON.stringify({ privacy: { groups: { UNK: "advise" } } }));
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args, "--sidecar", sidecarPath, "--config", configPath], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as Record<string, unknown>;
    const recorded = run([
      "journal", "record", "--provider", "opencode-go", "--model", "glm-5.3",
      "--task-class", "coding", "--reason", "quota-ok",
    ]);
    assert.equal(recorded["recorded"], true);
    run(["outcome", "mark", "--provider", "opencode-go", "--model", "glm-5.3", "--task-class", "coding", "--verdict", "success"]);
    run(["outcome", "mark", "--provider", "opencode-go", "--model", "glm-5.3", "--task-class", "coding", "--verdict", "success"]);
    run(["outcome", "mark", "--provider", "opencode", "--model", "zen-test-sonnet", "--task-class", "coding", "--verdict", "failure"]);
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [{ providerId: "opencode-go", modelId: "glm-5.3", privacy: { training: false, zdr: true } }],
    });
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "zen",
      models: [{ providerId: "opencode", modelId: "zen-test-sonnet", privacy: { training: false, zdr: false } }],
    });
    const listed = run(["journal", "list"]) as { events: unknown[] };
    assert.equal(listed.events.length, 1);
    const rec = run(["recommend", "--task-class", "coding"]) as {
      autoSignals: string;
      groups: Array<{ modelId: string; total: number; status: string; successRatePercentScaled: string }>;
    };
    assert.equal(rec.autoSignals, "not_collected_yet");
    const glm = rec.groups.find((g) => g.modelId === "glm-5.3");
    const zen = rec.groups.find((g) => g.modelId === "zen-test-sonnet");
    assert.equal(glm?.status, "advise");
    assert.equal(glm?.successRatePercentScaled, "100000000");
    assert.equal(zen?.status, "shadow");
    // Duplicate marks for the same message+signal+verdict are ignored.
    const dupArgs = [
      "outcome", "mark", "--provider", "opencode-go", "--model", "glm-5.3",
      "--task-class", "coding", "--verdict", "success", "--message-id", "dup-1",
    ];
    assert.equal(run(dupArgs)["recorded"], true);
    assert.equal(run(dupArgs)["recorded"], false);
    const rec2 = run(["recommend", "--task-class", "coding"]) as {
      groups: Array<{ modelId: string; total: number; successes: number }>;
    };
    const glm2 = rec2.groups.find((g) => g.modelId === "glm-5.3");
    assert.equal(glm2?.total, 3);
    assert.equal(glm2?.successes, 3);
    // Correction: opposite verdict for same message supersedes in counting.
    run([
      "outcome", "mark", "--provider", "opencode-go", "--model", "glm-5.3",
      "--task-class", "coding", "--verdict", "failure", "--message-id", "dup-1",
    ]);
    const rec3 = run(["recommend", "--task-class", "coding"]) as {
      groups: Array<{ modelId: string; total: number; successes: number; failures: number; status: string }>;
    };
    const glm3 = rec3.groups.find((g) => g.modelId === "glm-5.3");
    assert.equal(glm3?.total, 3);
    assert.equal(glm3?.successes, 2);
    assert.equal(glm3?.failures, 1);
    assert.equal(glm3?.status, "advise");
  });

  test("recommend applies privacy policy from config: TRN/UNK denied by default, configurable", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "privacy-sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args, "--sidecar", sidecarPath], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as Record<string, unknown>;
    for (const model of ["trainy", "mystery"]) {
      for (let i = 0; i < 2; i++) {
        run(["outcome", "mark", "--provider", "opencode-go", "--model", model, "--task-class", "coding", "--verdict", "success"]);
      }
    }
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [{ providerId: "opencode-go", modelId: "trainy", privacy: { training: true, zdr: false } }],
    });
    type Rec = {
      groups: Array<{ modelId: string; status: string; privacy?: { group?: string; reason?: string } }>;
      deniedGroups: Array<{ modelId: string; status: string; privacy?: { group?: string; rankingStatus?: string } }>;
    };
    const byDefault = run(["recommend", "--task-class", "coding"]) as unknown as Rec;
    assert.equal(byDefault.groups.length, 0);
    assert.equal(byDefault.deniedGroups.length, 2);
    // The catalog classifies trainy (TRN); mystery has no snapshot (UNK).
    assert.equal(byDefault.deniedGroups.find((g) => g.modelId === "trainy")?.privacy?.group, "TRN");
    assert.equal(byDefault.deniedGroups.find((g) => g.modelId === "mystery")?.privacy?.group, "UNK");
    const configPath = join(root, "modeltally.jsonc");
    writeFileSync(configPath, JSON.stringify({ privacy: { groups: { TRN: "shadow", UNK: "advise" } } }));
    const configured = run(["recommend", "--task-class", "coding", "--config", configPath]) as unknown as Rec;
    assert.equal(configured.deniedGroups.length, 0);
    const trainy = configured.groups.find((g) => g.modelId === "trainy");
    assert.equal(trainy?.status, "shadow");
    assert.equal(trainy?.privacy?.group, "TRN");
    assert.equal(configured.groups.find((g) => g.modelId === "mystery")?.status, "advise");
    writeFileSync(configPath, JSON.stringify({ privacy: { groups: { TRN: "allow" } } }));
    assert.throws(
      () => run(["recommend", "--task-class", "coding", "--config", configPath]),
      /privacy\.groups\.TRN must be advise\|shadow\|deny/,
    );
  });

  test("persisted model alias resolves privacy after a storage round-trip", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-sidecar.db");
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [{
        providerId: "opencode-go", modelId: "canonical", aliases: ["alias"],
        privacy: { training: false, zdr: true },
      }],
    });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "canonical").group, "ZDR+");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "alias").group, "ZDR+");
      const latest = opened.database.transaction((tx) => opened.store.listLatestSnapshots(tx));
      assert.equal(latest.length, 1);
      assert.equal(privacyAttributesFor(latest, "opencode-go", "alias").group, "ZDR+");
    } finally {
      opened.database.close();
    }
  });

  test("ambiguous persisted alias stays UNK after storage round-trip (Terra re-check)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-amb-sidecar.db");
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [
        { providerId: "opencode-go", modelId: "a", aliases: ["shared"], privacy: { training: false, zdr: true } },
        { providerId: "opencode-go", modelId: "b", aliases: ["shared"], privacy: { training: true, zdr: false } },
      ],
    });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      const c = privacyAttributesFor(snaps, "opencode-go", "shared");
      assert.equal(c.group, "UNK");
      assert.equal(c.classificationReason, "alias_ambiguous");
    } finally {
      opened.database.close();
    }
  });

  test("alias-only owner survives storage round-trip and keeps shared alias ambiguous (Terra PR #11 P1)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-only-owner-sidecar.db");
    const fetchedAtMs = Date.UTC(2026, 0, 2);
    const snapshot = {
      id: createUlid(fetchedAtMs, new Uint8Array(10).fill(41)),
      sourceKind: "go" as const,
      sourceUrl: "test://privacy-seed",
      fetchedAtMs,
      contentHash: "privacy-seed-alias-only-owner",
      models: [
        {
          providerId: "opencode-go", modelId: "a", aliases: ["shared"],
          rates: [], timeMultipliers: [],
          privacy: { training: false, zdr: true },
        },
        {
          providerId: "opencode-go", modelId: "b", aliases: ["shared"],
          rates: [], timeMultipliers: [],
        },
      ],
    };
    const before = privacyAttributesFor([snapshot], "opencode-go", "shared");
    assert.equal(before.group, "UNK");
    assert.equal(before.classificationReason, "alias_ambiguous");
    const store = openSidecar(sidecarPath, { create: true });
    store.database.transaction((tx) => {
      store.store.saveSnapshot(tx, snapshot);
    });
    store.database.close();
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(snaps.length, 1);
      const models = snaps[0]!.models;
      assert.deepEqual(models.map((m) => m.modelId), ["a", "b"]);
      const b = models.find((m) => m.modelId === "b");
      assert.deepEqual(b?.aliases, ["shared"]);
      assert.deepEqual(b?.rates, []);
      assert.equal(b?.privacy, undefined);
      // Both owners still claim `shared`: strict resolution stays UNK
      // rather than collapsing to A's ZDR+ privacy.
      const after = privacyAttributesFor(snaps, "opencode-go", "shared");
      assert.equal(after.group, "UNK");
      assert.equal(after.classificationReason, "alias_ambiguous");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "a").group, "ZDR+");
      const latest = opened.database.transaction((tx) => opened.store.listLatestSnapshots(tx));
      const afterLatest = privacyAttributesFor(latest, "opencode-go", "shared");
      assert.equal(afterLatest.group, "UNK");
      assert.equal(afterLatest.classificationReason, "alias_ambiguous");
    } finally {
      opened.database.close();
    }
  });

  test("canonicalId-only alias-only owner survives without inventing a canonical model (Terra PR #11 P1)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-only-canonical-owner-sidecar.db");
    const snapshot = {
      id: createUlid(Date.UTC(2026, 0, 2), new Uint8Array(10).fill(42)),
      sourceKind: "go" as const,
      sourceUrl: "test://privacy-seed",
      fetchedAtMs: Date.UTC(2026, 0, 2),
      contentHash: "privacy-seed-alias-only-canonical-owner",
      models: [{
        providerId: "opencode-go", modelId: "ghost", canonicalId: "canonical-ghost",
        aliases: ["ghost-alias"], rates: [], timeMultipliers: [],
      }],
    };
    const store = openSidecar(sidecarPath, { create: true });
    store.database.transaction((tx) => {
      store.store.saveSnapshot(tx, snapshot);
    });
    store.database.close();
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(snaps.length, 1);
      const models = snaps[0]!.models;
      // Only the stamped owner exists; canonical_model_id is not
      // materialized as a separate model.
      assert.deepEqual(models.map((m) => m.modelId), ["ghost"]);
      assert.equal(models[0]?.canonicalId, "canonical-ghost");
      assert.deepEqual(models[0]?.aliases, ["ghost-alias"]);
      assert.deepEqual(models[0]?.rates, []);
      assert.equal(models[0]?.privacy, undefined);
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "canonical-ghost").group, "UNK");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "ghost-alias").group, "UNK");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "canonical-ghost")?.modelId, "ghost");
    } finally {
      opened.database.close();
    }
  });

  test("canonicalId-only entry keeps its extra aliases after storage round-trip (Terra re-check)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-canonical-sidecar.db");
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [{
        providerId: "opencode-go", modelId: "variant", canonicalId: "canonical", aliases: ["alias2"],
        privacy: { training: false, zdr: true },
      }],
    });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "alias2").group, "ZDR+");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "canonical").group, "ZDR+");
      // Pricing resolution must keep returning the variant entry,
      // not an invented empty canonical entry.
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "canonical")?.modelId, "variant");
    } finally {
      opened.database.close();
    }
  });

  test("modelId/alias collision survives storage round-trip (Terra re-check 3)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-collision-sidecar.db");
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [
        { providerId: "opencode-go", modelId: "a", canonicalId: "canonical", aliases: ["alias2"], privacy: { training: false, zdr: true } },
        { providerId: "opencode-go", modelId: "z", aliases: ["a"], privacy: { training: true, zdr: false } },
      ],
    });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "a").group, "ZDR+");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "canonical").group, "ZDR+");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "alias2").group, "ZDR+");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "z").group, "TRN");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "canonical")?.modelId, "a");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "alias2")?.modelId, "a");
    } finally {
      opened.database.close();
    }
  });

  test("alias of a canonicalId entry never migrates to the separate canonical entry (Terra re-check 4)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-owner-sidecar.db");
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [
        { providerId: "opencode-go", modelId: "payload", canonicalId: "canonical", aliases: ["extra"], privacy: { training: true, zdr: false } },
        { providerId: "opencode-go", modelId: "canonical", privacy: { training: false, zdr: true } },
      ],
    });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "extra").group, "TRN");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "payload").group, "TRN");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "canonical").group, "ZDR+");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "extra")?.modelId, "payload");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "canonical")?.modelId, "canonical");
    } finally {
      opened.database.close();
    }
  });

  test("mixed canonical targets keep owner-stamped canonicalId after round-trip (Terra re-check 4)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "alias-mixed-sidecar.db");
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [
        { providerId: "opencode-go", modelId: "a", canonicalId: "b", privacy: { training: false, zdr: true } },
        { providerId: "opencode-go", modelId: "b", privacy: { training: true, zdr: false } },
        { providerId: "opencode-go", modelId: "z", canonicalId: "c", aliases: ["a"], privacy: { training: true, zdr: false } },
      ],
    });
    const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
    try {
      const snaps = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "a").group, "ZDR+");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "b").group, "TRN");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "c").group, "TRN");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "c")?.modelId, "z");
      assert.equal(resolveCatalogModel(snaps[0]!, "opencode-go", "a")?.modelId, "a");
    } finally {
      opened.database.close();
    }
  });

  test("pre-owner-stamp model_alias rows are dropped on import, never guessed (Terra re-check 5)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "alias-source.db");
    seedPrivacySnapshot(sourcePath, {
      sourceKind: "go",
      models: [
        { providerId: "opencode-go", modelId: "payload", canonicalId: "canonical", aliases: ["extra"], privacy: { training: true, zdr: false } },
        { providerId: "opencode-go", modelId: "canonical", privacy: { training: false, zdr: true } },
      ],
    });
    const source = openSidecar(sourcePath, { create: false, readOnly: true });
    const payload = source.database.transaction((tx) => source.store.exportTables(tx)) as Record<string, Array<Record<string, unknown>>>;
    source.database.close();
    for (const row of payload["model_alias"] ?? []) delete row["owner_model_id"];
    const targetPath = join(root, "alias-target.db");
    const target = openSidecar(targetPath, { create: true });
    try {
      target.database.transaction((tx) => target.store.importTables(tx, payload));
      const snaps = target.database.transaction((tx) => target.store.listArchivedSnapshots(tx));
      // Dropped, not guessed: extra must NOT resolve to the ZDR+
      // canonical entry; payload/canonical exact ids still work.
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "extra").group, "UNK");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "payload").group, "TRN");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "canonical").group, "ZDR+");
    } finally {
      target.database.close();
    }
  });

  test("conflicting model_alias rows on import are an explicit error (Terra re-check 5)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "alias-conflict-source.db");
    seedPrivacySnapshot(sourcePath, {
      sourceKind: "go",
      models: [
        { providerId: "opencode-go", modelId: "payload", canonicalId: "canonical", aliases: ["extra"], privacy: { training: true, zdr: false } },
      ],
    });
    const source = openSidecar(sourcePath, { create: false, readOnly: true });
    const payload = source.database.transaction((tx) => source.store.exportTables(tx)) as Record<string, Array<Record<string, unknown>>>;
    source.database.close();
    const rows = payload["model_alias"] ?? [];
    const first = rows[0]!;
    rows.push({ ...first, canonical_model_id: "evil" });
    const target = openSidecar(join(root, "alias-conflict-target.db"), { create: true });
    try {
      assert.throws(
        () => target.database.transaction((tx) => target.store.importTables(tx, payload)),
        /conflicting model_alias rows/,
      );
    } finally {
      target.database.close();
    }
  });

  test("export with changed canonical across snapshots imports cleanly (Terra re-check 6)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "alias-history-source.db");
    seedPrivacySnapshot(sourcePath, {
      sourceKind: "go",
      fetchedAtMs: Date.now() - 100_000,
      models: [{ providerId: "opencode-go", modelId: "payload", canonicalId: "first", privacy: { training: false, zdr: true } }],
    });
    seedPrivacySnapshot(sourcePath, {
      sourceKind: "go",
      fetchedAtMs: Date.now() - 1_000,
      models: [{ providerId: "opencode-go", modelId: "payload", canonicalId: "second", privacy: { training: false, zdr: false } }],
    });
    const source = openSidecar(sourcePath, { create: false, readOnly: true });
    const payload = source.database.transaction((tx) => source.store.exportTables(tx)) as Record<string, Array<Record<string, unknown>>>;
    source.database.close();
    const target = openSidecar(join(root, "alias-history-target.db"), { create: true });
    try {
      target.database.transaction((tx) => target.store.importTables(tx, payload));
      const snaps = target.database.transaction((tx) => target.store.listArchivedSnapshots(tx));
      assert.equal(snaps.length, 2);
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "second").group, "ZDR-");
      assert.equal(privacyAttributesFor(snaps, "opencode-go", "payload").group, "ZDR-");
    } finally {
      target.database.close();
    }
  });

  test("conflicting aliases via remapped duplicate snapshot ids are rejected (Terra re-check 7)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "alias-remap-source.db");
    seedPrivacySnapshot(sourcePath, {
      sourceKind: "go",
      fetchedAtMs: Date.now() - 100_000,
      models: [{ providerId: "opencode-go", modelId: "payload", canonicalId: "first", privacy: { training: false, zdr: true } }],
    });
    seedPrivacySnapshot(sourcePath, {
      sourceKind: "go",
      fetchedAtMs: Date.now() - 1_000,
      models: [{ providerId: "opencode-go", modelId: "payload", canonicalId: "second", privacy: { training: false, zdr: false } }],
    });
    const source = openSidecar(sourcePath, { create: false, readOnly: true });
    const payload = source.database.transaction((tx) => source.store.exportTables(tx)) as Record<string, Array<Record<string, unknown>>>;
    source.database.close();
    const snaps = payload["price_snapshot"] ?? [];
    assert.equal(snaps.length, 2);
    snaps[1]!["content_hash"] = snaps[0]!["content_hash"];
    const target = openSidecar(join(root, "alias-remap-target.db"), { create: true });
    try {
      assert.throws(
        () => target.database.transaction((tx) => target.store.importTables(tx, payload)),
        /conflicting model_alias rows/,
      );
    } finally {
      target.database.close();
    }
  });

  test("CLI recommend on a missing sidecar fails without creating it", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "missing-sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    assert.throws(
      () =>
        execFileSync(process.execPath, [cliPath, "recommend", "--sidecar", sidecarPath], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      /recommend: sidecar does not exist/,
    );
    assert.equal(existsSync(sidecarPath), false);
  });

  // --- Luna/Beam audit regressions (delta 0658f11..963fa0e) ---

  test("revoke audit is device-scoped: imported revisions of other devices stay active", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const otherDevice = asDeviceId(createUlid(FETCHED_AT, new Uint8Array(10).fill(31)));
      const mk = (deviceId: typeof DEVICE, messageId: string, srcRowid: number, rawHash: string) => ({
        deviceId, messageId, srcRowid, sessionId: "s", sourceType: "assistant", seq: 0,
        timeCreatedMs: FETCHED_AT, timeUpdatedMs: FETCHED_AT,
        providerId: "opencode-go", modelId: "glm-5.3",
        rawDataJson: "{}", rawHash, normVersion: NORM_GENERATION,
        normStatus: "ok" as const, tokenCounts: [],
      });
      sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, mk(DEVICE, "local-gone", 1, "h-local"));
        sidecar.store.insertRevision(tx, mk(DEVICE, "local-kept", 2, "h-kept"));
        sidecar.store.insertRevision(tx, mk(otherDevice, "imported-msg", 999, "h-imported"));
      });
      const revoked = sidecar.database.transaction((tx) =>
        sidecar.store.revokeMissingRevisions(tx, DEVICE, [{ messageId: "local-kept", srcRowid: 2 }], FETCHED_AT + 1000),
      );
      assert.equal(revoked, 1);
      const rows = sidecar.database.transaction((tx) =>
        tx.query(
          "SELECT message_id, revoked_at FROM src_message_revision ORDER BY message_id",
          [],
          (r) => ({ m: String(r["message_id"]), revoked: r["revoked_at"] !== null }),
        ),
      );
      assert.deepEqual(rows, [
        { m: "imported-msg", revoked: false },
        { m: "local-gone", revoked: true },
        { m: "local-kept", revoked: false },
      ]);
    } finally {
      sidecar.database.close();
    }
  });

  test("import of a conflicting outcome (same natural key, different provider) is an explicit error", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const row = (id: string, provider: string, model: string, reason: string | null) => ({
        id, recorded_at: 1000, device_id: String(DEVICE), message_id: "msg-1", session_id: null,
        decision_id: null, provider_id: provider, model_id: model, variant: null,
        task_class: null, verdict: "success", source: "manual", signal: "manual_mark", reason,
      });
      sidecar.database.transaction((tx) =>
        sidecar.store.importTables(tx, { model_outcome: [row("o1", "p1", "m1", "local reason")] }));
      // Identical re-import (reason blanked by export sanitization) is a no-op.
      sidecar.database.transaction((tx) =>
        sidecar.store.importTables(tx, { model_outcome: [row("o1", "p1", "m1", "")] }));
      // Same natural key, different provider/model: explicit conflict.
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.importTables(tx, { model_outcome: [row("o2", "p2", "m2", "")] })),
        /model_outcome conflict/,
      );
      const outcomes = sidecar.database.transaction((tx) => sidecar.store.listOutcomes(tx, 10));
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0]?.providerId, "p1");
    } finally {
      sidecar.database.close();
    }
  });

  test("recommend stays shadow when all decay weights round to zero", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(execFileSync(process.execPath, [cliPath, ...args], { encoding: "utf8" })) as Record<string, unknown>;
    for (const msg of ["old-1", "old-2"]) {
      run([
        "outcome", "mark", "--provider", "p", "--model", "m", "--task-class", "coding",
        "--verdict", "success", "--message-id", msg, "--sidecar", sidecarPath,
      ]);
    }
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "modelsdev",
      models: [{ providerId: "p", modelId: "m", privacy: { training: false, zdr: false } }],
    });
    const db = new DatabaseSync(sidecarPath);
    db.prepare("UPDATE model_outcome SET recorded_at = ?").run(Date.now() - 1100 * 86400_000);
    db.close();
    const rec = run(["recommend", "--task-class", "coding", "--sidecar", sidecarPath]) as {
      groups: Array<{ status: string; successRatePercentScaled: string; effectiveTotalScaled: string }>;
      deniedGroups: unknown[];
    };
    // Catalog privacy is ZDR- (known), so the group is advised; the
    // all-zero decay weights still keep its ranking status shadow.
    assert.equal(rec.deniedGroups.length, 0);
    assert.equal(rec.groups.length, 1);
    assert.equal(rec.groups[0]?.effectiveTotalScaled, "0");
    assert.equal(rec.groups[0]?.successRatePercentScaled, "0");
    assert.equal(rec.groups[0]?.status, "shadow");
  });

  test("concurrent first opens of a fresh sidecar do not race schema init", async () => {
    const root = tmpRoot();
    const sidecarUrl = `file:///${join(process.cwd(), "dist", "src", "adapters", "sidecar", "sidecar.js").replaceAll("\\", "/")}`;
    const childPath = join(root, "open-child.mjs");
    writeFileSync(childPath, `
      import { openSidecar } from ${JSON.stringify(sidecarUrl)};
      try {
        const o = openSidecar(process.argv[2], { create: true });
        o.database.close();
        process.exit(0);
      } catch (e) {
        console.error(String(e?.message ?? e));
        process.exit(1);
      }
    `);
    const spawnOne = (dbPath: string) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(process.execPath, [childPath, dbPath], { stdio: ["ignore", "pipe", "pipe"] });
        let err = "";
        child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
        child.on("exit", (code) => resolve({ code, err }));
      });
    for (let i = 0; i < 8; i++) {
      const dbPath = join(root, `race-${i}.db`);
      const [a, b] = await Promise.all([spawnOne(dbPath), spawnOne(dbPath)]);
      assert.equal(a.code, 0, `race pair ${i} first process: ${a.err}`);
      assert.equal(b.code, 0, `race pair ${i} second process: ${b.err}`);
    }
  });

  test("write-side plan validation rejects inverted bounds (savePlan and import)", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const badPlan = {
        id: createUlid(FETCHED_AT, new Uint8Array(10).fill(41)),
        providerId: "opencode-go", tierKey: "go",
        versions: [{
          id: createUlid(FETCHED_AT, new Uint8Array(10).fill(42)),
          version: 1, monthlyPriceUsdMicros: 0n as never,
          effectiveFromMs: 2000, effectiveToMs: 1000, kind: "free_period" as const,
          tierKey: "go", windows: [],
        }],
      };
      assert.throws(
        () => sidecar.database.transaction((tx) => sidecar.store.savePlan(tx, badPlan as never)),
        /effective_to must be after effective_from/,
      );
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.importTables(tx, {
            plan: [{ id: "plan-x", provider_id: "opencode-go", tier_key: "go" }],
            plan_version: [{
              plan_id: "plan-x", id: "pv-x", version: 1,
              monthly_price_usd_micros: "0", effective_from: 2000, tier_key: "go",
              windows_json: "[]", kind: "free_period", effective_to: 1000,
              denominators_json: null,
            }],
          })),
        /effective_to must be after effective_from/,
      );
      // Negative money values must never enter storage (Luna F3).
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.importTables(tx, {
            price_snapshot: [{ id: "snap-neg", source_kind: "go", source_url: "x", fetched_at: 0, last_seen_at: 0, content_hash: "hn" }],
            price_rate: [{ snapshot_id: "snap-neg", provider_id: "opencode-go", model_id: "m", kind: "input", unit: "tokens", usd_micros_per_million: -1000000, tier_min_context: 0 }],
          })),
        /must not be negative/,
      );
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.importTables(tx, {
            plan: [{ id: "plan-neg", provider_id: "opencode-go", tier_key: "go-neg" }],
            plan_version: [{
              plan_id: "plan-neg", id: "pv-neg", version: 1,
              monthly_price_usd_micros: "-20000000", effective_from: 0, tier_key: "go-neg",
              windows_json: "[]", kind: "subscription", effective_to: null,
              denominators_json: null,
            }],
          })),
        /non-negative integer string/,
      );
      // free_period with a nonzero price is rejected everywhere (Luna F4).
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.savePlan(tx, {
            id: createUlid(FETCHED_AT, new Uint8Array(10).fill(43)),
            providerId: "opencode-go", tierKey: "go-free",
            versions: [{
              id: createUlid(FETCHED_AT, new Uint8Array(10).fill(44)),
              version: 1, monthlyPriceUsdMicros: 20_000_000n as never,
              effectiveFromMs: 0, kind: "free_period" as const, tierKey: "go-free", windows: [],
            }],
          } as never)),
        /free_period must have zero monthly price/,
      );
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.importTables(tx, {
            plan: [{ id: "plan-fp", provider_id: "opencode-go", tier_key: "go-fp" }],
            plan_version: [{
              plan_id: "plan-fp", id: "pv-fp", version: 1,
              monthly_price_usd_micros: "20000000", effective_from: 0, tier_key: "go-fp",
              windows_json: "[]", kind: "free_period", effective_to: null,
              denominators_json: null,
            }],
          })),
        /free_period plan_version must have zero monthly price/,
      );
    } finally {
      sidecar.database.close();
    }
  });

  test("signals compute: repeat + tool-error outcomes, manual supersede, idempotent recompute", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    const t0 = FETCHED_AT + 100_000;
    const text = "please refactor the billing module and add tests for it";
    insertSession(db, "sess-sig", FETCHED_AT);
    insertRawMessage(db, {
      id: "u1", sessionId: "sess-sig", type: "user", timeMs: t0,
      data: JSON.stringify({ text, time: { created: t0 } }),
    });
    insertMessage(db, {
      id: "a1", sessionId: "sess-sig", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: t0 + 60_000, tokens: { input: 1000 },
    });
    insertRawMessage(db, {
      id: "u2", sessionId: "sess-sig", type: "user", timeMs: t0 + 600_000,
      data: JSON.stringify({ text, time: { created: t0 + 600_000 } }),
    });
    insertMessage(db, {
      id: "a2", sessionId: "sess-sig", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: t0 + 660_000, tokens: { input: 1000 },
    });
    const insertPart = db.prepare(
      "INSERT INTO session_part(message_id, session_id, ordinal, type, data) VALUES (?, 'sess-sig', ?, 'tool', ?)",
    );
    insertPart.run("a2", 0, JSON.stringify({ state: { status: "error", error: "boom", input: {} } }));
    insertPart.run("a2", 1, JSON.stringify({ state: { status: "error", error: "boom", input: {} } }));
    insertPart.run("a2", 2, JSON.stringify({ state: { status: "completed", content: [{ type: "text", text: "ok" }], input: {} } }));
    db.close();
    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as Record<string, unknown>;
    run(["ingest", "--db", sourcePath, "--sidecar", sidecarPath]);
    // Dry-run preview: drafts listed, nothing written.
    const preview = run(["signals", "compute", "--dry-run", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      signals: {
        inserted: number; drafts: number;
        preview: Array<{ signal: string; messageId: string }>;
      };
    };
    assert.equal(preview.signals.inserted, 0);
    assert.equal(preview.signals.drafts, 2);
    assert.equal(
      preview.signals.preview.find((p) => p.signal === "auto_repeat_request")?.messageId,
      "a1",
    );
    assert.equal(
      preview.signals.preview.find((p) => p.signal === "auto_tool_error")?.messageId,
      "a2",
    );
    const rawDry = new DatabaseSync(sidecarPath, { readOnly: true });
    const dryCounts = rawDry.prepare(
      "SELECT (SELECT COUNT(*) FROM model_outcome) outcomes, (SELECT COUNT(*) FROM src_user_message) users",
    ).get() as { outcomes: number; users: number };
    rawDry.close();
    assert.deepEqual({ ...dryCounts }, { outcomes: 0, users: 0 });
    const first = run(["signals", "compute", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      signals: { inserted: number; bySignal: Record<string, number>; userMessages: number };
    };
    assert.equal(first.signals.userMessages, 2);
    assert.equal(first.signals.inserted, 2);
    assert.equal(first.signals.bySignal["auto_repeat_request"], 1);
    assert.equal(first.signals.bySignal["auto_tool_error"], 1);
    const second = run(["signals", "compute", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      signals: { inserted: number };
    };
    // Recompute semantics: previous automatic rows for in-scope
    // messages are retracted and reinserted, never duplicated.
    assert.equal(second.signals.inserted, 2);
    const recount = new DatabaseSync(sidecarPath, { readOnly: true });
    const autoCount = recount.prepare(
      "SELECT COUNT(*) c FROM model_outcome WHERE source = 'automatic'",
    ).get() as { c: number };
    recount.close();
    assert.equal(Number(autoCount.c), 2);
    // Privacy: stored hash must not be the bare sha256 of the text.
    const raw = new DatabaseSync(sidecarPath, { readOnly: true });
    const hashes = raw.prepare("SELECT text_hash FROM src_user_message").all() as Array<{ text_hash: string }>;
    raw.close();
    const bare = createHash("sha256").update(text).digest("hex");
    assert.equal(hashes.length, 2);
    assert.ok(hashes.every((h) => h.text_hash !== bare));
    assert.ok(hashes.every((h) => /^[0-9a-f]{64}$/.test(h.text_hash)));
    seedPrivacySnapshot(sidecarPath, {
      sourceKind: "go",
      models: [{ providerId: "opencode-go", modelId: "glm-5.3", privacy: { training: false, zdr: true } }],
    });
    // Manual success on a2 supersedes its automatic tool-error failure.
    run([
      "outcome", "mark", "--provider", "opencode-go", "--model", "glm-5.3",
      "--verdict", "success", "--message-id", "a2", "--sidecar", sidecarPath,
    ]);
    const rec = run(["recommend", "--sidecar", sidecarPath]) as {
      autoSignals: string;
      groups: Array<{
        successes: number; failures: number; status: string;
        sources: { manual: number; automatic: number };
      }>;
      deniedGroups: unknown[];
    };
    assert.equal(rec.autoSignals, "collected");
    // The catalog classifies glm-5.3 as ZDR+ (training false, zdr true):
    // the group is advised, not denied. Unknown is no longer assumed.
    assert.equal(rec.deniedGroups.length, 0);
    assert.equal(rec.groups.length, 1);
    assert.equal(rec.groups[0]?.successes, 1);
    assert.equal(rec.groups[0]?.failures, 1);
    assert.deepEqual(rec.groups[0]?.sources, { manual: 1, automatic: 1 });
    const manualOnly = run(["recommend", "--manual-only", "--sidecar", sidecarPath]) as {
      groups: Array<{ failures: number; sources: { manual: number; automatic: number } }>;
    };
    assert.equal(manualOnly.groups[0]?.failures, 0);
    assert.deepEqual(manualOnly.groups[0]?.sources, { manual: 1, automatic: 0 });
    // Retraction: when the error parts later complete successfully,
    // recompute withdraws the tool-error signal (repeat remains).
    const src = new DatabaseSync(sourcePath);
    src.prepare("UPDATE session_part SET data = ? WHERE message_id = 'a2'")
      .run(JSON.stringify({ state: { status: "completed", content: [], input: {} } }));
    src.close();
    const afterFix = run(["signals", "compute", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      signals: { drafts: number; inserted: number };
    };
    assert.equal(afterFix.signals.drafts, 1);
    assert.equal(afterFix.signals.inserted, 1);
    const rawFinal = new DatabaseSync(sidecarPath, { readOnly: true });
    const bySignal = rawFinal.prepare(
      "SELECT signal, COUNT(*) c FROM model_outcome WHERE source = 'automatic' GROUP BY signal",
    ).all() as Array<{ signal: string; c: number }>;
    rawFinal.close();
    assert.deepEqual(
      bySignal.map((r) => [r.signal, Number(r.c)]),
      [["auto_repeat_request", 1]],
    );
    // Deleting the triggering prompt from the source retracts the
    // repeat signal on the next compute (full user-fact reconciliation).
    const srcDel = new DatabaseSync(sourcePath);
    srcDel.prepare("DELETE FROM session_message WHERE id = 'u2'").run();
    srcDel.close();
    const afterDelete = run(["signals", "compute", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      signals: { drafts: number; userFactsDeleted?: number };
    };
    assert.equal(afterDelete.signals.userFactsDeleted, 1);
    assert.equal(afterDelete.signals.drafts, 0);
    const rawGone = new DatabaseSync(sidecarPath, { readOnly: true });
    const autoLeft = rawGone.prepare(
      "SELECT COUNT(*) c FROM model_outcome WHERE source = 'automatic'",
    ).get() as { c: number };
    const usersLeft = rawGone.prepare("SELECT COUNT(*) c FROM src_user_message").get() as { c: number };
    rawGone.close();
    assert.equal(Number(autoLeft.c), 0);
    assert.equal(Number(usersLeft.c), 1);
  });

  test("invalid user text remains a turn boundary and is reported as an anomaly", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    const t0 = FETCHED_AT + 900_000;
    const repeatedText = "please refactor the billing module and add tests for it";
    insertSession(db, "sess-empty-boundaries", FETCHED_AT);
    insertRawMessage(db, {
      id: "u-before", sessionId: "sess-empty-boundaries", type: "user", seq: 1,
      timeMs: t0, data: JSON.stringify({ text: repeatedText }),
    });
    insertMessage(db, {
      id: "a-before", sessionId: "sess-empty-boundaries", seq: 2,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 1_000, tokens: { input: 10 },
    });
    insertRawMessage(db, {
      id: "u-empty", sessionId: "sess-empty-boundaries", type: "user", seq: 3,
      timeMs: t0 + 2_000, data: JSON.stringify({ text: "" }),
    });
    insertMessage(db, {
      id: "a-after-empty", sessionId: "sess-empty-boundaries", seq: 4,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 3_000, tokens: { input: 10 },
    });
    insertRawMessage(db, {
      id: "u-nonstr", sessionId: "sess-empty-boundaries", type: "user", seq: 5,
      timeMs: t0 + 4_000, data: JSON.stringify({ text: 42 }),
    });
    insertMessage(db, {
      id: "a-after-nonstr", sessionId: "sess-empty-boundaries", seq: 6,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 5_000, tokens: { input: 10 },
    });
    insertRawMessage(db, {
      id: "u-broken", sessionId: "sess-empty-boundaries", type: "user", seq: 7,
      timeMs: t0 + 6_000, data: "{broken",
    });
    insertMessage(db, {
      id: "a-after-broken", sessionId: "sess-empty-boundaries", seq: 8,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 7_000, tokens: { input: 10 },
    });
    insertRawMessage(db, {
      id: "u-after", sessionId: "sess-empty-boundaries", type: "user", seq: 9,
      timeMs: t0 + 8_000, data: JSON.stringify({ text: repeatedText }),
    });
    insertMessage(db, {
      id: "a-last", sessionId: "sess-empty-boundaries", seq: 10,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 9_000, tokens: { input: 10 },
    });
    db.close();

    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(execFileSync(process.execPath, [cliPath, ...args], {
        encoding: "utf8",
        env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
      })) as { signals: { drafts: number; userMessages: number; userTextAnomalies: number } };
    run(["ingest", "--db", sourcePath, "--sidecar", sidecarPath]);
    const report = run([
      "signals", "compute", "--dry-run", "--db", sourcePath, "--sidecar", sidecarPath,
    ]);
    assert.equal(report.signals.userMessages, 5);
    assert.equal(report.signals.userTextAnomalies, 3);
    assert.equal(report.signals.drafts, 0);
  });

  test("staged revert masks and restores tails; compaction and revoked outcomes retract, manual outcomes remain", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    const t0 = FETCHED_AT + 1_500_000;
    const repeatedText = "please refactor the billing module and add tests for it";
    insertSession(db, "sess-revert", FETCHED_AT);
    insertRawMessage(db, {
      id: "revert-u1", sessionId: "sess-revert", type: "user", seq: 1,
      timeMs: t0, data: JSON.stringify({ text: repeatedText }),
    });
    insertMessage(db, {
      id: "revert-a1", sessionId: "sess-revert", seq: 2,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 60_000, tokens: { input: 10 },
    });
    insertMessage(db, {
      id: "revert-c1", sessionId: "sess-revert", type: "compaction", seq: 3,
      providerId: "opencode-go", modelId: "compaction-model",
      timeCreatedMs: t0 + 90_000, tokens: { input: 10 },
    });
    insertRawMessage(db, {
      id: "revert-u2", sessionId: "sess-revert", type: "user", seq: 4,
      timeMs: t0 + 120_000, data: JSON.stringify({ text: repeatedText }),
    });
    insertMessage(db, {
      id: "revert-a2", sessionId: "sess-revert", seq: 5,
      providerId: "opencode-go", modelId: "glm-5.3",
      timeCreatedMs: t0 + 180_000, tokens: { input: 10 },
    });
    const insertToolError = db.prepare(
      "INSERT INTO session_part(message_id, session_id, ordinal, type, data) VALUES ('revert-c1', 'sess-revert', ?, 'tool', ?)",
    );
    for (let i = 0; i < 3; i++) {
      insertToolError.run(i, JSON.stringify({ state: { status: "error", error: "boom" } }));
    }
    db.close();

    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(execFileSync(process.execPath, [cliPath, ...args], {
        encoding: "utf8",
        env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
      })) as Record<string, unknown>;
    const common = ["--db", sourcePath, "--sidecar", sidecarPath];
    run(["ingest", ...common]);
    const outcomeSidecar = openSidecar(sidecarPath, { create: false });
    try {
      const signalDevice = outcomeSidecar.database.transaction((tx) =>
        outcomeSidecar.store.deviceId(tx),
      );
      assert.ok(signalDevice);
      assert.equal(
        outcomeSidecar.database.transaction((tx) =>
          outcomeSidecar.store.recordOutcome(tx, {
            id: createUlid(Date.now(), new Uint8Array(10).fill(5)),
            recordedAtMs: t0 + 90_000,
            deviceId: signalDevice,
            messageId: "revert-c1",
            sessionId: "sess-revert",
            providerId: "opencode-go",
            modelId: "compaction-model",
            verdict: "failure",
            source: "automatic",
            signal: "auto_tool_error",
          }),
        ),
        true,
      );
    } finally {
      outcomeSidecar.database.close();
    }
    const initial = run(["signals", "compute", ...common]) as {
      signals: { drafts: number; bySignal: Record<string, number> };
    };
    assert.equal(initial.signals.drafts, 1);
    assert.equal(initial.signals.bySignal["auto_repeat_request"], 1);
    const afterInitial = new DatabaseSync(sidecarPath, { readOnly: true });
    assert.equal(
      Number((afterInitial.prepare("SELECT COUNT(*) c FROM model_outcome WHERE source = 'automatic' AND message_id = 'revert-c1'").get() as { c: number }).c),
      0,
    );
    afterInitial.close();
    run([
      "outcome", "mark", "--provider", "opencode-go", "--model", "glm-5.3",
      "--verdict", "success", "--message-id", "revert-a1", "--sidecar", sidecarPath,
    ]);

    const source = new DatabaseSync(sourcePath);
    source.prepare("UPDATE session_v2 SET revert = ? WHERE id = 'sess-revert'")
      .run(JSON.stringify({ source: "current", revert: { messageID: "revert-u2" } }));
    source.close();
    const staged = run(["signals", "compute", ...common]) as {
      signals: { drafts: number; userFactsDeleted?: number };
    };
    assert.equal(staged.signals.drafts, 0);
    assert.equal(staged.signals.userFactsDeleted, 1);
    let check = new DatabaseSync(sidecarPath, { readOnly: true });
    assert.equal(
      Number((check.prepare("SELECT COUNT(*) c FROM src_user_message").get() as { c: number }).c),
      1,
    );
    assert.equal(
      Number((check.prepare("SELECT COUNT(*) c FROM model_outcome WHERE source = 'automatic'").get() as { c: number }).c),
      0,
    );
    assert.equal(
      Number((check.prepare("SELECT COUNT(*) c FROM model_outcome WHERE source = 'manual'").get() as { c: number }).c),
      1,
    );
    assert.equal(
      (check.prepare("SELECT revoked_at FROM src_message_revision WHERE message_id = 'revert-a2' ORDER BY rowid DESC LIMIT 1").get() as { revoked_at: number | null }).revoked_at,
      null,
    );
    check.close();

    const clear = new DatabaseSync(sourcePath);
    clear.prepare("UPDATE session_v2 SET revert = NULL WHERE id = 'sess-revert'").run();
    clear.close();
    const restored = run(["signals", "compute", ...common]) as {
      signals: { drafts: number };
    };
    assert.equal(restored.signals.drafts, 1);
    check = new DatabaseSync(sidecarPath, { readOnly: true });
    assert.equal(
      Number((check.prepare("SELECT COUNT(*) c FROM src_user_message").get() as { c: number }).c),
      2,
    );
    check.close();

    const deleted = new DatabaseSync(sourcePath);
    deleted.prepare("DELETE FROM session_message WHERE id = 'revert-a1'").run();
    deleted.close();
    const ingestAfterDelete = run(["ingest", ...common]) as {
      revokedRevisions: number;
    };
    assert.equal(ingestAfterDelete.revokedRevisions, 1);
    run(["signals", "compute", ...common]);
    check = new DatabaseSync(sidecarPath, { readOnly: true });
    assert.equal(
      Number((check.prepare("SELECT COUNT(*) c FROM model_outcome WHERE source = 'automatic'").get() as { c: number }).c),
      0,
    );
    assert.equal(
      Number((check.prepare("SELECT COUNT(*) c FROM model_outcome WHERE source = 'manual'").get() as { c: number }).c),
      1,
    );
    check.close();
  });

  test("CLI dry-run writes nothing: missing sidecar stays missing, outdated sidecar is not migrated", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const source = createSourceDb(sourcePath);
    source.close();
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [cliPath, ...args], {
        encoding: "utf8",
        env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
      });
    const missing = join(root, "missing-sidecar.db");
    const r1 = runCli(["signals", "compute", "--dry-run", "--db", sourcePath, "--sidecar", missing]);
    assert.notEqual(r1.status, 0);
    assert.match(`${r1.stdout}${r1.stderr}`, /dry-run: sidecar does not exist/);
    assert.equal(existsSync(missing), false);
    const r2 = runCli(["ingest", "--dry-run", "--db", sourcePath, "--sidecar", missing]);
    assert.notEqual(r2.status, 0);
    assert.equal(existsSync(missing), false);
    const sync = runCli(["sync", "--dry-run", "--db", sourcePath, "--sidecar", missing]);
    assert.notEqual(sync.status, 0);
    assert.equal(existsSync(missing), false);

    const outdatedPath = join(root, "outdated.db");
    const old = new DatabaseSync(outdatedPath);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('layout', 'old-layout');
    `);
    old.close();
    const hashBefore = createHash("sha256").update(readFileSync(outdatedPath)).digest("hex");
    const r3 = runCli(["signals", "compute", "--dry-run", "--db", sourcePath, "--sidecar", outdatedPath]);
    assert.notEqual(r3.status, 0);
    assert.match(`${r3.stdout}${r3.stderr}`, /rebuild the sidecar from source/);
    assert.equal(createHash("sha256").update(readFileSync(outdatedPath)).digest("hex"), hashBefore);
  });

  test("sync dry-run on an initialized sidecar leaves database unchanged", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const source = createSourceDb(sourcePath);
    source.close();
    const sidecarPath = join(root, "sidecar.db");
    const sidecar = openSidecar(sidecarPath, { create: true });
    sidecar.database.transaction((tx) => sidecar.store.setDeviceId(tx, DEVICE));
    sidecar.database.close();
    const before = createHash("sha256").update(readFileSync(sidecarPath)).digest("hex");
    const usagePath = join(root, "usage.json");
    writeFileSync(usagePath, JSON.stringify({ capturedAtMs: FETCHED_AT, windows: [] }));
    const cli = join(process.cwd(), "dist", "src", "cli", "main.js");
    const result = spawnSync(process.execPath,
      [cli, "sync", "--dry-run", "--sidecar", sidecarPath, "--db", sourcePath, "--usage-file", usagePath],
      { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(createHash("sha256").update(readFileSync(sidecarPath)).digest("hex"), before);
  });

  test("import refuses a conflicting generation row instead of silently ignoring it", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      let revisionId = "";
      let revisionRow: Record<string, unknown> = {};
      sidecar.database.transaction((tx) => {
        sidecar.store.insertRevision(tx, {
          deviceId: DEVICE, messageId: "imp-1", srcRowid: 1, sessionId: "s",
          sourceType: "assistant", seq: 0, timeCreatedMs: FETCHED_AT, timeUpdatedMs: FETCHED_AT,
          providerId: "opencode-go", modelId: "glm-5.3", rawDataJson: "{}", rawHash: "imp-hash",
          normVersion: NORM_GENERATION, normStatus: "ok", tokenCounts: [],
        });
        const rows = tx.query("SELECT * FROM src_message_revision", [], (r) => ({ ...r }));
        revisionRow = rows[0] ?? {};
        revisionId = String(revisionRow["revision_id"] ?? "");
        tx.execute(
          "INSERT INTO msg_cost(revision_id, norm_version, algo_version, snapshot_id, exact_scaled_usd, pricing_basis, priced_at) VALUES (?, ?, ?, 'snap', '100', 'at_time', ?)",
          [revisionId, NORM_GENERATION, PRICE_GENERATION, FETCHED_AT],
        );
      });
      assert.throws(
        () => sidecar.database.transaction((tx) =>
          sidecar.store.importTables(tx, {
            price_snapshot: [{ id: "snap", source_kind: "go", source_url: "x", fetched_at: FETCHED_AT, last_seen_at: FETCHED_AT, content_hash: "h-snap" }],
            src_message_revision: [revisionRow],
            token_count: [{
              revision_id: revisionId, norm_version: NORM_GENERATION,
              kind: "input", unit: "tokens", count: 999,
            }],
            msg_cost: [{
              revision_id: revisionId, norm_version: NORM_GENERATION, algo_version: PRICE_GENERATION,
              snapshot_id: "snap", plan_version_id: null, exact_scaled_usd: "999",
              lines_json: fullLinesJson(999n), pricing_basis: "at_time", priced_at: FETCHED_AT,
            }],
          })),
        /conflicting msg_cost row/,
      );
    } finally {
      sidecar.database.close();
    }
  });

  test("report with no priced facts warns instead of presenting zero consumption", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-zero", FETCHED_AT);
    insertMessage(db, {
      id: "z1", sessionId: "sess-zero", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 1000, tokens: { input: 1000 },
    });
    db.close();
    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as Record<string, unknown>;
    run(["ingest", "--db", sourcePath, "--sidecar", sidecarPath]);
    const report = run(["report", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      warning?: string;
      residual: unknown[];
    };
    assert.match(report.warning ?? "", /no priced facts contribute share/);
    assert.deepEqual(report.residual, []);
  });

  test("report tier comes from the Go provider's plan, never another provider's later plan", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as Record<string, unknown>;
    const iso = (ms: number) => new Date(ms).toISOString();
    const now = Date.now();
    // Another provider's plan is effective MORE recently than the Go
    // plan; report must still resolve the Go tier (its denominators
    // and reconcile scope are Go), not the other provider's.
    run([
      "plan", "set", "--provider", "some-other-provider", "--tier", "other-tier",
      "--anchor", iso(now - 2000), "--effective-from", iso(now - 2000),
      "--sidecar", sidecarPath,
    ]);
    // --db points nowhere: no credential-store key, no live fetch.
    const absentSource = join(root, "absent-opencode.db");
    const beforeGo = run(["report", "--db", absentSource, "--sidecar", sidecarPath]) as { tier?: string; tierAssumed?: boolean };
    assert.equal(beforeGo.tier, "go");
    assert.equal(beforeGo.tierAssumed, true);
    run([
      "plan", "set", "--provider", "opencode-go", "--tier", "go-plus",
      "--anchor", iso(now - 10_000), "--effective-from", iso(now - 10_000),
      "--sidecar", sidecarPath,
    ]);
    const afterGo = run(["report", "--db", absentSource, "--sidecar", sidecarPath]) as { tier?: string; tierAssumed?: boolean };
    assert.equal(afterGo.tier, "go-plus");
    assert.equal(afterGo.tierAssumed, undefined);
  });

  test("plan set rejects a nonzero price for free_period via CLI", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [cliPath, "plan", "set", "--kind", "free_period", "--monthly-price-usd", "20",
           "--anchor", new Date(FETCHED_AT).toISOString(), "--sidecar", sidecarPath],
          { encoding: "utf8" },
        ),
      /free_period requires a zero monthly price/,
    );
  });

  test("delete-all clears signal cursor/markers; bogus user cursor self-heals from source identity", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      sidecar.database.transaction((tx) => {
        sidecar.store.setMetaValue(tx, "user_cursor_rowid", "999999");
        sidecar.store.setMetaValue(tx, "user_cursor_source", "bogus");
        sidecar.store.setMetaValue(tx, "auto_signals_computed_at", "123");
        sidecar.store.setMetaValue(tx, "signal_hmac_secret", "deadbeef");
      });
      sidecar.database.transaction((tx) => sidecar.store.deleteAllData(tx));
      const left = sidecar.database.transaction((tx) => ({
        cursor: sidecar.store.getMetaValue(tx, "user_cursor_rowid"),
        source: sidecar.store.getMetaValue(tx, "user_cursor_source"),
        computed: sidecar.store.getMetaValue(tx, "auto_signals_computed_at"),
        secret: sidecar.store.getMetaValue(tx, "signal_hmac_secret"),
      }));
      assert.deepEqual(left, {
        cursor: undefined, source: undefined, computed: undefined, secret: undefined,
      });
    } finally {
      sidecar.database.close();
    }
    // A stale cursor pointing past the end of a (different) source
    // must not skip user ingestion.
    const root2 = tmpRoot();
    const sourcePath = join(root2, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-cur", FETCHED_AT);
    insertRawMessage(db, {
      id: "u1", sessionId: "sess-cur", type: "user", timeMs: FETCHED_AT + 1000,
      data: JSON.stringify({ text: "a long enough request to count as a user message" }),
    });
    insertMessage(db, {
      id: "a1", sessionId: "sess-cur", providerId: "opencode-go",
      modelId: "glm-5.3", timeCreatedMs: FETCHED_AT + 2000, tokens: { input: 10 },
    });
    db.close();
    const sidecarPath = join(root2, "sidecar.db");
    const seeded = openSidecar(sidecarPath, { create: true });
    seeded.database.transaction((tx) => {
      seeded.store.setMetaValue(tx, "user_cursor_rowid", "999999");
      seeded.store.setMetaValue(tx, "user_cursor_source", "bogus-source");
    });
    seeded.database.close();
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const run = (args: string[]) =>
      JSON.parse(execFileSync(process.execPath, [cliPath, ...args], { encoding: "utf8" })) as Record<string, unknown>;
    run(["ingest", "--db", sourcePath, "--sidecar", sidecarPath]);
    const report = run(["signals", "compute", "--db", sourcePath, "--sidecar", sidecarPath]) as {
      signals: { userMessages: number };
    };
    assert.equal(report.signals.userMessages, 1);
  });

  test("schema gate rejects a database without the pinned V2 columns", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "broken.db");
    const db = createSourceDb(sourcePath, { brokenSchema: true });
    db.close();
    const reader = new OpencodeDbReader(sourcePath);
    assert.throws(() => reader.withSnapshot((r) => r.maxRowid()), SchemaGateError);
  });

  test("missing source file is never created by the reader", () => {
    const root = tmpRoot();
    const missing = join(root, "nope", "opencode.db");
    assert.throws(() => new OpencodeDbReader(missing).withSnapshot((r) => r.maxRowid()));
  });

  test("end-to-end: ingest -> snapshot -> price (peak/tier/unknown)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    seedMessages(db);
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database, store: sidecar.store, deviceId: DEVICE,
      });
      const snapshot = loadFixtureSnapshot();
      const saved = sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
      assert.equal(saved, true);
      const savedAgain = sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
      assert.equal(savedAgain, false); // same snapshot id dedupes

      const report = runPricing({
        database: sidecar.database, store: sidecar.store, snapshots: [snapshot],
      });
      assert.equal(report.priced, 4);
      assert.equal(report.unknown, 1);
      assert.equal(report.unknownByReason["before_first_snapshot"], 1);

      const rerun = runPricing({
        database: sidecar.database, store: sidecar.store, snapshots: [snapshot],
      });
      assert.equal(rerun.priced, 0);
      assert.equal(rerun.unknown, 0);

      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      const peak = facts.find((f) => f.messageId === "msg-deepseek-peak");
      assert.ok(peak);
      // input 150000*1e6 + output 600000*5e5 + reasoning(output rate) 600000*1e5
      // + cache_read 3000*2e5, peak factor 20000
      const expectedPeak =
        (150_000n * 1_000_000n + 600_000n * 500_000n + 600_000n * 100_000n + 3_000n * 200_000n) * 20_000n;
      assert.equal(fullExactOf(peak), expectedPeak);

      const grok = facts.find((f) => f.messageId === "msg-grok-tier");
      assert.ok(grok);
      // context 350k > 200k -> tier: input 4_000_000*300_000 + cache_read 1_000_000*50_000, factor 10000
      const expectedGrok = (4_000_000n * 300_000n + 1_000_000n * 50_000n) * 10_000n;
      assert.equal(fullExactOf(grok), expectedGrok);
    } finally {
      sidecar.database.close();
    }
  });
});
