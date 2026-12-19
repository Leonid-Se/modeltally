import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asDeviceId, createUlid } from "../../src/domain/identity.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { buildTariffReport } from "../../src/core/tariff-report.js";
import type { ProjectionFact } from "../../src/core/tariff-projection.js";

const T0 = Date.UTC(2026, 0, 1);
const BOUNDARY = Date.UTC(2026, 0, 10, 12);
const DEVICE = asDeviceId(createUlid(T0, new Uint8Array(10).fill(9)));

function fact(id: string, overrides?: Partial<ProjectionFact>): ProjectionFact {
  return {
    id,
    revisionId: "rev-1",
    basis: "at_time",
    recordedAtMs: T0,
    acceptedAtMs: T0,
    completeness: "full",
    ...overrides,
  };
}

describe("tariff report composition", () => {
  test("date-only official boundary preserves precision and never guesses inside the day", () => {
    const base = {
      revisionId: "rev-1", asOfMs: T0 + 1000, clock: "recorded" as const,
      facts: [fact("f1")], usage: "positive" as const,
      boundary: { officialDates: ["2026-01-10"], modelUsedInInterval: true, hiddenChangesPossible: false, clockReliable: true },
    };
    const during = buildTariffReport({ ...base, callTimeMs: BOUNDARY });
    assert.deepEqual(during.label, { date: "2026-01-10", provenance: "official", precision: "date" });
    assert.equal(during.newTariffApplies, undefined);
    assert.equal(buildTariffReport({ ...base, callTimeMs: Date.UTC(2026, 0, 9, 9) }).newTariffApplies, false);
    assert.equal(buildTariffReport({ ...base, callTimeMs: Date.UTC(2026, 0, 11) }).newTariffApplies, undefined);
    assert.equal(buildTariffReport({ ...base, callTimeMs: Date.UTC(2026, 0, 11, 12) }).newTariffApplies, true);
    // An unsafe/non-finite call time never becomes a `true`.
    assert.equal(buildTariffReport({ ...base, callTimeMs: Number.POSITIVE_INFINITY }).newTariffApplies, undefined);
    assert.equal(buildTariffReport({ ...base, callTimeMs: Number.MAX_SAFE_INTEGER + 1 }).newTariffApplies, undefined);
    const unreliable = buildTariffReport({ ...base, boundary: { ...base.boundary, clockReliable: false } });
    assert.deepEqual(unreliable.boundary, { status: "unknown", reason: "clock_or_interval" });
  });
  test("official exact boundary gives one date + provenance, projection selected", () => {
    const report = buildTariffReport({
      revisionId: "rev-1",
      asOfMs: T0 + 1000,
      clock: "recorded",
      facts: [fact("f1")],
      boundary: {
        observedBeforeMs: BOUNDARY - 60_000,
        observedAfterMs: BOUNDARY + 60_000,
        officialExactMs: [BOUNDARY],
        modelUsedInInterval: true,
        hiddenChangesPossible: false,
        clockReliable: true,
      },
      usage: "positive",
      callTimeMs: BOUNDARY,
    });
    assert.equal(report.boundary.status, "resolved");
    assert.deepEqual(report.label, { date: "2026-01-10", provenance: "official" });
    assert.equal(report.projection.status, "selected");
    // T >= max(L, X) with no launch anchor.
    assert.equal(report.newTariffApplies, true);
  });

  test("midpoint is last resort only for used models; label says estimate", () => {
    const base = {
      revisionId: "rev-1",
      asOfMs: T0 + 1000,
      clock: "recorded" as const,
      facts: [fact("f1")],
      usage: "positive" as const,
    };
    const used = buildTariffReport({
      ...base,
      boundary: {
        observedBeforeMs: T0,
        observedAfterMs: T0 + 100_000,
        modelUsedInInterval: true,
        hiddenChangesPossible: false,
        clockReliable: true,
      },
    });
    assert.equal(used.boundary.status, "resolved");
    if (used.boundary.status === "resolved") assert.equal(used.boundary.method, "midpoint");
    assert.deepEqual(used.label, { date: "2026-01-01", provenance: "estimate" });
    const unused = buildTariffReport({
      ...base,
      usage: "none",
      boundary: {
        observedBeforeMs: T0,
        observedAfterMs: T0 + 100_000,
        modelUsedInInterval: false,
        hiddenChangesPossible: false,
        clockReliable: true,
      },
    });
    assert.equal(unused.boundary.status, "unknown");
    assert.equal(unused.label, undefined);
  });

  test("conflicting correction heads are a conflict, not last-write-wins", () => {
    const report = buildTariffReport({
      revisionId: "rev-1",
      asOfMs: T0 + 10_000,
      clock: "recorded",
      facts: [
        fact("f1"),
        fact("f2"),
        fact("f3", { supersedesId: "f1" }),
        fact("f4", { supersedesId: "f1" }),
      ],
      boundary: {
        modelUsedInInterval: true,
        hiddenChangesPossible: false,
        clockReliable: true,
      },
      usage: "positive",
    });
    assert.equal(report.projection.status, "unknown");
    if (report.projection.status === "unknown") {
      assert.equal(report.projection.reason, "conflict");
    }
  });
});

