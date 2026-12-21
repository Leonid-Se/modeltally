import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { FactDetailRow } from "../../src/adapters/sidecar/sidecar.js";
import type { TariffReportReadInputs } from "../../src/core/tariff-report-read.js";
import type { Plan } from "../../src/domain/plans.js";
import type { PricedFact } from "../../src/core/ports.js";
import { windowInterval } from "../../src/domain/plans.js";
import {
  buildFactDetail, buildQuota, buildSpendList, buildTariffSection,
  FACT_IDS_PROVENANCE_CAP, unknownLineDimension,
} from "../../packages/forms/src/f1.js";
import type { ReportInputs } from "../../packages/forms/src/read-facade.js";

const NOW = Date.UTC(2026, 0, 15, 12);
const T0 = Date.UTC(2026, 0, 5, 12);

describe("unknown line dimension mapping", () => {
  test("reasons map to rate/tokens/tariff_report dimensions, never a hardcoded tokens", () => {
    assert.equal(unknownLineDimension("unknown_token_semantics"), "tokens");
    assert.equal(unknownLineDimension("before_first_snapshot"), "rate");
    assert.equal(unknownLineDimension("unknown_model"), "rate");
    assert.equal(unknownLineDimension("unknown_tariff_rule"), "tariff_report");
    assert.equal(unknownLineDimension("something_else"), "facts");
  });
});

function factRow(overrides: Partial<FactDetailRow>): FactDetailRow {
  return {
    factId: "factunit0001",
    revisionId: "rev-unit-1",
    deviceId: "device-unit-1",
    providerId: "opencode-go",
    modelId: "model-a",
    variant: undefined,
    timestampMs: T0,
    pricingBasis: "at_time",
    completeness: "partial",
    exactScaledUsd: 500n,
    lines: [{
      kind: "input", unit: "tokens", count: 10n,
      rateUsdMicrosPerMillionTokens: 100n, tierMinContextTokens: 0,
      factorScaled: 10_000, exactScaledUsd: 500n,
    }],
    unknownLines: [],
    snapshotId: undefined,
    planVersionId: undefined,
    algoVersion: "pricegen-test",
    normVersion: "normgen-test",
    recordedAtMs: T0,
    acceptedAtMs: undefined,
    ...overrides,
  };
}

describe("fact detail dimensions and provenance", () => {
  test("unknown rate lines surface the rate dimension and omit acceptedAtMs", () => {
    const tariffInputs: TariffReportReadInputs = { facts: [], boundary: [] };
    const tariff = buildTariffSection(NOW, tariffInputs, "rev-unit-1", NOW, "accepted");
    const row = factRow({
      unknownLines: [
        { kind: "output", unit: "tokens", count: 5n, reason: "unknown_model" },
        { kind: "cache_write", unit: "tokens", count: 7n, reason: "unknown_tariff_rule" },
      ],
    });
    const detail = buildFactDetail(NOW, row, tariff, [], undefined);
    assert.equal(detail.completeness, "partial");
    assert.deepEqual(detail.data?.unknownDimensions, ["rate", "tariff_report"]);
    assert.ok(detail.unknown?.some((u) => u.code === "rate"));
    assert.equal(detail.data?.knownSubtotal?.value, "500");
    assert.equal("acceptedAtMs" in detail.provenance, false);
    assert.equal(detail.provenance.recordedAtMs, T0);
  });
});

