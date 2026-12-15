import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asUlid } from "../../src/domain/identity.js";
import { listPriceUsdMicrosPerMillionTokens } from "../../src/domain/money.js";
import { tokenCount } from "../../src/domain/tokens.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import { parseOpenAiCatalog } from "../../src/adapters/catalog/normalize.js";
import {
  PRICE_GENERATION,
  parseCostLinesJson,
  priceMessage,
  serializeCostLines,
  summarizeUnknownLines,
  type UnknownTokenLine,
} from "../../src/core/pricing.js";
import {
  compareModelEras,
  comparePlanEras,
  computedModelShares,
  countExcludedFromQuota,
  factQuotaShareScaled,
  totalComputedShare,
  type ShareFact,
} from "../../src/core/reconcile.js";

const FETCHED_AT = Date.UTC(2026, 0, 1);
const WED_NOON = Date.UTC(2026, 0, 7, 12); // Wednesday noon UTC: no Go peak

function loadGoFixture(): CatalogSnapshot {
  const path = join(process.cwd(), "tests", "fixtures", "catalog-go-truncated.json");
  const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
  return parseOpenAiCatalog({
    payload,
    sourceKind: "go",
    providerId: "opencode-go",
    sourceUrl: "https://example.invalid/go/models",
    fetchedAtMs: FETCHED_AT,
    contentHash: "fixture-hash",
    snapshotId: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
  });
}

