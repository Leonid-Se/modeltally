import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asUlid } from "../../src/domain/identity.js";
import { tokenCount, type TokenCount } from "../../src/domain/tokens.js";
import { resolveCatalogModel, type CatalogSnapshot } from "../../src/core/catalog.js";
import { parseModelsDevCatalog, parseOpenAiCatalog } from "../../src/adapters/catalog/normalize.js";
import { priceMessage } from "../../src/core/pricing.js";
import { policyForProvider } from "../../src/core/policy.js";
import { factQuotaShareScaled } from "../../src/core/reconcile.js";

const FETCHED_AT = Date.UTC(2026, 0, 1);
const ID = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV");

function loadJson(name: string): unknown {
  return JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", name), "utf8"));
}

function loadZen(): CatalogSnapshot {
  return parseOpenAiCatalog({
    payload: loadJson("catalog-zen-truncated.json"),
    sourceKind: "zen",
    providerId: "opencode",
    sourceUrl: "https://example.invalid/zen/models",
    fetchedAtMs: FETCHED_AT,
    contentHash: "zen-fixture",
    snapshotId: ID,
  });
}

function loadModelsDev(): CatalogSnapshot {
  return parseModelsDevCatalog({
    payload: loadJson("catalog-modelsdev-truncated.json"),
    sourceUrl: "https://example.invalid/api.json",
    fetchedAtMs: FETCHED_AT,
    contentHash: "md-fixture",
    snapshotId: ID,
  });
}

function counts(spec: {
  input?: number; output?: number; reasoning?: number; cacheRead?: number; cacheWrite?: number;
}): TokenCount[] {
  const out: TokenCount[] = [];
  const mapping = [
    ["input", spec.input], ["output", spec.output], ["reasoning", spec.reasoning],
    ["cache_read", spec.cacheRead], ["cache_write", spec.cacheWrite],
  ] as const;
  for (const [kind, v] of mapping) {
    if (v !== undefined && v > 0) out.push(tokenCount(kind, "tokens", v));
  }
  return out;
}

