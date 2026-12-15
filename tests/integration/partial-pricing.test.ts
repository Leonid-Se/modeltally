import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asDeviceId, asUlid, createUlid } from "../../src/domain/identity.js";
import { OpencodeDbReader } from "../../src/adapters/opencode-db/reader.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { parseOpenAiCatalog } from "../../src/adapters/catalog/normalize.js";
import { runIngest } from "../../src/core/ingest.js";
import { runPricing } from "../../src/core/pricing-run.js";
import { PRICE_GENERATION, serializeCostLines, type PricedLine } from "../../src/core/pricing.js";
import { NORM_GENERATION } from "../../src/core/token-shape-go.js";
import { buildExportEnvelope, verifyExportEnvelope } from "../../src/core/export.js";
import {
  createSourceDb,
  insertMessage,
  insertRawMessage,
  insertSession,
} from "../helpers/sourceDb.js";

const FETCHED_AT = Date.UTC(2026, 0, 1);
const WED_NOON = Date.UTC(2026, 0, 7, 12);
const DEVICE = asDeviceId(createUlid(FETCHED_AT, new Uint8Array(10).fill(7)));

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "modeltally-partial-"));
}

function loadSnapshot(opts?: {
  idSuffix?: string;
  fetchedAtMs?: number;
  deepseekCacheWrite?: number;
}) {
  const path = join(process.cwd(), "tests", "fixtures", "catalog-go-truncated.json");
  const payload = JSON.parse(readFileSync(path, "utf8")) as {
    data: Array<Record<string, unknown>>;
  };
  if (opts?.deepseekCacheWrite !== undefined) {
    const deepseek = payload.data.find((m) => m["id"] === "deepseek-v4.1-flash") as {
      cost: { text: { input: { cache: Record<string, unknown> } } };
    };
    deepseek.cost.text.input.cache["write"] = opts.deepseekCacheWrite;
  }
  return parseOpenAiCatalog({
    payload,
    sourceKind: "go",
    providerId: "opencode-go",
    sourceUrl: "https://example.invalid/go/models",
    fetchedAtMs: opts?.fetchedAtMs ?? FETCHED_AT,
    contentHash: `fixture-hash-${opts?.idSuffix ?? "base"}`,
    snapshotId: asUlid(opts?.idSuffix ?? "01ARZ3NDEKTSV4RRFFQ69G5FAV"),
  });
}

/** Seed sidecar with one deepseek message (cache_write unpriceable in
 * the base fixture) and run a strict pricing pass. */
function seedPartialSidecar(root: string) {
  const sourcePath = join(root, "opencode.db");
  const db = createSourceDb(sourcePath);
  insertSession(db, "sess-1", FETCHED_AT);
  insertMessage(db, {
    id: "msg-partial",
    sessionId: "sess-1",
    providerId: "opencode-go",
    modelId: "deepseek-v4.1-flash",
    timeCreatedMs: WED_NOON,
    tokens: { input: 1_000_000, output: 500_000, cacheWrite: 12_345 },
  });
  db.close();
  const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
  runIngest({
    reader: new OpencodeDbReader(sourcePath),
    database: sidecar.database,
    store: sidecar.store,
    deviceId: DEVICE,
  });
  const snapshot = loadSnapshot();
  sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
  const report = runPricing({
    database: sidecar.database,
    store: sidecar.store,
    snapshots: [snapshot],
  });
  return { sourcePath, sidecar, report };
}

const EXPECTED_KNOWN = (150_000n * 1_000_000n + 600_000n * 500_000n) * 10_000n;