function syntheticSnap(overrides: {
  id?: string;
  modelId?: string;
  providerId?: string;
  sourceKind?: CatalogSnapshot["sourceKind"];
  rates: CatalogSnapshot["models"][number]["rates"];
  fetchedAtMs?: number;
  goMonthlyUsageUsdMicros?: Record<string, bigint>;
}): CatalogSnapshot {
  return {
    id: asUlid(overrides.id ?? "01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    sourceKind: overrides.sourceKind ?? "go",
    sourceUrl: "https://example.invalid/x",
    fetchedAtMs: overrides.fetchedAtMs ?? FETCHED_AT,
    contentHash: overrides.id ?? "synthetic",
    models: [
      {
        providerId: overrides.providerId ?? "opencode-go",
        modelId: overrides.modelId ?? "synthetic-model",
        aliases: [],
        rates: overrides.rates,
        timeMultipliers: [],
        ...(overrides.goMonthlyUsageUsdMicros !== undefined
          ? { goMonthlyUsageUsdMicros: overrides.goMonthlyUsageUsdMicros }
          : {}),
      },
    ],
  };
}

const rate = (kind: "input" | "output" | "reasoning" | "cache_write", micros: number, tier = 0) =>
  ({ kind, unit: "tokens" as const, usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(BigInt(micros)), tierMinContextTokens: tier });

describe("partial pricing semantics", () => {
  test("TTL/no-rate cache_write: partial with exact known sum, unknown listed (I12)", () => {
    const snap = loadGoFixture();
    const result = priceMessage({
      counts: [
        tokenCount("input", "tokens", 1_000_000),
        tokenCount("output", "tokens", 500_000),
        tokenCount("cache_write", "tokens", 12_345),
      ],
      timestampMs: WED_NOON,
      providerId: "opencode-go",
      modelId: "deepseek-v4.1-flash",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "partial");
    if (result.status !== "partial") return;
    assert.equal(result.completeness, "partial");
    // deepseek: input $0.15/M, output $0.60/M, Wednesday noon factor 1.
    const expectedKnown = (150_000n * 1_000_000n + 600_000n * 500_000n) * 10_000n;
    assert.equal(result.knownExactScaledUsd, expectedKnown);
    assert.deepEqual(result.lines.map((l) => l.kind), ["input", "output"]);
    assert.deepEqual(
      result.unknownLines.map((u) => [u.kind, u.unit, u.count, u.reason]),
      [["cache_write", "tokens", 12_345n, "unknown_token_semantics"]],
    );
    assert.equal(result.snapshotId, snap.id);
  });

  test("all kinds unknown stays whole-message unknown, never a zero partial (I8)", () => {
    const snap = loadGoFixture();
    const result = priceMessage({
      counts: [tokenCount("cache_write", "tokens", 99)],
      timestampMs: WED_NOON,
      providerId: "opencode-go",
      modelId: "deepseek-v4.1-flash",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "unknown");
    if (result.status === "unknown") assert.equal(result.reason, "unknown_token_semantics");
  });

  test("zero-rate known line + unknown kind: partial with known sum 0 (I14)", () => {
    const snap = syntheticSnap({ rates: [rate("input", 0)] });
    const result = priceMessage({
      counts: [tokenCount("input", "tokens", 100), tokenCount("output", "tokens", 10)],
      timestampMs: WED_NOON,
      providerId: "opencode-go",
      modelId: "synthetic-model",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "partial");
    if (result.status !== "partial") return;
    assert.equal(result.knownExactScaledUsd, 0n);
    assert.equal(result.lines.length, 1);
    assert.equal(result.unknownLines[0]?.kind, "output");
  });

  test("context tier uses counts of unknown kinds too (I13)", () => {
    const snap = syntheticSnap({
      rates: [rate("input", 1_000_000, 0), rate("input", 4_000_000, 200_001)],
    });
    const result = priceMessage({
      // input 150k + cache_write 100k = 250k context > 200k tier,
      // even though cache_write itself has no rate.
      counts: [tokenCount("input", "tokens", 150_000), tokenCount("cache_write", "tokens", 100_000)],
      timestampMs: WED_NOON,
      providerId: "opencode-go",
      modelId: "synthetic-model",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "partial");
    if (result.status !== "partial") return;
    assert.equal(result.lines[0]?.tierMinContextTokens, 200_001);
    assert.equal(result.lines[0]?.rateUsdMicrosPerMillionTokens, 4_000_000n);
  });

  test("reasoning provenance: explicit vs output-fallback confirmed/assumed vs unknown (I11)", () => {
    const withOutput = syntheticSnap({ rates: [rate("input", 1_000_000), rate("output", 2_000_000)] });
    const base = {
      counts: [tokenCount("input", "tokens", 100), tokenCount("reasoning", "tokens", 10)],
      timestampMs: WED_NOON,
      providerId: "opencode-go",
      modelId: "synthetic-model",
      snapshots: [withOutput],
    };
    const assumed = priceMessage({ ...base, options: { reasoningUsesOutputRate: true, reasoningStatus: "assumed" } });
    assert.equal(assumed.status, "priced");
    if (assumed.status === "priced") {
      const reasoningLine = assumed.lines.find((l) => l.kind === "reasoning");
      assert.equal(reasoningLine?.rateKind, "output");
      assert.equal(reasoningLine?.reasoningStatus, "assumed");
    }
    const withExplicit = syntheticSnap({
      rates: [rate("input", 1_000_000), rate("output", 2_000_000), rate("reasoning", 3_000_000)],
    });
    const explicit = priceMessage({
      ...base,
      snapshots: [withExplicit],
      options: { reasoningUsesOutputRate: true, reasoningStatus: "assumed" },
    });
    assert.equal(explicit.status, "priced");
    if (explicit.status === "priced") {
      const reasoningLine = explicit.lines.find((l) => l.kind === "reasoning");
      assert.equal(reasoningLine?.rateKind, "reasoning");
      assert.equal(reasoningLine?.reasoningStatus, undefined);
    }
    // No output rate either: reasoning becomes the unknown line.
    const noOutput = syntheticSnap({ rates: [rate("input", 1_000_000)] });
    const unknownReasoning = priceMessage({
      ...base,
      snapshots: [noOutput],
      options: { reasoningUsesOutputRate: true, reasoningStatus: "confirmed" },
    });
    assert.equal(unknownReasoning.status, "partial");
    if (unknownReasoning.status === "partial") {
      assert.equal(unknownReasoning.unknownLines[0]?.kind, "reasoning");
      assert.equal(unknownReasoning.unknownLines[0]?.triedRateKind, "output");
      assert.equal(unknownReasoning.unknownLines[0]?.reasoningStatus, "confirmed");
    }
  });

  test("no Franken-price: missing kind is not borrowed from another source (I7)", () => {
    const own = syntheticSnap({ rates: [rate("input", 1_000_000)] });
    const other = syntheticSnap({
      id: "01ARZ3NDEKTSV4RRFFQ69G5FBV",
      sourceKind: "modelsdev",
      fetchedAtMs: FETCHED_AT + 10_000,
      rates: [rate("input", 9_000_000), rate("output", 9_000_000)],
    });
    const result = priceMessage({
      counts: [tokenCount("input", "tokens", 100), tokenCount("output", "tokens", 10)],
      timestampMs: FETCHED_AT + 20_000,
      providerId: "opencode-go",
      modelId: "synthetic-model",
      snapshots: [own, other],
      options: { reasoningUsesOutputRate: true, snapshotMode: "latest", sourceMode: "fallback_latest" },
    });
    assert.equal(result.status, "partial");
    if (result.status !== "partial") return;
    assert.equal(result.snapshotId, own.id);
    assert.equal(result.pricingBasis, "at_time");
    assert.equal(result.unknownLines[0]?.kind, "output");
  });

  test("summarizeUnknownLines keeps units segregated (I19)", () => {
    const lines = (kind: UnknownTokenLine["kind"], unit: UnknownTokenLine["unit"], count: bigint): UnknownTokenLine =>
      ({ kind, unit, count, reason: "unknown_token_semantics" });
    const summary = summarizeUnknownLines([
      { unknownLines: [lines("audio", "seconds", 5n), lines("audio", "tokens", 7n)] },
      { unknownLines: [lines("audio", "seconds", 3n)] },
    ]);
    assert.deepEqual(
      summary.map((s) => [s.kind, s.unit, s.count, s.facts]),
      [
        ["audio", "seconds", 8n, 2],
        ["audio", "tokens", 7n, 1],
      ],
    );
  });
});

describe("partial pricing: quota and era aggregates", () => {
  test("partial never enters quota or totals (I1/I4)", () => {
    const snap = syntheticSnap({
      rates: [rate("input", 1_000_000)],
      goMonthlyUsageUsdMicros: { go: 15_000_000n },
    });
    const exact = 1_500_000n * 10_000_000_000n; // $1.50 in scaled units
    const full: ShareFact = {
      providerId: "opencode-go",
      modelId: "synthetic-model",
      exactScaledUsd: exact,
      snapshotId: snap.id,
      pricingBasis: "at_time",
    };
    const partial: ShareFact = {
      completeness: "partial",
      providerId: "opencode-go",
      modelId: "synthetic-model",
      knownExactScaledUsd: exact,
      unknownLines: [{ kind: "cache_write", unit: "tokens", count: 10n, reason: "unknown_token_semantics" }],
      snapshotId: snap.id,
      pricingBasis: "at_time",
    };
    assert.equal(factQuotaShareScaled(partial, [snap], "go"), undefined);
    const withFull = computedModelShares({ facts: [full], snapshots: [snap], tierKey: "go" });
    const withBoth = computedModelShares({ facts: [full, partial], snapshots: [snap], tierKey: "go" });
    assert.equal(totalComputedShare(withBoth), totalComputedShare(withFull));
    assert.equal(countExcludedFromQuota([full, partial], [snap], "go"), 1);

    const eras = comparePlanEras({
      facts: [
        { ...full, timestampMs: 1_000 },
        { ...(partial as ShareFact), timestampMs: 2_000 },
      ],
      snapshots: [snap],
      tierKey: "go",
    });
    assert.equal(eras.length, 1);
    // $1.50 full only in the total; partial known sum is separate.
    assert.equal(eras[0]?.listUsdMicrosRounded, 1_500_000n);
    assert.equal(eras[0]?.partialKnownListUsdMicrosRounded, 1_500_000n);
    assert.equal(eras[0]?.partialFacts, 1);
    assert.equal(eras[0]?.quotaFactsExcludedPartial, 1);
    assert.equal(eras[0]?.quotaSharePercentScaled, 10_000_000n);
    assert.equal(eras[0]?.unknownTokens?.[0]?.kind, "cache_write");

    const modelEras = compareModelEras({
      facts: [
        {
          ...full,
          timestampMs: 1_000,
          tokens: [{ kind: "input", unit: "tokens", count: 100n }],
        },
        {
          ...(partial as ShareFact),
          timestampMs: 2_000,
          tokens: [
            { kind: "input", unit: "tokens", count: 100n },
            { kind: "cache_write", unit: "tokens", count: 10n },
          ],
        },
      ],
      snapshots: [snap],
    });
    const paid = modelEras.find((r) => r.era === "paid");
    assert.ok(paid);
    assert.equal(paid?.actualListUsdMicrosRounded, 1_500_000n);
    assert.equal(paid?.partialActualListUsdMicrosRounded, 1_500_000n);
    assert.equal(paid?.partialFacts, 1);
    // Token totals still include the partial fact's real tokens.
    assert.deepEqual(
      paid?.tokens.map((t) => [t.kind, t.count]),
      [
        ["cache_write", 10n],
        ["input", 200n],
      ],
    );
  });
});

describe("lines_json parser", () => {
  const line = {
    kind: "input" as const,
    unit: "tokens" as const,
    count: 100n,
    rateUsdMicrosPerMillionTokens: 1_000_000n,
    tierMinContextTokens: 0,
    factorScaled: 10_000,
    exactScaledUsd: 1_000_000n * 100n * 10_000n,
    rateKind: "input" as const,
  };
  const unknown: UnknownTokenLine = {
    kind: "cache_write",
    unit: "tokens",
    count: 5n,
    reason: "unknown_token_semantics",
  };

  test("serialize -> parse round-trip, strict validation (I3)", () => {
    const text = serializeCostLines({ completeness: "partial", lines: [line], unknownLines: [unknown] });
    const parsed = parseCostLinesJson(text, {
      algoVersion: PRICE_GENERATION,
      expectedExactScaledUsd: line.exactScaledUsd,
    });
    assert.equal(parsed.completeness, "partial");
    assert.equal(parsed.lines[0]?.count, 100n);
    assert.equal(parsed.unknownLines[0]?.count, 5n);

    const badSum = text.replace(line.exactScaledUsd.toString(), "123");
    assert.throws(
      () => parseCostLinesJson(badSum, { algoVersion: PRICE_GENERATION }),
      /lines_json/,
    );
    const overlap = serializeCostLines({
      completeness: "partial",
      lines: [line],
      unknownLines: [{ ...unknown, kind: "input" }],
    });
    assert.throws(() => parseCostLinesJson(overlap, { algoVersion: PRICE_GENERATION }), /known and unknown/);
    const fullWithUnknown = serializeCostLines({
      completeness: "full",
      lines: [line],
      unknownLines: [unknown],
    });
    assert.throws(() => parseCostLinesJson(fullWithUnknown, { algoVersion: PRICE_GENERATION }), /full.*unknown/);
  });

  test("legacy rows are opaque; current generation is strict (I3)", () => {
    assert.equal(parseCostLinesJson("{garbage", { algoVersion: "pricing-v1" }).completeness, "full");
    assert.equal(parseCostLinesJson(null, { algoVersion: "pricing-v1" }).completeness, "full");
    // Luna/Savant HIGH: NULL/empty lines_json under the partial-capable
    // generation must never read as a full fact.
    assert.throws(
      () => parseCostLinesJson(null, { algoVersion: PRICE_GENERATION, expectedExactScaledUsd: 123n }),
      /missing lines_json/,
    );
    assert.throws(
      () => parseCostLinesJson("", { algoVersion: PRICE_GENERATION }),
      /missing lines_json/,
    );
    assert.throws(
      () => parseCostLinesJson(JSON.stringify({ lines: [] }), { algoVersion: PRICE_GENERATION }),
      /completeness/,
    );
    assert.throws(
      () => parseCostLinesJson("{garbage", { algoVersion: PRICE_GENERATION }),
      /malformed/,
    );
  });

  test("unsafe integers and contradictory provenance are rejected (Luna 2/3, Savant 3)", () => {
    const unsafeFactor =
      '{"completeness":"full","lines":[{"kind":"input","unit":"tokens","count":"1","rateUsdMicrosPerMillionTokens":"1","tierMinContextTokens":0,"factorScaled":9007199254740993,"exactScaledUsd":"9007199254740992"}],"unknownLines":[]}';
    assert.throws(
      () => parseCostLinesJson(unsafeFactor, { algoVersion: PRICE_GENERATION }),
      /safe integer/,
    );
    const contradict = (lines: unknown[], unknownLines: unknown[] = []) =>
      JSON.stringify(
        { completeness: unknownLines.length > 0 ? "partial" : "full", lines, unknownLines },
        (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
      );
    // rateKind output on a non-reasoning kind.
    assert.throws(
      () => parseCostLinesJson(contradict([{ ...line, rateKind: "output" }]), { algoVersion: PRICE_GENERATION }),
      /contradicts/,
    );
    // reasoningStatus on an explicit reasoning rate.
    assert.throws(
      () =>
        parseCostLinesJson(
          contradict([{ ...line, kind: "reasoning", rateKind: "reasoning", reasoningStatus: "assumed" }]),
          { algoVersion: PRICE_GENERATION },
        ),
      /reasoningStatus/,
    );
    // triedRateKind on a non-reasoning unknown line.
    assert.throws(
      () =>
        parseCostLinesJson(
          contradict([line], [{ ...unknown, kind: "input", triedRateKind: "output" }]),
          { algoVersion: PRICE_GENERATION },
        ),
      /non-reasoning/,
    );
    // reasoning unknown that tried input instead of output.
    assert.throws(
      () =>
        parseCostLinesJson(
          contradict([line], [{ ...unknown, kind: "reasoning", triedRateKind: "input" }]),
          { algoVersion: PRICE_GENERATION },
        ),
      /triedRateKind/,
    );
  });
});