describe("tariff report from the sidecar and CLI", () => {
  test("CLI displays a stored date-only claim without an invented timestamp", () => {
    const root = mkdtempSync(join(tmpdir(), "modeltally-date-only-"));
    const path = join(root, "sidecar.db");
    const opened = openSidecar(path, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('date-rev', ?, 'msg', 1, 'sess', 'assistant', 0, ?, ?, '{}', 'h', ?)`,
          [DEVICE, T0, T0, T0],
        );
        opened.store.insertBoundaryEvidence(tx, {
          id: "date-evidence", category: "price", method: "official", recordedAtMs: T0,
          claimedEffectiveDate: "2026-01-10",
        });
      });
      const report = JSON.parse(execFileSync(process.execPath, [
        join(process.cwd(), "dist", "src", "cli", "main.js"), "tariff", "report",
        "--revision", "date-rev", "--sidecar", path, "--db", join(root, "absent-source.db"),
        "--as-of", new Date(T0 + 1000).toISOString(), "--call-time", new Date(BOUNDARY).toISOString(),
      ], { encoding: "utf8" })) as { boundary: Record<string, unknown>; label: Record<string, unknown>; newTariffApplies?: boolean };
      assert.deepEqual(report.boundary, { status: "resolved", date: "2026-01-10", precision: "date", method: "official" });
      assert.equal(report.label["precision"], "date");
      assert.equal(report.newTariffApplies, undefined);
    } finally { opened.database.close(); }
  });
  test("date-only evidence round-trips and referenced bad clock makes boundary unknown", () => {
    const root = mkdtempSync(join(tmpdir(), "modeltally-date-boundary-"));
    const path = join(root, "sidecar.db");
    const opened = openSidecar(path, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('date-rev', ?, 'msg', 1, 'sess', 'assistant', 0, ?, ?, '{}', 'h', ?)`,
          [DEVICE, T0, T0, T0],
        );
        opened.store.insertObservation(tx, {
          id: "clock-observation", kind: "catalog_fetch", sourceKind: "zen",
          sourceUrl: "https://example.invalid", observedAtMs: T0, acceptedAtMs: T0,
          status: "unavailable", provenanceJson: '{"clockQuality":"unreliable"}',
        });
        opened.store.insertBoundaryEvidence(tx, {
          id: "date-evidence", category: "price", method: "official", recordedAtMs: T0,
          claimedEffectiveDate: "2026-01-10", evidenceJson: '{"observationIds":["clock-observation"]}',
        });
      });
      const inputs = opened.database.transaction((tx) => opened.store.tariffReportInputs(tx, "date-rev", T0 + 1));
      assert.equal(inputs.boundary[0]?.claimedEffectiveDate, "2026-01-10");
      assert.equal(inputs.boundary[0]?.claimedEffectiveAtMs, undefined);
      assert.deepEqual(inputs.boundary[0]?.clockQualities, ["unreliable"]);
      const cli = join(process.cwd(), "dist", "src", "cli", "main.js");
      const report = JSON.parse(execFileSync(process.execPath, [
        cli, "tariff", "report", "--revision", "date-rev", "--sidecar", path,
        "--db", join(root, "absent-source.db"), "--as-of", new Date(T0 + 1000).toISOString(),
      ], { encoding: "utf8" })) as { boundary: { status: string; reason?: string } };
      assert.deepEqual(report.boundary, { status: "unknown", reason: "clock_or_interval" });
    } finally { opened.database.close(); }
  });
  test("stored boundary, launch and fact chain feed the CLI report", () => {
    const root = mkdtempSync(join(tmpdir(), "modeltally-tariff-report-"));
    const path = join(root, "sidecar.db");
    const opened = openSidecar(path, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-1', ?, 'msg-1', 1, 'sess-1', 'assistant', 0, ?, ?, '{}', 'h1', ?)`,
          [DEVICE, T0, T0, T0],
        );
        opened.store.insertBoundaryEvidence(tx, {
          id: "ev-official", category: "price", claimedEffectiveAtMs: BOUNDARY,
          observedBeforeMs: BOUNDARY - 60_000, observedAfterMs: BOUNDARY + 60_000,
          method: "official", recordedAtMs: T0,
        });
        opened.store.insertLaunch(tx, {
          id: "launch-1", deviceId: DEVICE, runId: "run-1", anchor: "setup", source: "client",
          launchedAtMs: BOUNDARY - 120_000, refreshStatus: "confirmed",
        });
        opened.store.insertCostRow(tx, {
          revisionId: "rev-1" as never, normVersion: "normgen-test",
          algoVersion: "pricegen-test", exactScaledUsd: 0n,
          pricingBasis: "at_time",
          linesJson: JSON.stringify({ completeness: "full", lines: [], unknownLines: [] }),
        });
      });
      const cli = join(process.cwd(), "dist", "src", "cli", "main.js");
      const out = execFileSync(process.execPath, [
        cli, "tariff", "report", "--revision", "rev-1", "--sidecar", path,
        // Fact rows carry local priced_at (= now): project as-of after it.
        "--as-of", new Date(Date.now() + 60_000).toISOString(),
        "--call-time", new Date(BOUNDARY + 1).toISOString(),
      ], { encoding: "utf8" });
      const report = JSON.parse(out) as {
        boundary: { status: string; method?: string };
        label?: { date: string; provenance: string };
        projection: { status: string };
        newTariffApplies?: boolean;
      };
      assert.equal(report.boundary.status, "resolved");
      assert.equal(report.boundary.method, "official");
      assert.deepEqual(report.label, { date: "2026-01-10", provenance: "official" });
      assert.equal(report.projection.status, "selected");
      assert.equal(report.newTariffApplies, true);
    } finally {
      opened.database.close();
    }
  });

  test("CLI uses a confirmed device launch and excludes evidence recorded after the cutoff", () => {
    const root = mkdtempSync(join(tmpdir(), "modeltally-tariff-report-"));
    const path = join(root, "sidecar.db");
    const opened = openSidecar(path, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-1', ?, 'msg-1', 1, 'sess-1', 'assistant', 0, ?, ?, '{}', 'h1', ?)`,
          [DEVICE, T0, T0, T0],
        );
        opened.store.insertLaunch(tx, {
          id: "covered", deviceId: DEVICE, runId: "run-1", anchor: "setup", source: "client",
          launchedAtMs: BOUNDARY, refreshStatus: "confirmed",
        });
        opened.store.insertLaunch(tx, {
          id: "future", deviceId: DEVICE, runId: "run-2", anchor: "setup", source: "server",
          launchedAtMs: BOUNDARY + 200, refreshStatus: "confirmed",
        });
        opened.store.insertBoundaryEvidence(tx, {
          id: "later-evidence", category: "price", method: "official",
          claimedEffectiveAtMs: BOUNDARY - 500, recordedAtMs: BOUNDARY + 300,
        });
      });
      const cli = join(process.cwd(), "dist", "src", "cli", "main.js");
      const reportAt = (asOf: number) => JSON.parse(execFileSync(process.execPath, [
        cli, "tariff", "report", "--revision", "rev-1", "--sidecar", path,
        "--as-of", new Date(asOf).toISOString(),
        "--call-time", new Date(BOUNDARY + 50).toISOString(),
      ], { encoding: "utf8" })) as ReturnType<typeof buildTariffReport>;
      assert.equal(reportAt(BOUNDARY - 1).boundary.status, "unknown");
      const launch = reportAt(BOUNDARY + 100);
      assert.deepEqual(launch.boundary, { status: "resolved", atMs: BOUNDARY, method: "launch" });
      assert.equal(launch.label?.provenance, "launch");
      assert.equal(launch.newTariffApplies, true);
      const official = reportAt(BOUNDARY + 400);
      assert.equal(official.label?.provenance, "official");
      assert.equal(official.newTariffApplies, true);
    } finally {
      opened.database.close();
    }
  });

  test("report ignores other-scope evidence and unconfirmed/server launches", () => {
    const root = mkdtempSync(join(tmpdir(), "modeltally-tariff-report-"));
    const path = join(root, "sidecar.db");
    const opened = openSidecar(path, { create: true });
    try {
      const data = opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, raw_data, raw_hash, created_at)
           VALUES ('rev-1', ?, 'msg-1', 1, 'sess-1', 'assistant', 0, ?, ?, '{}', 'h1', ?)`,
          [DEVICE, T0, T0, T0],
        );
        tx.execute(
          "UPDATE src_message_revision SET provider_id = 'opencode', model_id = 'm1' WHERE revision_id = 'rev-1'",
        );
        opened.store.insertBoundaryEvidence(tx, {
          id: "ev-other-model", category: "price",
          scopeJson: JSON.stringify({ model: "m2" }),
          claimedEffectiveAtMs: BOUNDARY, observedBeforeMs: BOUNDARY - 60_000,
          observedAfterMs: BOUNDARY + 60_000, method: "official", recordedAtMs: T0,
        });
        opened.store.insertBoundaryEvidence(tx, {
          id: "ev-unknown-scope-field", category: "price",
          scopeJson: JSON.stringify({ providerId: "opencode", accountId: "other" }),
          claimedEffectiveAtMs: BOUNDARY, observedBeforeMs: BOUNDARY - 60_000,
          observedAfterMs: BOUNDARY + 60_000, method: "official", recordedAtMs: T0,
        });
        opened.store.insertLaunch(tx, {
          id: "launch-1", deviceId: DEVICE, runId: "run-1", anchor: "setup",
          source: "client", launchedAtMs: BOUNDARY - 120_000, refreshStatus: "started",
        });
        return opened.store.tariffReportInputs(tx, "rev-1");
      });
      assert.deepEqual(data.boundary, []);
      assert.equal(data.launch?.refreshConfirmed, false);
      const report = buildTariffReport({
        revisionId: "rev-1",
        asOfMs: T0 + 1000,
        clock: "accepted",
        facts: [fact("f1")],
        boundary: {
          ...(data.launch !== undefined ? { launch: data.launch } : {}),
          modelUsedInInterval: true,
          hiddenChangesPossible: false,
          clockReliable: true,
        },
        usage: "positive",
      });
      assert.equal(report.boundary.status, "unknown");
    } finally {
      opened.database.close();
    }
  });
});
