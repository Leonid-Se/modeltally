import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { asDeviceId, asUlid } from "../../src/domain/identity.js";
import { subscriptionPriceUsdMicros } from "../../src/domain/money.js";
import {
  planVersionAt,
  windowInterval,
  type Plan,
  type WindowSpec,
} from "../../src/domain/plans.js";
import {
  residualEstimated,
  residualFromProvider,
  tightestWindow,
  windowPace,
} from "../../src/core/plan.js";
import {
  computedModelShares,
  factQuotaShareScaled,
  reconcileModelShares,
  reconcileWindows,
  totalComputedShare,
  windowPercentFromMonthlyShare,
  type Coverage,
} from "../../src/core/reconcile.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import {
  buildExportEnvelope,
  dedupeById,
  verifyExportEnvelope,
} from "../../src/core/export.js";
import { createHash } from "node:crypto";

const MONDAY_ANCHOR = Date.UTC(2026, 0, 5); // Monday 2026-01-05 00:00 UTC

describe("window intervals (UTC)", () => {
  const weekly: WindowSpec = {
    key: "weekly", kind: "fixed", lengthMs: 7 * 24 * 3600_000,
    anchorMs: MONDAY_ANCHOR, capPercent: 50,
  };

  test("fixed weekly interval aligns to Monday anchor", () => {
    const wed = windowInterval(weekly, Date.UTC(2026, 0, 7, 12));
    assert.equal(wed.startMs, MONDAY_ANCHOR);
    assert.equal(wed.endMs, MONDAY_ANCHOR + 7 * 24 * 3600_000);
    const nextMon = windowInterval(weekly, Date.UTC(2026, 0, 12, 0, 0, 0, 1));
    assert.equal(nextMon.startMs, MONDAY_ANCHOR + 7 * 24 * 3600_000);
  });

  test("calendar monthly clamps anchor day 31 in February", () => {
    const monthly: WindowSpec = {
      key: "monthly", kind: "calendarMonthly", anchorMs: Date.UTC(2026, 0, 31), capPercent: 100,
    };
    // Anchor day 31 clamps: the Feb interval is [Jan 31, Feb 28).
    const feb = windowInterval(monthly, Date.UTC(2026, 1, 15));
    assert.equal(feb.startMs, Date.UTC(2026, 0, 31));
    assert.equal(feb.endMs, Date.UTC(2026, 1, 28));
    const jan = windowInterval(monthly, Date.UTC(2026, 0, 31, 12));
    assert.equal(jan.startMs, Date.UTC(2026, 0, 31));
    assert.equal(jan.endMs, Date.UTC(2026, 1, 28));
  });

  test("calendar monthly preserves anchor time-of-day", () => {
    const anchor = Date.UTC(2027, 0, 12, 16, 21, 42);
    const monthly: WindowSpec = {
      key: "monthly", kind: "calendarMonthly", anchorMs: anchor, capPercent: 100,
    };
    const interval = windowInterval(monthly, Date.UTC(2026, 11, 20));
    assert.equal(interval.startMs, Date.UTC(2026, 11, 12, 16, 21, 42));
    assert.equal(interval.endMs, anchor);
  });

  test("invalid specs rejected", () => {
    assert.throws(
      () => windowInterval({ key: "x", kind: "fixed", anchorMs: 0, capPercent: 10 }, 0),
      RangeError,
    );
    assert.throws(
      () => windowInterval({ key: "x", kind: "fixed", lengthMs: 1000, anchorMs: 0, capPercent: 0 }, 0),
      RangeError,
    );
  });
});

describe("plan versions and caps", () => {
  const plan: Plan = {
    id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    providerId: "opencode-go",
    tierKey: "go",
    versions: [
      {
        id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"), version: 1,
        monthlyPriceUsdMicros: subscriptionPriceUsdMicros(10_000_000),
        effectiveFromMs: 1000, tierKey: "go", windows: [],
      },
      {
        id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FCV"), version: 2,
        monthlyPriceUsdMicros: subscriptionPriceUsdMicros(20_000_000),
        effectiveFromMs: 5000, tierKey: "go-plus", windows: [],
      },
    ],
  };

  test("planVersionAt picks latest effective version", () => {
    assert.equal(planVersionAt(plan, 999), undefined);
    assert.equal(planVersionAt(plan, 1000)?.version, 1);
    assert.equal(planVersionAt(plan, 4999)?.version, 1);
    assert.equal(planVersionAt(plan, 5000)?.version, 2);
  });

});