describe("partial pricing storage, retry and doctor counters", () => {
  test("partial row stored, rerun is a no-op in its own bucket, new rate upgrades to full (I1/I6/I9)", () => {
    const root = tmpRoot();
    const { sidecar, report } = seedPartialSidecar(root);
    try {
      // Disjoint report buckets: priced counts FULL inserts only.
      assert.equal(report.priced, 0);
      assert.equal(report.partial, 1);
      assert.equal(report.unknown, 0);
      assert.deepEqual(report.partialUnknownByKind, { "cache_write:tokens": 1 });

      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.equal(facts.length, 1);
      const fact = facts[0] as (typeof facts)[number];
      assert.equal(fact.completeness, "partial");
      if (fact.completeness === "partial") {
        assert.equal(fact.knownExactScaledUsd, EXPECTED_KNOWN);
        assert.deepEqual(
          fact.unknownLines.map((u) => [u.kind, u.count]),
          [["cache_write", 12_345n]],
        );
      }

      // Doctor buckets: partial-only revision is unpriced, not priced.
      const counts = sidecar.database.transaction((tx) => ({
        pricedRows: sidecar.store.countCostRows(tx, "priced"),
        partialRows: sidecar.store.countCostRows(tx, "partial"),
        unpriced: sidecar.store.countUnpricedRevisions(tx),
        partialRevisions: sidecar.store.countPartialRevisions(tx),
        partialByProvider: sidecar.store.countPartialByProvider(tx),
        unpricedByProvider: sidecar.store.countUnpricedByProvider(tx),
        generations: sidecar.store.generationBreakdown(tx),
      }));
      assert.equal(counts.pricedRows, 0);
      assert.equal(counts.partialRows, 1);
      assert.equal(counts.unpriced, 1);
      assert.equal(counts.partialRevisions, 1);
      assert.equal(counts.partialByProvider.length, 1);
      assert.equal(counts.partialByProvider[0]?.count, 1);
      assert.equal(counts.partialByProvider[0]?.unknownTokens[0]?.kind, "cache_write");
      assert.equal(counts.unpricedByProvider.length, 0);
      const gen = counts.generations.find((g) => g.algoVersion === PRICE_GENERATION);
      assert.equal(gen?.partialRows, 1);
      assert.equal(gen?.fullRows, 0);

      // Idempotent rerun: retryable partial lands in its own bucket.
      const snap = loadSnapshot();
      const rerun = runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [snap] });
      assert.equal(rerun.priced, 0);
      assert.equal(rerun.partial, 0);
      assert.equal(rerun.partialAlreadyPresent, 1);
      assert.equal(rerun.unknown, 0);

      // A snapshot publishing cache_write (fetched before the message,
      // saved later) completes the revision on the next strict run.
      const snap2 = loadSnapshot({
        idSuffix: "01ARZ3NDEKTSV4RRFFQ69G5FBV",
        fetchedAtMs: FETCHED_AT + 86_400_000,
        deepseekCacheWrite: 0.375,
      });
      sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snap2));
      const upgraded = runPricing({
        database: sidecar.database,
        store: sidecar.store,
        snapshots: [snap, snap2],
      });
      assert.equal(upgraded.priced, 1);
      assert.equal(upgraded.partial, 0);
      const facts2 = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      assert.equal(facts2.length, 1);
      assert.equal(facts2[0]?.completeness, "full");
      if (facts2[0]?.completeness === "full") {
        assert.equal(
          facts2[0]?.exactScaledUsd,
          EXPECTED_KNOWN + 375_000n * 12_345n * 10_000n,
        );
      }
      const after = sidecar.database.transaction((tx) => ({
        unpriced: sidecar.store.countUnpricedRevisions(tx),
        partialRevisions: sidecar.store.countPartialRevisions(tx),
        pricedRows: sidecar.store.countCostRows(tx, "priced"),
      }));
      assert.equal(after.unpriced, 0);
      assert.equal(after.partialRevisions, 0);
      assert.equal(after.pricedRows, 1);
    } finally {
      sidecar.database.close();
    }
  });

  test("breakdown precedence: partial wins over a later attempt, reason retained (I9)", () => {
    const root = tmpRoot();
    const { sidecar } = seedPartialSidecar(root);
    try {
      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      const revisionId = facts[0]?.revisionId as never;
      sidecar.database.transaction((tx) =>
        sidecar.store.insertPricingAttempt(tx, {
          revisionId,
          normVersion: NORM_GENERATION,
          algoVersion: PRICE_GENERATION,
          pricingBasis: "at_time",
          reason: "unknown_model",
        }),
      );
      const partial = sidecar.database.transaction((tx) => sidecar.store.countPartialByProvider(tx));
      const unpriced = sidecar.database.transaction((tx) => sidecar.store.countUnpricedByProvider(tx));
      assert.equal(partial.length, 1);
      assert.equal(partial[0]?.count, 1);
      assert.deepEqual(partial[0]?.attemptReasons, [{ reason: "unknown_model", count: 1 }]);
      assert.equal(unpriced.length, 0);
    } finally {
      sidecar.database.close();
    }
  });

  test("norm-error revisions stay attempts, never partial (I15)", () => {
    const root = tmpRoot();
    const sourcePath = join(root, "opencode.db");
    const db = createSourceDb(sourcePath);
    insertSession(db, "sess-1", FETCHED_AT);
    insertRawMessage(db, {
      id: "msg-broken",
      sessionId: "sess-1",
      type: "assistant",
      timeMs: FETCHED_AT + 1000,
      data: "{not json",
    });
    db.close();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      runIngest({
        reader: new OpencodeDbReader(sourcePath),
        database: sidecar.database,
        store: sidecar.store,
        deviceId: DEVICE,
      });
      const snapshot = loadSnapshot();
      sidecar.database.transaction((tx) => sidecar.store.saveSnapshot(tx, snapshot));
      const report = runPricing({ database: sidecar.database, store: sidecar.store, snapshots: [snapshot] });
      assert.equal(report.partial, 0);
      assert.equal(report.unknown, 1);
      const partials = sidecar.database.transaction((tx) => sidecar.store.countPartialRevisions(tx));
      assert.equal(partials, 0);
    } finally {
      sidecar.database.close();
    }
  });
});