describe("reconciliation failure shape", () => {
  test("invalid window spec yields unknown section with request_failed + internal_error", () => {
    const plans: Plan[] = [{
      id: "plan-unit-1" as never,
      providerId: "opencode-go",
      tierKey: "go",
      versions: [{
        id: "pv-unit-1" as never,
        version: 1,
        monthlyPriceUsdMicros: 0n as never,
        effectiveFromMs: 0,
        windows: [{
          key: "monthly", kind: "fixed", lengthMs: 0, anchorMs: 0, capPercent: 100,
        }],
        tierKey: "go",
      }],
    }];
    const inputs: ReportInputs = {
      facts: [], snapshots: [], plans, residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    };
    const env = buildQuota(NOW, inputs);
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "unknown");
    assert.equal(recon?.error?.code, "internal_error");
    assert.ok(recon?.unknown?.some((u) => u.code === "reconciliation" && u.reason === "request_failed"));
    assert.equal(env.data?.windows.completeness, "known");
    assert.equal(env.completeness, "partial");
  });

  test("unpriced-only window without observation is partial, devices from unpriced population (Sol major 2)", () => {
    const MONTH = 30 * 24 * 3_600_000;
    const plans: Plan[] = [{
      id: "plan-unit-2" as never,
      providerId: "opencode-go",
      tierKey: "go",
      versions: [{
        id: "pv-unit-2" as never,
        version: 1,
        monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: 0,
        windows: [{ key: "monthly", kind: "fixed", lengthMs: MONTH, anchorMs: 0, capPercent: 100 }],
        tierKey: "go",
      }],
    }];
    const inputs: ReportInputs = {
      facts: [], snapshots: [], plans, residuals: [], deviceId: "device-unit-1",
      unpricedFacts: [{
        revisionId: "rev-unpriced-1", deviceId: "device-unit-2",
        providerId: "opencode-go", modelId: "model-a", timestampMs: NOW - 1000,
      }],
      unpricedTruncated: false,
    } as never;
    const env = buildQuota(NOW, inputs);
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "partial");
    assert.ok(recon?.unknown?.some((u) => u.code === "share" && u.reason === "insufficient_evidence"));
    assert.equal((recon?.data ?? []).some((r) => r.status === "computed_only"), false);
    assert.ok(recon?.coverage?.devicesIncluded.includes("device-unit-2"));
    assert.ok(recon?.provenance.devices?.some(
      (d) => d.deviceId === "device-unit-2" && d.origin === "imported"));
    // Outer Quota level: same devices set in coverage AND provenance.
    assert.ok(env.coverage?.devicesIncluded.includes("device-unit-2"));
    assert.ok(env.provenance.devices?.some(
      (d) => d.deviceId === "device-unit-2" && d.origin === "imported"));
  });
});