describe("pace and residual", () => {
  const coverage: Coverage = { devicesIncluded: [asDeviceId("01ARZ3NDEKTSV4RRFFQ69G5FAV")], complete: false };

  test("pace sums usage inside the window and estimates exhaustion", () => {
    const spec: WindowSpec = {
      key: "rolling", kind: "fixed", lengthMs: 5 * 3600_000,
      anchorMs: Date.UTC(2026, 0, 5, 0), capPercent: 20,
    };
    const pace = windowPace({
      spec, atMs: Date.UTC(2026, 0, 5, 1),
      usage: [
        { timestampMs: Date.UTC(2026, 0, 5, 0, 30), sharePercentScaled: 5_000_000n },
        { timestampMs: Date.UTC(2026, 0, 4, 23, 0), sharePercentScaled: 9_000_000n }, // outside
      ],
    });
    assert.equal(pace.usedPercentScaled, 5_000_000n);
    assert.equal(pace.minutesToReset, 240);
    // 5% used in 60 min of a 20% cap -> 15% left at 5%/h -> 180 min
    assert.equal(pace.minutesToExhaustionAtPace, 180);
    assert.equal(tightestWindow([pace])?.spec.key, "rolling");
  });

  test("pace intervalOverride keeps all-history pace consistent with percent", () => {
    const spec: WindowSpec = {
      key: "monthly", kind: "calendarMonthly",
      anchorMs: Date.UTC(2027, 0, 12, 16, 21, 42), capPercent: 100,
    };
    const usage = [{ timestampMs: Date.UTC(2026, 0, 1), sharePercentScaled: 30_000_000n }];
    const grid = windowPace({ spec, atMs: Date.UTC(2026, 11, 14), usage });
    assert.equal(grid.usedPercentScaled, 0n); // January point outside current month grid
    const overridden = windowPace({
      spec, atMs: Date.UTC(2026, 11, 14), usage,
      intervalOverride: { startMs: 0, endMs: Date.UTC(2026, 11, 14) },
    });
    assert.equal(overridden.usedPercentScaled, 30_000_000n);
  });

  test("fallback_assumption facts never contribute to quota share", () => {
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
        goMonthlyUsageUsdMicros: { go: 15_000_000n },
      }],
    };
    const base = {
      providerId: "opencode-go", modelId: "m1",
      exactScaledUsd: 1_500_000n * 10_000_000_000n, snapshotId: snapshot.id,
    };
    assert.equal(factQuotaShareScaled(base, [snapshot], "go"), 10_000_000n);
    assert.equal(
      factQuotaShareScaled({ ...base, pricingBasis: "fallback_assumption" }, [snapshot], "go"),
      undefined,
    );
  });

  test("residual observed from provider, estimated locally, unknown otherwise", () => {
    const provider = {
      capturedAtMs: 1234,
      windows: [
        { key: "monthly", status: "ok", percent: 30, resetsAtMs: 9999 },
      ],
    };
    const observed = residualFromProvider({ provider, windowKey: "monthly", coverage });
    assert.equal(observed.kind, "observed");
    if (observed.kind === "observed") {
      assert.equal(observed.remainingPercentScaled, 70_000_000n);
      assert.equal(observed.resetsAtMs, 9999);
    }
    const missing = residualFromProvider({ provider, windowKey: "weekly", coverage });
    assert.equal(missing.kind, "unknown");
    const estimated = residualEstimated({
      computedUsedPercentScaled: 25_000_000n, coverage, atMs: 5000,
    });
    assert.equal(estimated.kind, "estimated");
    if (estimated.kind === "estimated") {
      assert.equal(estimated.remainingPercentScaled, 75_000_000n);
      assert.equal(estimated.coverage.complete, false);
    }
  });
});