describe("partial pricing: representative selection", () => {
  test("basis-primary composite rank at both stages; legacy malformed JSON opaque (I3/I5)", () => {
    const root = tmpRoot();
    const sidecar = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const lineFor = (exact: bigint): PricedLine => ({
        kind: "input",
        unit: "tokens",
        count: 1n,
        rateUsdMicrosPerMillionTokens: exact / 10_000n,
        tierMinContextTokens: 0,
        factorScaled: 10_000,
        exactScaledUsd: exact,
        rateKind: "input",
      });
      const partialJson = (exact: bigint) =>
        serializeCostLines({
          completeness: "partial",
          lines: [lineFor(exact)],
          unknownLines: [{ kind: "cache_write", unit: "tokens", count: 3n, reason: "unknown_token_semantics" }],
        });
      const fullJson = (exact: bigint) =>
        serializeCostLines({ completeness: "full", lines: [lineFor(exact)], unknownLines: [] });

      const ids = new Map<string, string>();
      sidecar.database.transaction((tx) => {
        for (const messageId of ["sel-a", "sel-b", "sel-c", "sel-d", "sel-e"]) {
          sidecar.store.insertRevision(tx, {
            deviceId: DEVICE,
            messageId,
            srcRowid: 1,
            sessionId: "s-sel",
            sourceType: "assistant",
            seq: 0,
            timeCreatedMs: FETCHED_AT,
            timeUpdatedMs: FETCHED_AT,
            providerId: "opencode-go",
            modelId: "glm-5.3",
            rawDataJson: "{}",
            rawHash: `h-${messageId}`,
            normVersion: NORM_GENERATION,
            normStatus: "ok",
            tokenCounts: [],
          });
        }
        for (const r of tx.query("SELECT revision_id, message_id FROM src_message_revision", [], (x) => ({
          id: String(x["revision_id"]),
          m: String(x["message_id"]),
        }))) {
          ids.set(r.m, r.id);
        }
        const insert = (messageId: string, row: {
          snapshotId?: string;
          algo: string;
          norm: string;
          exact: bigint;
          basis: string;
          linesJson?: string;
        }) =>
          sidecar.store.insertCostRow(tx, {
            revisionId: ids.get(messageId) as never,
            normVersion: row.norm,
            algoVersion: row.algo,
            snapshotId: (row.snapshotId ?? "snap") as never,
            exactScaledUsd: row.exact,
            pricingBasis: row.basis,
            ...(row.linesJson !== undefined ? { linesJson: row.linesJson } : {}),
          });
        // A: legacy full retroactive vs current partial at_time -> partial wins (basis primary).
        insert("sel-a", { algo: "pricing-v1", norm: "go-tokens-v1", exact: 9_000_000n, basis: "retroactive_estimate" });
        insert("sel-a", { algo: PRICE_GENERATION, norm: NORM_GENERATION, exact: 1_000_000n, basis: "at_time", linesJson: partialJson(1_000_000n) });
        // B: legacy full fallback vs current partial at_time -> partial wins.
        insert("sel-b", { algo: "pricing-v1", norm: "go-tokens-v1", exact: 9_000_000n, basis: "fallback_assumption" });
        insert("sel-b", { algo: PRICE_GENERATION, norm: NORM_GENERATION, exact: 1_000_000n, basis: "at_time", linesJson: partialJson(1_000_000n) });
        // C: same generation, full retroactive vs partial at_time -> partial wins.
        insert("sel-c", { algo: PRICE_GENERATION, norm: NORM_GENERATION, exact: 2_000_000n, basis: "retroactive_estimate", linesJson: fullJson(2_000_000n) });
        insert("sel-c", { algo: PRICE_GENERATION, norm: NORM_GENERATION, exact: 1_000_000n, basis: "at_time", linesJson: partialJson(1_000_000n) });
        // D: same generation + basis, partial at_time vs full at_time -> full wins.
        insert("sel-d", { snapshotId: "snap-d1", algo: PRICE_GENERATION, norm: NORM_GENERATION, exact: 1_000_000n, basis: "at_time", linesJson: partialJson(1_000_000n) });
        insert("sel-d", { snapshotId: "snap-d2", algo: PRICE_GENERATION, norm: NORM_GENERATION, exact: 2_000_000n, basis: "at_time", linesJson: fullJson(2_000_000n) });
        // E: legacy malformed lines_json is opaque full, never throws.
        insert("sel-e", { algo: "pricing-v1", norm: "go-tokens-v1", exact: 777_000_000n, basis: "at_time", linesJson: "{garbage" });
      });
      const facts = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx));
      const byMsg = new Map(facts.map((f) => [f.messageId, f]));
      for (const mid of ["sel-a", "sel-b", "sel-c"]) {
        const f = byMsg.get(mid);
        assert.equal(f?.completeness, "partial", mid);
        if (f?.completeness === "partial") assert.equal(f.knownExactScaledUsd, 1_000_000n, mid);
      }
      const d = byMsg.get("sel-d");
      assert.equal(d?.completeness, "full");
      if (d?.completeness === "full") assert.equal(d.exactScaledUsd, 2_000_000n);
      const e = byMsg.get("sel-e");
      assert.equal(e?.completeness, "full");
      if (e?.completeness === "full") assert.equal(e.exactScaledUsd, 777_000_000n);
    } finally {
      sidecar.database.close();
    }
  });
});

