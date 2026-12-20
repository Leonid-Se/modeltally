import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { FactDetailRow } from "../../src/adapters/sidecar/sidecar.js";
import type { TariffReportReadInputs } from "../../src/core/tariff-report-read.js";
import type { Plan } from "../../src/domain/plans.js";
import type { PricedFact } from "../../src/core/ports.js";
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
    };
    const env = buildQuota(NOW, inputs);
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "unknown");
    assert.equal(recon?.error?.code, "internal_error");
    assert.ok(recon?.unknown?.some((u) => u.code === "reconciliation" && u.reason === "request_failed"));
    assert.equal(env.data?.windows.completeness, "known");
    assert.equal(env.completeness, "partial");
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
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    assert.equal(list?.completeness, "known");
    const basisGroup = list?.data?.groups.find((g) => g.groupBy === "basis");
    const ids = basisGroup?.provenance.factIds ?? [];
    assert.equal(ids.length, FACT_IDS_PROVENANCE_CAP);
    assert.equal(ids[0], "fact-0000");
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, FACT_IDS_PROVENANCE_CAP);

    const few = buildSpendList(NOW, {
      facts: [syntheticFact(0), syntheticFact(1)],
      snapshots: [], plans: [], residuals: [], deviceId: undefined,
    }, { kind: "list", toMs: NOW });
    const fewList = few.data !== undefined && "list" in few.data ? few.data.list : undefined;
    const fewIds = fewList?.data?.groups
      .find((g) => g.groupBy === "basis")?.provenance.factIds ?? [];
    assert.deepEqual(fewIds, ["fact-0000", "fact-0001"]);
  });
});