describe("aggregate provenance factIds cap", () => {
  function syntheticFact(index: number): PricedFact {
    return {
      revisionId: `rev-unit-${index}` as never,
      factId: `fact-${String(index).padStart(4, "0")}`,
      deviceId: "device-unit-1" as never,
      messageId: `msg-unit-${index}`,
      providerId: "opencode-go",
      modelId: "model-a",
      timestampMs: T0,
      pricingBasis: "at_time",
      completeness: "full",
      exactScaledUsd: 0n,
      unknownLines: [],
    } as PricedFact;
  }

  test("provenance factIds are capped deterministically; small sets stay whole", () => {
    const many: PricedFact[] = Array.from(
      { length: FACT_IDS_PROVENANCE_CAP + 50 },
      (_, i) => syntheticFact(i),
    );
    const env = buildSpendList(NOW, {
      facts: many, snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    // No snapshots -> no computable quota shares: partial, with the
    // factIds provenance still capped (the point of this test).
    assert.equal(list?.completeness, "partial");
    assert.ok(list?.unknown?.some((u) => u.code === "share"));
    const basisGroup = list?.data?.groups.find((g) => g.groupBy === "basis");
    const ids = basisGroup?.provenance.factIds ?? [];
    assert.equal(ids.length, FACT_IDS_PROVENANCE_CAP);
    assert.equal(ids[0], "fact-0000");
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, FACT_IDS_PROVENANCE_CAP);

    const few = buildSpendList(NOW, {
      facts: [syntheticFact(0), syntheticFact(1)],
      snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const fewList = few.data !== undefined && "list" in few.data ? few.data.list : undefined;
    const fewIds = fewList?.data?.groups
      .find((g) => g.groupBy === "basis")?.provenance.factIds ?? [];
    assert.deepEqual(fewIds, ["fact-0000", "fact-0001"]);
  });
});

describe("reconciliation window binding (Sol major)", () => {
  const goSnapshot = {
    id: "snap-go-0001", sourceKind: "go", sourceUrl: "https://example.invalid/x",
    fetchedAtMs: T0, contentHash: "h",
    models: [
      {
        providerId: "opencode-go", modelId: "model-a", aliases: [],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
        }],
        goMonthlyUsageUsdMicros: { go: 10_000_000n }, timeMultipliers: [],
      },
      {
        providerId: "opencode-go", modelId: "model-b", aliases: [],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
        }],
        goMonthlyUsageUsdMicros: {}, timeMultipliers: [],
      },
    ],
  } as never;
  const spec = { key: "monthly", kind: "calendarMonthly", anchorMs: T0, capPercent: 100 } as const;
  const plans = [{
    id: "plan-1", providerId: "opencode-go", tierKey: "go",
    versions: [{
      id: "pv-1", version: 1, monthlyPriceUsdMicros: 0n,
      effectiveFromMs: T0, tierKey: "go", windows: [spec],
    }],
  }] as never;
  const EXACT_10PCT = 1_000_000n * 1_000_000n * 10_000n; // 1_000_000 USD micros = 10% of denominator
  const qFact = (overrides: Record<string, unknown>): PricedFact => ({
    revisionId: "rev-q1", factId: "fact-q000001", deviceId: "device-unit-1",
    messageId: "msg-q1", providerId: "opencode-go", modelId: "model-a",
    timestampMs: T0 + 1000, snapshotId: "snap-go-0001",
    pricingBasis: "at_time", completeness: "full",
    exactScaledUsd: EXACT_10PCT, unknownLines: [],
    algoVersion: "pricegen-test", normVersion: "normgen-test",
    ...overrides,
  } as never);
  const residual = (overrides: Record<string, unknown> = {}): never => ({
    observationId: "obs-q-0001", accountScope: "opencode-go", kind: "observed",
    observedAtMs: T0 + 86_400_000, windowKey: "monthly",
    percentScaled: 10_000_000n,
    resetsAtMs: windowInterval(spec, T0 + 86_400_000).endMs,
    status: "ok", payloadPercent: undefined,
    ...overrides,
  } as never);
  const quotaInputs = (facts: PricedFact[], residuals: unknown[]): ReportInputs => ({
    facts, snapshots: [goSnapshot], plans, residuals: residuals as never,
    deviceId: "device-unit-1" as never,
    unpricedFacts: [], unpricedTruncated: false,
  });

  test("exact match: delta is canonical 0, no verdict anywhere", () => {
    const env = buildQuota(NOW, quotaInputs([qFact({})], [residual()]));
    const row = env.data?.reconciliation.data?.[0];
    assert.equal(row?.status, "provisional");
    assert.equal(row?.delta?.value, "0");
    assert.equal("verdict" in (row ?? {}), false);
    assert.equal(env.data?.reconciliation.completeness, "known");
  });

  test("facts after the observation are excluded from its computed side", () => {
    const env = buildQuota(NOW, quotaInputs([
      qFact({}),
      qFact({
        revisionId: "rev-q2", factId: "fact-q000002", messageId: "msg-q2",
        timestampMs: T0 + 2 * 86_400_000,
      }),
    ], [residual()]));
    const row = env.data?.reconciliation.data?.[0];
    assert.equal(row?.delta?.value, "0");
  });

  test("other account scope: no computed value or delta leaks onto its row", () => {
    const env = buildQuota(NOW, quotaInputs([qFact({})], [
      residual({ accountScope: "aaa-other" }),
    ]));
    const row = env.data?.reconciliation.data?.[0];
    assert.equal(row?.status, "incomparable");
    assert.equal("computed" in (row ?? {}), false);
    assert.equal("delta" in (row ?? {}), false);
  });

  test("missing denominator: computed omitted, section partial with share unknown", () => {
    const env = buildQuota(NOW, quotaInputs([
      qFact({ modelId: "model-b" }),
    ], [residual()]));
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "partial");
    assert.ok(recon?.unknown?.some((u) => u.code === "share" && u.reason === "insufficient_evidence"));
    const row = recon?.data?.[0];
    assert.equal("computed" in (row ?? {}), false);
  });

  test("unpriced revision inside the observed window blocks delta; after it does not; truncation is partial", () => {
    const base = quotaInputs([qFact({})], [residual()]);
    const withUnpriced = (ts: number) => ({
      ...base,
      unpricedFacts: [{ revisionId: "rev-uq", providerId: "opencode-go", modelId: "model-a", deviceId: "device-unit-1", timestampMs: ts }],
    });
    const before = buildQuota(NOW, withUnpriced(T0 + 2000));
    const beforeRow = before.data?.reconciliation.data?.[0];
    assert.equal(before.data?.reconciliation.completeness, "partial");
    assert.equal("delta" in (beforeRow ?? {}), false);
    assert.ok(before.data?.reconciliation.unknown?.some((u) => u.code === "share"));

    const after = buildQuota(NOW, withUnpriced(T0 + 2 * 86_400_000));
    assert.equal(after.data?.reconciliation.data?.[0]?.delta?.value, "0");

    const truncated = buildQuota(NOW, { ...base, unpricedTruncated: true });
    assert.equal(truncated.data?.reconciliation.completeness, "partial");
    assert.equal("delta" in (truncated.data?.reconciliation.data?.[0] ?? {}), false);
  });

  test("one non-computable fact makes the model share partial (fallback basis)", () => {
    const env = buildSpendList(NOW, {
      facts: [
        qFact({}),
        qFact({
          revisionId: "rev-fb", factId: "fact-fb000001", messageId: "msg-fb",
          pricingBasis: "fallback_assumption", timestampMs: T0 + 2000,
        }),
      ],
      snapshots: [goSnapshot], plans, residuals: [], deviceId: "device-unit-1",
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    assert.equal(list?.completeness, "partial");
    assert.ok(list?.unknown?.some((u) => u.code === "share"));
    // The computable fact's share is still shown as a subtotal share.
    assert.equal(list?.data?.models[0]?.share?.value, "10000000");
  });

  test("spend provenance.devices matches coverage population incl. unpriced device", () => {
    const env = buildSpendList(NOW, {
      facts: [qFact({})],
      snapshots: [goSnapshot], plans, residuals: [], deviceId: "device-unit-1",
      unpricedFacts: [{
        revisionId: "rev-u2", providerId: "opencode-go", modelId: "model-a",
        deviceId: "device-unit-2", timestampMs: T0 + 5000,
      }],
      unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    assert.ok(env.coverage?.devicesIncluded.includes("device-unit-2"));
    const origins = new Map((env.provenance.devices ?? []).map((d) => [d.deviceId, d.origin]));
    assert.equal(origins.get("device-unit-1"), "local");
    assert.equal(origins.get("device-unit-2"), "imported");
  });

  test("spend period with only unpriced revisions is partial, never known-empty", () => {
    const env = buildSpendList(NOW, {
      facts: [], snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [{
        revisionId: "rev-u1", providerId: "opencode-go", modelId: "model-b",
        deviceId: "device-unit-1", timestampMs: T0,
      }],
      unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    assert.equal(list?.completeness, "partial");
    assert.equal(list?.data?.knownSubtotal, undefined);
    assert.ok(list?.unknown?.some((u) => u.code === "facts"));
  });

  test("fact detail with lost snapshot: exact stays known, rate omitted and disclosed", () => {
    const tariffInputs: TariffReportReadInputs = { facts: [], boundary: [] };
    const tariff = buildTariffSection(NOW, tariffInputs, "rev-unit-1", NOW, "accepted");
    const row = factRow({ snapshotId: "snap-missing-1" as never });
    const detail = buildFactDetail(NOW, row, tariff, [], undefined);
    assert.equal(detail.completeness, "partial");
    assert.equal(detail.data?.lines[0]?.rate, undefined);
    assert.equal(detail.data?.knownSubtotal?.value, "500");
    assert.ok(detail.data?.unknownDimensions.includes("rate"));
  });
});