describe("partial pricing: export/import", () => {
  test("v3 round-trip, semantic lines_json compare, partition poison rejected (I10)", () => {
    const root = tmpRoot();
    const { sidecar } = seedPartialSidecar(root);
    const hash = (t: string) => createHash("sha256").update(t).digest("hex");
    try {
      const payload = sidecar.database.transaction((tx) => sidecar.store.exportTables(tx));
      const envelope = buildExportEnvelope({
        deviceId: DEVICE,
        cursor: "0",
        exportedAtMs: FETCHED_AT,
        payload,
        hash,
      });
      assert.equal(envelope.schemaVersion, 3);
      assert.equal(verifyExportEnvelope(envelope, hash), true);

      const target = openSidecar(join(root, "target.db"), { create: true });
      try {
        target.database.transaction((tx) => target.store.importTables(tx, payload));
        const facts = target.database.transaction((tx) => target.store.listPricedFacts(tx));
        assert.equal(facts.length, 1);
        assert.equal(facts[0]?.completeness, "partial");

        // Reordered lines_json keys: semantically identical, no conflict.
        const reordered = JSON.parse(JSON.stringify(payload)) as Record<string, unknown[]>;
        const costRows = reordered["msg_cost"] as Array<Record<string, unknown>>;
        for (const row of costRows) {
          const parsed = JSON.parse(String(row["lines_json"])) as Record<string, unknown>;
          row["lines_json"] = JSON.stringify({
            unknownLines: parsed["unknownLines"],
            lines: parsed["lines"],
            completeness: parsed["completeness"],
            retroactive: parsed["retroactive"],
          });
        }
        const counts = target.database.transaction((tx) => target.store.importTables(tx, reordered));
        assert.equal(counts["msg_cost"], 0);

        // Partition poison: unknown count no longer matches token_count.
        const poisoned = JSON.parse(JSON.stringify(payload)) as Record<string, unknown[]>;
        const poisonRows = poisoned["msg_cost"] as Array<Record<string, unknown>>;
        for (const row of poisonRows) {
          const parsed = JSON.parse(String(row["lines_json"])) as {
            unknownLines: Array<Record<string, unknown>>;
          };
          parsed.unknownLines[0] = { ...parsed.unknownLines[0], count: "999999" };
          row["lines_json"] = JSON.stringify(parsed);
        }
        const fresh = openSidecar(join(root, "fresh.db"), { create: true });
        try {
          assert.throws(
            () => fresh.database.transaction((tx) => fresh.store.importTables(tx, poisoned)),
            /partition/,
          );
          // NULL lines_json under the partial-capable generation is
          // rejected at import, not read as a full fact (Luna 1/Savant 2).
          const nullPoisoned = JSON.parse(JSON.stringify(payload)) as Record<string, unknown[]>;
          for (const row of nullPoisoned["msg_cost"] as Array<Record<string, unknown>>) {
            row["lines_json"] = null;
          }
          assert.throws(
            () => fresh.database.transaction((tx) => fresh.store.importTables(tx, nullPoisoned)),
            /lines_json required/,
          );
        } finally {
          fresh.database.close();
        }
      } finally {
        target.database.close();
      }
    } finally {
      sidecar.database.close();
    }
  });
});