describe("reconcile (synthetic provider breakdown, 3 models)", () => {
  test("per-model shares within ±2pp pass, drift is flagged", () => {
    const coverage: Coverage = { devicesIncluded: [], complete: true };
    const computed = [
      { providerId: "opencode-go", modelId: "deepseek-v4.1-flash", computedSharePercentScaled: 10_000_000n },
      { providerId: "opencode-go", modelId: "glm-5.3", computedSharePercentScaled: 20_000_000n },
      { providerId: "opencode-go", modelId: "grok-4.7", computedSharePercentScaled: 5_500_000n },
    ];
    const providerByModel = new Map<string, bigint>([
      ["opencode-go\u0000deepseek-v4.1-flash", 11_000_000n], // +1pp
      ["opencode-go\u0000glm-5.3", 22_000_000n], // +2pp exactly
      ["opencode-go\u0000grok-4.7", 500_000n], // -5pp drift
    ]);
    const rows = reconcileModelShares({ computed, providerByModel, coverage });
    assert.equal(rows[0]?.withinTolerance, true);
    assert.equal(rows[1]?.withinTolerance, true);
    assert.equal(rows[2]?.withinTolerance, false);
    assert.equal(rows[2]?.diffPercentScaled, 5_000_000n);
    assert.equal(totalComputedShare(rows), 35_500_000n);
  });

  test("window reconcile against /usage-shape snapshot", () => {
    const rows = reconcileWindows({
      computedByWindow: { monthly: 31_000_000n, weekly: 12_000_000n },
      provider: {
        capturedAtMs: 1,
        windows: [
          { key: "monthly", status: "ok", percent: 30 },
          { key: "weekly", status: "ok", percent: 11 },
        ],
      },
      coverage: { devicesIncluded: [], complete: false },
    });
    // Incomplete coverage: no tolerance verdict, marked provisional.
    assert.equal(rows[0]?.withinTolerance, undefined);
    assert.equal(rows[0]?.provisional, true);
    assert.equal(rows[0]?.diffPercentScaled, 1_000_000n);
    assert.equal(rows[1]?.provisional, true);
    // Provider percent is floored upstream: true value in [30, 31).
    assert.equal(rows[0]?.providerPercentLowerScaled, 30_000_000n);
    assert.equal(rows[0]?.providerPercentUpperExclusiveScaled, 31_000_000n);
  });

  test("complete coverage yields a tolerance verdict", () => {
    const rows = reconcileWindows({
      computedByWindow: { monthly: 31_500_000n },
      provider: {
        capturedAtMs: 1,
        windows: [{ key: "monthly", status: "ok", percent: 30 }],
      },
      coverage: { devicesIncluded: [], complete: true },
    });
    assert.equal(rows[0]?.withinTolerance, true);
    assert.equal(rows[0]?.provisional, undefined);
  });

  test("uncomputed window is absent, never a fabricated zero or drift", () => {
    const rows = reconcileWindows({
      computedByWindow: { monthly: 31_000_000n },
      provider: {
        capturedAtMs: 1,
        windows: [
          { key: "weekly", status: "ok", percent: 96 },
          { key: "monthly", status: "ok", percent: 30 },
        ],
      },
      coverage: { devicesIncluded: [], complete: false },
    });
    const weekly = rows.find((r) => r.windowKey === "weekly");
    assert.equal(weekly?.computedPercentScaled, undefined);
    assert.equal(weekly?.diffPercentScaled, undefined);
    assert.equal(weekly?.withinTolerance, undefined);
    assert.equal(weekly?.providerPercentScaled, 96_000_000n);
  });

  test("window percent normalizes monthly share by the window cap", () => {
    // 10% of monthly allowance inside a 20% rolling cap = 50% of window
    assert.equal(windowPercentFromMonthlyShare(10_000_000n, 20), 50_000_000n);
    assert.equal(windowPercentFromMonthlyShare(10_000_000n, 100), 10_000_000n);
    assert.equal(windowPercentFromMonthlyShare(48_000_000n, 50), 96_000_000n);
  });

  test("per-fact plan version selects its tier denominator", () => {
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
        goMonthlyUsageUsdMicros: { go: 15_000_000n, "go-plus": 60_000_000n },
      }],
    };
    const goVersionId = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV");
    const plusVersionId = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FCV");
    const plans: Plan[] = [{
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FDV"),
      providerId: "opencode-go",
      tierKey: "go",
      versions: [
        {
          id: goVersionId, version: 1, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(10_000_000),
          effectiveFromMs: 0, tierKey: "go", windows: [],
        },
        {
          id: plusVersionId, version: 2, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(40_000_000),
          effectiveFromMs: 1000, tierKey: "go-plus", windows: [],
        },
      ],
    }];
    const cost = 1_500_000n * 10_000_000_000n;
    const rows = computedModelShares({
      facts: [
        { providerId: "opencode-go", modelId: "m1", exactScaledUsd: cost, snapshotId: snapshot.id, planVersionId: goVersionId },
        { providerId: "opencode-go", modelId: "m1", exactScaledUsd: cost, snapshotId: snapshot.id, planVersionId: plusVersionId },
      ],
      snapshots: [snapshot],
      tierKey: "go",
      plans,
    });
    // $1.50 at $15 denom = 10%; at $60 denom = 2.5%; total 12.5%.
    assert.equal(totalComputedShare(rows), 12_500_000n);
  });

  test("computed shares use catalog denominators per snapshot", () => {
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
        goMonthlyUsageUsdMicros: { go: 15_000_000n },
      }],
    };
    const rows = computedModelShares({
      facts: [{
        providerId: "opencode-go", modelId: "m1",
        exactScaledUsd: 1_500_000n * 10_000_000_000n, snapshotId: snapshot.id,
      }],
      snapshots: [snapshot],
      tierKey: "go",
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.computedSharePercentScaled, 10_000_000n);
  });

  test("mixed models with different denominators sum as allowance shares", () => {
    // $1.50 on a $15-limit model = 10%; $20 on a $200-limit model = 10%;
    // together 20% of the same monthly allowance (Go docs semantics).
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [
        {
          providerId: "opencode-go", modelId: "small-limit", aliases: [], rates: [], timeMultipliers: [],
          goMonthlyUsageUsdMicros: { go: 15_000_000n },
        },
        {
          providerId: "opencode-go", modelId: "large-limit", aliases: [], rates: [], timeMultipliers: [],
          goMonthlyUsageUsdMicros: { go: 200_000_000n },
        },
      ],
    };
    const rows = computedModelShares({
      facts: [
        { providerId: "opencode-go", modelId: "small-limit", exactScaledUsd: 1_500_000n * 10_000_000_000n, snapshotId: snapshot.id },
        { providerId: "opencode-go", modelId: "large-limit", exactScaledUsd: 20_000_000n * 10_000_000_000n, snapshotId: snapshot.id },
      ],
      snapshots: [snapshot],
      tierKey: "go",
    });
    assert.equal(totalComputedShare(rows), 20_000_000n);
  });
});

describe("export envelope", () => {
  const hash = (t: string) => createHash("sha256").update(t).digest("hex");

  test("build and verify, tamper detected", () => {
    const envelope = buildExportEnvelope({
      deviceId: asDeviceId("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      cursor: "42",
      exportedAtMs: 1000,
      payload: { token_count: [{ id: "a" }] },
      hash,
    });
    assert.equal(envelope.schemaVersion, 2);
    assert.equal(verifyExportEnvelope(envelope, hash), true);
    const tampered = { ...envelope, payload: { token_count: [{ id: "b" }] } };
    assert.equal(verifyExportEnvelope(tampered, hash), false);
  });

  test("dedupeById keeps first and skips existing on re-import", () => {
    const records = [{ id: "a" }, { id: "b" }, { id: "a" }];
    assert.deepEqual(dedupeById(records, new Set(["b"])), [{ id: "a" }]);
    assert.deepEqual(dedupeById(records, new Set(["a", "b"])), []);
  });
});