describe("Zen golden provider", () => {
  test("normalizes balance-USD rates; batch multiplier is not a time rule", () => {
    const snap = loadZen();
    const model = resolveCatalogModel(snap, "opencode", "zen-test-sonnet");
    assert.ok(model);
    assert.equal(model.timeMultipliers.length, 0);
    assert.equal(model.goMonthlyUsageUsdMicros, undefined);
    assert.equal(
      model.rates.find((r) => r.kind === "cache_write")?.usdMicrosPerMillionTokens,
      3_750_000n,
    );
  });

  test("prices in balance USD with reasoning at output rate, no quota share", () => {
    const snap = loadZen();
    const policy = policyForProvider("opencode");
    const result = priceMessage({
      counts: counts({ input: 1_000_000, output: 500_000, reasoning: 100_000, cacheRead: 200_000, cacheWrite: 50_000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "opencode",
      modelId: "zen-test-sonnet",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: policy.reasoningUsesOutputRate },
    });
    assert.equal(result.status, "priced");
    if (result.status !== "priced") return;
    const expected =
      (3_000_000n * 1_000_000n + 15_000_000n * 500_000n + 15_000_000n * 100_000n +
        300_000n * 200_000n + 3_750_000n * 50_000n) * 10_000n;
    assert.equal(result.exactScaledUsd, expected);
    assert.equal(result.pricingBasis, "at_time");
    // Zen facts never contribute to Go quota share.
    assert.equal(
      factQuotaShareScaled(
        { providerId: "opencode", modelId: "zen-test-sonnet", exactScaledUsd: result.exactScaledUsd, snapshotId: snap.id },
        [snap],
        "go",
      ),
      undefined,
    );
  });

  test("Zen context-tier overrides and audio rates normalize and price", () => {
    const snap = loadZen();
    const viaAlias = resolveCatalogModel(snap, "opencode", "zen-test-tier-canonical");
    assert.ok(viaAlias);
    assert.equal(viaAlias.modelId, "zen-test-tier");
    const large = priceMessage({
      counts: counts({ input: 300_000, output: 1000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "opencode",
      modelId: "zen-test-tier",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(large.status, "priced");
    if (large.status === "priced") {
      assert.equal(large.lines.find((l) => l.kind === "input")?.rateUsdMicrosPerMillionTokens, 4_000_000n);
      assert.equal(large.lines.find((l) => l.kind === "output")?.rateUsdMicrosPerMillionTokens, 12_000_000n);
    }
    const audio = priceMessage({
      counts: [...counts({ input: 1000 }), tokenCount("audio", "tokens", 2000)],
      timestampMs: FETCHED_AT + 60_000,
      providerId: "opencode",
      modelId: "zen-test-tier",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(audio.status, "priced");
    if (audio.status === "priced") {
      assert.equal(
        audio.lines.find((l) => l.kind === "audio")?.rateUsdMicrosPerMillionTokens,
        4_000_000n,
      );
    }
  });

  test("Zen date multiplier applies only on/after its date (UTC)", () => {
    const snap = loadZen();
    const model = resolveCatalogModel(snap, "opencode", "zen-test-tier");
    assert.equal(model?.dateMultipliers?.length, 1);
    const at = (ms: number) =>
      priceMessage({
        counts: counts({ input: 100_000 }),
        timestampMs: ms,
        providerId: "opencode",
        modelId: "zen-test-tier",
        snapshots: [snap],
        options: { reasoningUsesOutputRate: true },
      });
    const before = at(Date.UTC(2026, 11, 31, 23, 59));
    const after = at(Date.UTC(2027, 0, 1, 0, 0));
    assert.equal(before.status, "priced");
    assert.equal(after.status, "priced");
    if (before.status === "priced" && after.status === "priced") {
      assert.equal(before.lines[0]?.factorScaled, 10_000);
      assert.equal(after.lines[0]?.factorScaled, 20_000);
      assert.equal(after.exactScaledUsd, before.exactScaledUsd * 2n);
    }
  });

  test("zero-usage pricing respects source pinning (no cross-source snapshot)", () => {
    const zen = loadZen();
    // Zen snapshot contains no opencode-go model; a zero-usage Go
    // message must not borrow the zen snapshot as provenance.
    const result = priceMessage({
      counts: [],
      timestampMs: FETCHED_AT + 60_000,
      providerId: "opencode-go",
      modelId: "anything",
      snapshots: [zen],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "priced");
    if (result.status === "priced") assert.equal(result.snapshotId, undefined);
  });

  test("free Zen model prices to exact zero", () => {
    const snap = loadZen();
    const result = priceMessage({
      counts: counts({ input: 1000, output: 500 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "opencode",
      modelId: "zen-test-free",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "priced");
    if (result.status === "priced") assert.equal(result.exactScaledUsd, 0n);
  });
});

describe("BYOK golden providers (models.dev)", () => {
  test("anthropic/openai/google models normalize with provider ids", () => {
    const snap = loadModelsDev();
    assert.ok(resolveCatalogModel(snap, "anthropic", "claude-test"));
    assert.ok(resolveCatalogModel(snap, "openai", "gpt-test"));
    assert.ok(resolveCatalogModel(snap, "google", "gemini-test"));
  });

  test("policy: BYOK reasoning at output rate, confirmed by provider docs", () => {
    for (const providerId of ["anthropic", "openai", "google"]) {
      const policy = policyForProvider(providerId);
      assert.equal(policy.sourceKind, "modelsdev");
      assert.equal(policy.reasoningUsesOutputRate, true);
      assert.equal(policy.reasoningStatus, "confirmed");
    }
    // Unlisted BYOK providers remain an explicitly labelled assumption.
    assert.equal(policyForProvider("some-other-provider").reasoningStatus, "assumed");
    assert.equal(policyForProvider("opencode").reasoningStatus, "assumed");
  });

  test("anthropic BYOK pricing incl. reasoning and cache kinds", () => {
    const snap = loadModelsDev();
    const policy = policyForProvider("anthropic");
    const result = priceMessage({
      counts: counts({ input: 500_000, output: 100_000, reasoning: 50_000, cacheRead: 100_000, cacheWrite: 10_000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "anthropic",
      modelId: "claude-test",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: policy.reasoningUsesOutputRate },
    });
    assert.equal(result.status, "priced");
    if (result.status !== "priced") return;
    const expected =
      (3_000_000n * 500_000n + 15_000_000n * 100_000n + 15_000_000n * 50_000n +
        300_000n * 100_000n + 3_750_000n * 10_000n) * 10_000n;
    assert.equal(result.exactScaledUsd, expected);
  });

  test("google model without cache-write rate: cache-write usage is a partial unknown", () => {
    const snap = loadModelsDev();
    const withWrite = priceMessage({
      counts: counts({ input: 1000, cacheWrite: 10 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "google",
      modelId: "gemini-test",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(withWrite.status, "partial");
    if (withWrite.status === "partial") {
      assert.deepEqual(
        withWrite.unknownLines.map((u) => [u.kind, u.unit, u.count]),
        [["cache_write", "tokens", 10n]],
      );
      assert.deepEqual(withWrite.lines.map((l) => l.kind), ["input"]);
    }
    const without = priceMessage({
      counts: counts({ input: 1000, output: 100 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "google",
      modelId: "gemini-test",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(without.status, "priced");
  });

  test("providerID mismatch vs models.dev key surfaces as unknown_model", () => {
    // OpenCode-side provider ids that differ from models.dev keys
    // (e.g. a custom endpoint id) must not silently price: the miss
    // is visible as unknown and counted in unpricedByProvider.
    const snap = loadModelsDev();
    const result = priceMessage({
      counts: counts({ input: 1000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "google-vertex",
      modelId: "gemini-test",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "unknown");
    if (result.status === "unknown") assert.equal(result.reason, "unknown_model");
  });

  test("models.dev tiers, legacy context_over_200k, explicit reasoning and audio rates", () => {
    const snap = loadModelsDev();
    const policy = policyForProvider("tiertest");
    const opts = { reasoningUsesOutputRate: policy.reasoningUsesOutputRate };
    // Below tier threshold: base rates; explicit reasoning rate (6) wins over output (10).
    const small = priceMessage({
      counts: counts({ input: 100_000, reasoning: 10_000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "tiertest",
      modelId: "tiered-model",
      snapshots: [snap],
      options: opts,
    });
    assert.equal(small.status, "priced");
    if (small.status === "priced") {
      assert.equal(
        small.lines.find((l) => l.kind === "reasoning")?.rateUsdMicrosPerMillionTokens,
        6_000_000n,
      );
    }
    // Above 200k context: tier rates apply (input 5, reasoning 12).
    const large = priceMessage({
      counts: counts({ input: 300_000, reasoning: 10_000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "tiertest",
      modelId: "tiered-model",
      snapshots: [snap],
      options: opts,
    });
    assert.equal(large.status, "priced");
    if (large.status === "priced") {
      assert.equal(large.lines.find((l) => l.kind === "input")?.rateUsdMicrosPerMillionTokens, 5_000_000n);
      assert.equal(large.lines.find((l) => l.kind === "reasoning")?.rateUsdMicrosPerMillionTokens, 12_000_000n);
    }
    // Audio input rate from input_audio.
    const audio = priceMessage({
      counts: [...counts({ input: 1000 }), tokenCount("audio", "tokens", 5000)],
      timestampMs: FETCHED_AT + 60_000,
      providerId: "tiertest",
      modelId: "tiered-model",
      snapshots: [snap],
      options: opts,
    });
    assert.equal(audio.status, "priced");
    if (audio.status === "priced") {
      assert.equal(audio.lines.find((l) => l.kind === "audio")?.rateUsdMicrosPerMillionTokens, 3_000_000n);
    }
    // Boundary is inclusive: exactly 200_000 context tokens already
    // price at the tier rate.
    const boundary = priceMessage({
      counts: counts({ input: 200_000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "tiertest",
      modelId: "tiered-model",
      snapshots: [snap],
      options: opts,
    });
    assert.equal(boundary.status, "priced");
    if (boundary.status === "priced") {
      assert.equal(boundary.lines[0]?.rateUsdMicrosPerMillionTokens, 5_000_000n);
    }
    // Legacy context_over_200k applies when no tiers array exists.
    const legacy = priceMessage({
      counts: counts({ input: 250_000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "tiertest",
      modelId: "legacy-model",
      snapshots: [snap],
      options: opts,
    });
    assert.equal(legacy.status, "priced");
    if (legacy.status === "priced") {
      assert.equal(legacy.lines[0]?.rateUsdMicrosPerMillionTokens, 2_500_000n);
    }
  });

  test("unknown tier bound type drops model pricing instead of guessing", () => {
    const snap = parseModelsDevCatalog({
      payload: {
        weird: {
          models: {
            "weird-model": {
              cost: {
                input: 1,
                output: 2,
                tiers: [{ input: 5, output: 9, tier: { type: "requests", size: 1000 } }],
              },
            },
          },
        },
      },
      sourceUrl: "https://example.invalid/api.json",
      fetchedAtMs: FETCHED_AT,
      contentHash: "weird",
      snapshotId: ID,
    });
    const model = resolveCatalogModel(snap, "weird", "weird-model");
    assert.equal(model?.rates.length, 0);
  });

  test("date multipliers use latest applicable rule; peak windows wrap midnight", () => {
    const snap: CatalogSnapshot = {
      id: ID,
      sourceKind: "zen",
      sourceUrl: "x",
      fetchedAtMs: FETCHED_AT - 1000,
      contentHash: "h",
      models: [{
        providerId: "opencode",
        modelId: "wrap-model",
        aliases: [],
        rates: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: 1_000_000n as never, tierMinContextTokens: 0 }],
        timeMultipliers: [{
          factorScaled: 20_000,
          utcDays: [0, 1, 2, 3, 4, 5, 6],
          utcWindows: [{ start: "23:00", end: "01:00" }],
        }],
        dateMultipliers: [
          { factorScaled: 30_000, fromMs: Date.UTC(2026, 0, 1) },
          { factorScaled: 50_000, fromMs: Date.UTC(2026, 5, 1) },
        ],
      }],
    };
    const opts = { reasoningUsesOutputRate: true };
    const infos = (ms: number) => {
      const r = priceMessage({
        counts: counts({ input: 1000 }),
        timestampMs: ms,
        providerId: "opencode",
        modelId: "wrap-model",
        snapshots: [snap],
        options: opts,
      });
      assert.equal(r.status, "priced");
      return r.status === "priced" ? r.lines[0]?.factorScaled : undefined;
    };
    // 2026-07-01 00:30 UTC: inside wrapped peak window, latest date rule = 5x, peak 2x -> 10x
    assert.equal(infos(Date.UTC(2026, 6, 1, 0, 30)), 100_000);
    // 2026-02-01 noon: no peak, latest date rule = 3x
    assert.equal(infos(Date.UTC(2026, 1, 1, 12, 0)), 30_000);
  });

  test("alias-aware policy inherits pinned source of the canonical provider", async () => {
    const { setCatalogProviderAliases, catalogProviderIdFor } =
      await import("../../src/core/policy.js");
    setCatalogProviderAliases({ "my-go-endpoint": "opencode-go" });
    try {
      const policy = policyForProvider("my-go-endpoint");
      assert.equal(policy.sourceKind, "go");
      assert.equal(policy.catalogProviderId, "opencode-go");
      assert.equal(policy.peakAppliesToListUsd, true);
    } finally {
      setCatalogProviderAliases({});
    }
    // Inherited Object properties are not provider IDs.
    for (const name of ["toString", "constructor", "__proto__"]) {
      assert.equal(catalogProviderIdFor(name), name);
      assert.equal(policyForProvider(name).providerId, name);
    }
  });

  test("pinned: anthropic message is not priced by a Zen-only snapshot set", () => {
    const zen = loadZen();
    const result = priceMessage({
      counts: counts({ input: 1000 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "anthropic",
      modelId: "claude-test",
      snapshots: [zen],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "unknown");
  });
});