describe("partial pricing: CLI doctor/report", () => {
  test("doctor buckets and report partial fields are explicit (I9)", () => {
    const root = tmpRoot();
    const { sourcePath, sidecar } = seedPartialSidecar(root);
    const sidecarPath = join(root, "sidecar.db");
    sidecar.database.close();
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    interface CliOut {
      counts: {
        partialRevisions: number;
        unknownRevisions: number;
        pricedRevisions: number;
        unpricedRevisions: number;
        generations: Array<{ partialRows: number }>;
      };
      pricingSummary: {
        partialRevisions: number;
        monthlyPartialFacts: number;
        monthlyCompletenessCounts: { partial: number };
        monthlyUnknownTokens: Array<{ kind: string }>;
      };
      listUsdByProvider: Array<{
        pricedFacts: number;
        usdMicrosRounded: string;
        partialPricedFacts: number;
      }>;
      warning?: string;
      residual: unknown[];
    }
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliPath, ...args], {
          encoding: "utf8",
          env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
        }),
      ) as CliOut;

    const doctor = run(["doctor", "--db", sourcePath, "--sidecar", sidecarPath]);
    assert.equal(doctor.counts.partialRevisions, 1);
    assert.equal(doctor.counts.unknownRevisions, 0);
    assert.equal(doctor.counts.pricedRevisions, 0);
    assert.equal(doctor.counts.unpricedRevisions, 1);
    assert.equal(doctor.counts.generations[0]?.partialRows, 1);

    const report = run(["report", "--db", sourcePath, "--sidecar", sidecarPath]);
    assert.equal(report.pricingSummary.partialRevisions, 1);
    assert.equal(report.pricingSummary.monthlyPartialFacts, 1);
    assert.equal(report.pricingSummary.monthlyCompletenessCounts.partial, 1);
    assert.equal(report.pricingSummary.monthlyUnknownTokens[0]?.kind, "cache_write");
    assert.equal(report.listUsdByProvider[0]?.pricedFacts, 0);
    assert.equal(report.listUsdByProvider[0]?.usdMicrosRounded, "0");
    assert.equal(report.listUsdByProvider[0]?.partialPricedFacts, 1);
    assert.match(String(report.warning ?? ""), /no priced facts contribute share/);
    assert.deepEqual(report.residual, []);
  });

  test("residual suppressed when at-time partial hides a full retroactive row (Savant 1)", () => {
    const root = tmpRoot();
    const { sourcePath, sidecar } = seedPartialSidecar(root);
    const sidecarPath = join(root, "sidecar.db");
    // Same revision also has a FULL retroactive row (worse basis):
    // default facts view selects the at-time partial, quota
    // contribution is 0, and countUnpricedRevisions is 0 (hasFull).
    const fact = sidecar.database.transaction((tx) => sidecar.store.listPricedFacts(tx))[0];
    assert.ok(fact);
    if (fact?.completeness !== "partial") assert.fail("expected seeded partial fact");
    sidecar.database.transaction((tx) =>
      sidecar.store.insertCostRow(tx, {
        revisionId: fact.revisionId,
        normVersion: NORM_GENERATION,
        algoVersion: PRICE_GENERATION,
        snapshotId: fact.snapshotId as never,
        exactScaledUsd: 5_000n,
        pricingBasis: "retroactive_estimate",
        linesJson: serializeCostLines({
          completeness: "full",
          lines: [{
            kind: "input", unit: "tokens", count: 5_000n,
            rateUsdMicrosPerMillionTokens: 1n, tierMinContextTokens: 0,
            factorScaled: 1, exactScaledUsd: 5_000n, rateKind: "input",
          }],
          unknownLines: [],
        }),
      }),
    );
    sidecar.database.close();
    const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
    const report = JSON.parse(
      execFileSync(process.execPath, [cliPath, "report", "--db", sourcePath, "--sidecar", sidecarPath], {
        encoding: "utf8",
        env: { ...process.env, MODELTALLY_GO_API_KEY: "" },
      }),
    ) as {
      warning?: string;
      residual: unknown[];
      pricingSummary: { unpricedRevisions: number; monthlyPartialFacts?: number };
    };
    assert.equal(report.pricingSummary.unpricedRevisions, 0);
    assert.equal(report.pricingSummary.monthlyPartialFacts, 1);
    assert.match(String(report.warning ?? ""), /no priced facts contribute share/);
    assert.deepEqual(report.residual, []);
  });
});
