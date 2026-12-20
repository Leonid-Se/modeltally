import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asUlid } from "../../src/domain/identity.js";
import { listPriceUsdMicrosPerMillionTokens } from "../../src/domain/money.js";
import { tokenCount, type TokenCount } from "../../src/domain/tokens.js";
import {
  assessCatalogCompleteness,
  diffSnapshots,
  isSnapshotStale,
  resolveCatalogModel,
  snapshotInEffectAt,
  type CatalogSnapshot,
} from "../../src/core/catalog.js";
import {
  DEFAULT_CATALOG_URLS,
  fetchCatalogSnapshot,
  parseCatalogJson,
} from "../../src/adapters/catalog/fetch.js";
import { parseOpenAiCatalog, parseModelsDevCatalog } from "../../src/adapters/catalog/normalize.js";
import {
  exactScaledToUsdMicrosRounded,
  hasExplicitZeroFactorAt,
  priceMessage,
  quotaSharePercentScaled,
  timeFactorScaledAt,
} from "../../src/core/pricing.js";
import { compareModelEras } from "../../src/core/reconcile.js";

const SNAPSHOT_ID = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV");
const FETCHED_AT = Date.UTC(2026, 0, 1); // 2026-01-01T00:00:00Z (Thursday)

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
    snapshotId: SNAPSHOT_ID,
  });
}

describe("Go catalog normalization (golden fixture)", () => {
  test("preserves explicit dimensions; unknown units never become token prices", () => {
    const path = join(process.cwd(), "tests", "fixtures", "catalog-unsupported-units.json");
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    const snapshot = parseOpenAiCatalog({
      payload, sourceKind: "zen", providerId: "opencode",
      sourceUrl: "https://example.invalid/models", fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash", snapshotId: SNAPSHOT_ID,
    });
    // Dimension-safe: character/minute/image units are preserved with
    // their rates; cache stays token-denominated; the future-unit
    // output of models[1] is dropped (no relabelled token rate).
    assert.deepEqual(
      snapshot.models[0]?.rates.map((rate) => [rate.kind, rate.unit]),
      [
        ["input", "character"],
        ["cache_read", "tokens"],
        ["input", "character"],
        ["output", "tokens"],
        ["audio", "minute"],
        ["image", "image"],
      ],
    );
    assert.deepEqual(snapshot.models[1]?.rates.map((rate) => rate.kind), ["input"]);
    // Token counts cannot consume a character rate: unknown, not zero.
    const result = priceMessage({
      counts: [tokenCount("input", "tokens", 10)],
      timestampMs: FETCHED_AT, providerId: "opencode",
      modelId: "character-audio-image", snapshots: [snapshot],
      options: { reasoningUsesOutputRate: false },
    });
    assert.equal(result.status, "unknown");
    // Non-token denominators are not established by the payload
    // alone: character counts stay unknown (partial via output),
    // never priced with an assumed per-million formula.
    const dimensioned = priceMessage({
      counts: [tokenCount("input", "character", 10), tokenCount("output", "tokens", 10)],
      timestampMs: FETCHED_AT, providerId: "opencode",
      modelId: "character-audio-image", snapshots: [snapshot],
      options: { reasoningUsesOutputRate: false },
    });
    assert.equal(dimensioned.status, "partial");
    if (dimensioned.status === "partial") {
      assert.deepEqual(dimensioned.unknownLines.map((u) => [u.kind, u.unit]), [["input", "character"]]);
    }
  });

  test("a retained zero output rate does not prove a model is free", () => {
    const path = join(process.cwd(), "tests", "fixtures", "catalog-unsupported-units.json");
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    const snapshot = parseOpenAiCatalog({
      payload, sourceKind: "zen", providerId: "opencode",
      sourceUrl: "https://example.invalid/models", fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash", snapshotId: SNAPSHOT_ID,
    });
    const result = priceMessage({
      counts: [tokenCount("output", "tokens", 10)], timestampMs: FETCHED_AT,
      providerId: "opencode", modelId: "paid-character-zero-output", snapshots: [snapshot],
      options: { reasoningUsesOutputRate: false },
    });
    assert.equal(result.status, "priced");
    const eras = compareModelEras({
      snapshots: [snapshot],
      facts: [{
        providerId: "opencode", modelId: "paid-character-zero-output",
        timestampMs: FETCHED_AT, exactScaledUsd: 0n, snapshotId: snapshot.id,
        pricingBasis: "at_time", tokens: [{ kind: "output", unit: "tokens", count: 10n }],
      }],
    });
    // The preserved positive character rate proves a paid era; the
    // zero token output alone must not manufacture a free era.
    assert.equal(eras[0]?.era, "paid");
  });

  test("an unsupported tier unit cannot fall back to a lower token rate", () => {
    const path = join(process.cwd(), "tests", "fixtures", "catalog-unsupported-units.json");
    const payload: unknown = JSON.parse(readFileSync(path, "utf8"));
    const snapshot = parseOpenAiCatalog({
      payload, sourceKind: "zen", providerId: "opencode",
      sourceUrl: "https://example.invalid/models", fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash", snapshotId: SNAPSHOT_ID,
    });
    const model = snapshot.models.find((m) => m.modelId === "unsupported-tier-unit");
    assert.deepEqual(model?.rates.map((rate) => rate.kind), ["output"]);
    for (const count of [2, 10]) {
      const result = priceMessage({
        counts: [tokenCount("input", "tokens", count)], timestampMs: FETCHED_AT,
        providerId: "opencode", modelId: "unsupported-tier-unit", snapshots: [snapshot],
        options: { reasoningUsesOutputRate: false },
      });
      assert.equal(result.status, "unknown");
    }
  });

  test("string decimal prices parse exactly; inexact or negative strings yield no rate", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [
          {
            id: "string-priced",
            cost: { text: { input: { price: "1.25" }, output: { price: "0.000001" } } },
          },
          {
            id: "string-too-precise",
            cost: { text: { input: { price: "0.0000001" }, output: { price: 2 } } },
          },
          {
            id: "string-negative",
            cost: { text: { input: { price: "-1" }, output: { price: 2 } } },
          },
        ],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash",
      snapshotId: SNAPSHOT_ID,
    });
    const priced = resolveCatalogModel(snap, "opencode", "string-priced");
    assert.equal(
      priced?.rates.find((r) => r.kind === "input")?.usdMicrosPerMillionTokens,
      1_250_000n,
    );
    assert.equal(
      priced?.rates.find((r) => r.kind === "output")?.usdMicrosPerMillionTokens,
      1n,
    );
    // Sub-micro precision must never round to a known zero rate.
    const tooPrecise = resolveCatalogModel(snap, "opencode", "string-too-precise");
    assert.equal(tooPrecise?.rates.some((r) => r.kind === "input"), false);
    const result = priceMessage({
      counts: [tokenCount("input", "tokens", 1000)],
      timestampMs: FETCHED_AT,
      providerId: "opencode",
      modelId: "string-too-precise",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: false },
    });
    assert.equal(result.status, "unknown");
    const negative = resolveCatalogModel(snap, "opencode", "string-negative");
    assert.equal(negative?.rates.some((r) => r.kind === "input"), false);
  });

  test("an explicit zero time factor still establishes a free era", () => {
    const snapshot: CatalogSnapshot = {
      id: SNAPSHOT_ID,
      sourceKind: "zen",
      sourceUrl: "x",
      fetchedAtMs: FETCHED_AT,
      contentHash: "h",
      models: [{
        providerId: "opencode",
        modelId: "zero-factor-model",
        aliases: [],
        rates: [{
          kind: "input",
          unit: "tokens",
          usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(0),
          tierMinContextTokens: 0,
        }],
        timeMultipliers: [],
        dateMultipliers: [{ factorScaled: 0, fromMs: FETCHED_AT }],
      }],
    };
    const eras = compareModelEras({
      snapshots: [snapshot],
      facts: [{
        providerId: "opencode", modelId: "zero-factor-model",
        timestampMs: FETCHED_AT, exactScaledUsd: 0n, snapshotId: snapshot.id,
        pricingBasis: "at_time", tokens: [{ kind: "input", unit: "tokens", count: 10n }],
      }],
    });
    assert.equal(eras[0]?.era, "free");
  });

  test("modality overrides never leave a base rate to fall back to", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [
          {
            id: "audio-minute-override",
            cost: {
              text: { output: { price: 3 } },
              audio: {
                input: {
                  unit: "tokens", price: 4,
                  overrides: [{ when: { context: { gt: 5 } }, unit: "minute", price: 9 }],
                },
              },
            },
          },
          {
            id: "audio-token-override",
            cost: {
              text: { output: { price: 3 } },
              audio: {
                input: {
                  unit: "tokens", price: 4,
                  overrides: [{ when: { context: { gt: 5 } }, unit: "tokens", price: 9 }],
                },
              },
            },
          },
        ],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash",
      snapshotId: SNAPSHOT_ID,
    });
    for (const modelId of ["audio-minute-override", "audio-token-override"]) {
      const model = resolveCatalogModel(snap, "opencode", modelId);
      assert.equal(model?.rates.some((r) => r.kind === "audio"), false, modelId);
      assert.equal(model?.rates.some((r) => r.kind === "output"), true, modelId);
    }
  });

  test("non-scalar explicit tier prices cannot fall back to base rates", () => {
    for (const price of [true, null, { usd: 2 }]) {
      const snap = parseOpenAiCatalog({
        payload: { data: [{ id: "invalid", cost: { text: {
          input: { price: 1, overrides: [{ when: { context: { gt: 5 } }, price }] },
          output: { price: 2 },
        } } }] },
        sourceKind: "zen", providerId: "opencode",
        sourceUrl: "https://example.invalid", fetchedAtMs: FETCHED_AT,
        contentHash: "h", snapshotId: SNAPSHOT_ID,
      });
      assert.equal(snap.models[0]?.rates.some((rate) => rate.kind === "input"), false);
      assert.equal(snap.models[0]?.rates.some((rate) => rate.kind === "output"), true);
    }
  });

  test("unrepresentable multiplier conditions fail closed instead of applying partially", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [
          {
            id: "negated-window",
            cost: {
              text: { input: { price: 1 } },
              multipliers: [{
                when: { utc_days: { in: ["mon"] }, not: { utc_hours: { gte: "09:00", lt: "17:00" } } },
                factor: 2,
              }],
            },
          },
          {
            id: "mixed-all",
            cost: {
              text: { input: { price: 1 } },
              multipliers: [{
                when: { all: [{ utc_days: { in: ["mon"] }, utc_hours: { gte: "09:00", lt: "17:00" } }, { batch: true }] },
                factor: 0.5,
              }],
            },
          },
          {
            id: "date-only",
            cost: {
              text: { input: { price: 1 } },
              multipliers: [{ when: { date: { gte: "2026-01-01" } }, factor: 2 }],
            },
          },
          {
            id: "valid-window",
            cost: {
              text: { input: { price: 1 } },
              multipliers: [{
                when: { utc_days: { in: ["mon"] }, utc_hours: { gte: "09:00", lt: "17:00" } },
                factor: 2,
              }],
            },
          },
        ],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "multiplier-conditions",
      snapshotId: SNAPSHOT_ID,
    });
    for (const modelId of ["negated-window", "mixed-all"]) {
      const model = resolveCatalogModel(snap, "opencode", modelId);
      // Unknown condition: no price at all, never a partially applied one.
      assert.equal(model?.rates.length, 0, modelId);
    }
    // A date-only multiplier is a list-price adjustment (midnight), not a
    // tariff boundary, and is still represented.
    const dateOnly = resolveCatalogModel(snap, "opencode", "date-only");
    assert.equal(dateOnly?.rates.length, 1);
    assert.equal(dateOnly?.dateMultipliers?.length, 1);
    const valid = resolveCatalogModel(snap, "opencode", "valid-window");
    assert.equal(valid?.rates.length, 1);
    assert.equal(valid?.timeMultipliers.length, 1);
  });

  test("unsupported inclusive context override never falls back to the base rate", () => {
    const snapshot = parseOpenAiCatalog({
      payload: { data: [{ id: "inclusive", cost: { text: {
        input: { price: 1, overrides: [{ when: { context: { gte: 5 } }, price: 2 }] },
        output: { price: 2 },
      } } }] },
      sourceKind: "zen", providerId: "opencode",
      sourceUrl: "https://example.invalid", fetchedAtMs: FETCHED_AT,
      contentHash: "inclusive", snapshotId: SNAPSHOT_ID,
    });
    assert.equal(snapshot.models[0]?.rates.some((rate) => rate.kind === "input"), false);
    assert.equal(snapshot.models[0]?.rates.some((rate) => rate.kind === "output"), true);
  });

  test("scalar-invalid tier prices drop their direction/kind, never fall back", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [
          {
            id: "bad-tier-price",
            cost: {
              text: {
                input: {
                  price: 1,
                  overrides: [{ when: { context: { gt: 5 } }, price: "0.0000001" }],
                },
                output: { price: 2 },
              },
            },
          },
          {
            id: "bad-tier-cache",
            cost: {
              text: {
                input: {
                  price: 1,
                  cache: { read: 0.1 },
                  overrides: [{ when: { context: { gt: 5 } }, price: 2, cache: { read: "-1" } }],
                },
                output: { price: 2 },
              },
            },
          },
        ],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash",
      snapshotId: SNAPSHOT_ID,
    });
    const badTier = resolveCatalogModel(snap, "opencode", "bad-tier-price");
    assert.equal(badTier?.rates.some((r) => r.kind === "input"), false);
    assert.equal(badTier?.rates.some((r) => r.kind === "output"), true);
    const badCache = resolveCatalogModel(snap, "opencode", "bad-tier-cache");
    assert.equal(badCache?.rates.some((r) => r.kind === "cache_read"), false);
    assert.equal(badCache?.rates.filter((r) => r.kind === "input").length, 2);

    const mdSnap = parseModelsDevCatalog({
      payload: {
        anthropic: {
          models: {
            "md-bad-tier": {
              cost: {
                input: 1,
                output: 2,
                tiers: [{ input: "0.0000001", output: 3, tier: { type: "context", size: 200_000 } }],
              },
            },
          },
        },
      },
      sourceUrl: "https://example.invalid/api.json",
      fetchedAtMs: FETCHED_AT,
      contentHash: "h3",
      snapshotId: SNAPSHOT_ID,
    });
    const mdModel = resolveCatalogModel(mdSnap, "anthropic", "md-bad-tier");
    assert.equal(mdModel?.rates.some((r) => r.kind === "input"), false);
    assert.equal(mdModel?.rates.filter((r) => r.kind === "output").length, 2);
  });

  test("tiny positive multipliers do not become explicit zero rules", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [{
          id: "tiny-factor",
          cost: {
            text: { input: { price: 1 } },
            multipliers: [
              { when: { date: { gte: "2026-01-01T00:00:00Z" } }, factor: 0.00001 },
            ],
          },
        }],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash",
      snapshotId: SNAPSHOT_ID,
    });
    const model = resolveCatalogModel(snap, "opencode", "tiny-factor");
    assert.equal(model?.dateMultipliers, undefined);

    // Two positive scaled factors can multiply to a rounded 0 product;
    // that is not an explicit zero rule and must not prove a free era.
    const tinyModel = {
      providerId: "opencode",
      modelId: "tiny-product",
      aliases: [],
      rates: [{
        kind: "input" as const,
        unit: "tokens" as const,
        usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(0),
        tierMinContextTokens: 0,
      }],
      timeMultipliers: [{
        factorScaled: 1,
        utcDays: [4],
        utcWindows: [{ start: "00:00", end: "23:59" }],
      }],
      dateMultipliers: [{ factorScaled: 1, fromMs: FETCHED_AT }],
    };
    assert.equal(timeFactorScaledAt(tinyModel, FETCHED_AT), undefined);
    assert.equal(hasExplicitZeroFactorAt(tinyModel, FETCHED_AT), false);
    assert.equal(timeFactorScaledAt({
      ...tinyModel,
      timeMultipliers: [
        ...tinyModel.timeMultipliers,
        { factorScaled: 100_000_000, utcDays: [4], utcWindows: [{ start: "00:00", end: "23:59" }] },
      ],
    }, FETCHED_AT), 1);
    const snapshot: CatalogSnapshot = {
      id: SNAPSHOT_ID,
      sourceKind: "zen",
      sourceUrl: "x",
      fetchedAtMs: FETCHED_AT,
      contentHash: "h",
      models: [tinyModel],
    };
    const paidSnapshot: CatalogSnapshot = {
      ...snapshot,
      models: [{ ...tinyModel, rates: [{
        ...tinyModel.rates[0]!,
        usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(1_000_000),
      }] }],
    };
    assert.equal(priceMessage({
      counts: [tokenCount("input", "tokens", 10)], timestampMs: FETCHED_AT,
      providerId: "opencode", modelId: "tiny-product", snapshots: [paidSnapshot],
      options: { reasoningUsesOutputRate: false },
    }).status, "unknown");
    const eras = compareModelEras({
      snapshots: [snapshot],
      facts: [{
        providerId: "opencode", modelId: "tiny-product",
        timestampMs: FETCHED_AT, exactScaledUsd: 0n, snapshotId: snapshot.id,
        pricingBasis: "at_time", tokens: [{ kind: "input", unit: "tokens", count: 10n }],
      }],
    });
    assert.equal(eras[0]?.era, "unknown");
  });

  test("fetch preserves lexical price literals and uses documented V2 defaults", async () => {
    assert.equal(DEFAULT_CATALOG_URLS.go, "https://opencode.ai/inference/go/v1/models");
    assert.equal(DEFAULT_CATALOG_URLS.zen, "https://opencode.ai/inference/v1/models");
    const payloadText =
      `{"data":[{"id":"lexical","cost":{"text":{"input":{"price":123456789012345678,"overrides":[{"when":{"context":{"gt":5}},"price":1.2300}]},"output":{"price":"2.5"}},"multipliers":[{"when":{"date":{"gte":"2026-01-01T00:00:00Z"}},"factor":2}]}}]}`;
    const snap = await fetchCatalogSnapshot({
      sourceKind: "zen",
      fetchedAtMs: FETCHED_AT,
      fetchFn: async () => ({ ok: true, status: 200, text: async () => payloadText }),
    });
    const model = resolveCatalogModel(snap, "opencode", "lexical");
    assert.ok(model);
    // Exact beyond float precision: JSON.parse would round the
    // integer literal to ...568000; lexical parsing keeps ...5678.
    assert.equal(
      model.rates.find((r) => r.kind === "input" && r.tierMinContextTokens === 0)
        ?.usdMicrosPerMillionTokens,
      123456789012345678n * 1_000_000n,
    );
    assert.equal(
      model.rates.find((r) => r.kind === "input" && r.tierMinContextTokens === 6)
        ?.usdMicrosPerMillionTokens,
      1_230_000n,
    );
    assert.equal(
      model.rates.find((r) => r.kind === "output")?.usdMicrosPerMillionTokens,
      2_500_000n,
    );
    // Non-price numbers stay plain numbers (factor rule parsed).
    assert.equal(model.dateMultipliers?.[0]?.factorScaled, 20_000);
    const completeness = assessCatalogCompleteness(snap);
    assert.equal(completeness.inventory, "unknown");
    assert.equal(completeness.models, 1);
    assert.equal(completeness.prices, "complete");
  });

  test("escaped sentinel strings are rejected, never unmasked as numbers", () => {
    // The payload contains backslash-u escapes, not literal NUL bytes.
    const escapedNul = "\\" + "u0000";
    const payload =
      '{"data":[{"id":"' +
      escapedNul +
      "mt-num:0" +
      escapedNul +
      '","cost":{"text":{"input":{"price":1}}}}]}';
    assert.throws(() => parseCatalogJson(payload), /reserved numeric sentinel/);
    assert.deepEqual(parseCatalogJson('{"price":1.2300,"factor":2,"name":"x123"}'), {
      price: "1.2300", factor: 2, name: "x123",
    });
  });

  test("completeness requires both text directions and every privacy boolean", () => {
    const make = (cost: object, go: object) => parseOpenAiCatalog({
      payload: { data: [{ id: "m", cost: { text: cost }, go }] },
      sourceKind: "go", providerId: "opencode",
      sourceUrl: "https://example.invalid", fetchedAtMs: FETCHED_AT,
      contentHash: "h", snapshotId: SNAPSHOT_ID,
    });
    const partial = assessCatalogCompleteness(make(
      { input: { price: 1 } }, { training: false },
    ));
    assert.equal(partial.prices, "partial");
    assert.equal(partial.attributes, "partial");
    const complete = assessCatalogCompleteness(make(
      { input: { price: 1 }, output: { price: 2 } },
      { training: false, zdr: true, limited_regions: false },
    ));
    assert.equal(complete.prices, "complete");
    assert.equal(complete.attributes, "complete");
    const empty = assessCatalogCompleteness({ ...make({}, {}), models: [] });
    assert.equal(empty.prices, "unknown");
    assert.equal(empty.attributes, "unknown");
  });

  test("tier cache with explicit non-token unit drops cache kinds entirely", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [{
          id: "bad-tier-cache-unit",
          cost: {
            text: {
              input: {
                price: 1,
                cache: { read: 0.1 },
                overrides: [
                  { when: { context: { gt: 5 } }, price: 2, cache: { read: 0.2, unit: "character" } },
                ],
              },
              output: { price: 2 },
            },
          },
        }],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "fixture-hash",
      snapshotId: SNAPSHOT_ID,
    });
    const model = resolveCatalogModel(snap, "opencode", "bad-tier-cache-unit");
    assert.equal(model?.rates.some((r) => r.kind === "cache_read"), false);
    assert.equal(model?.rates.filter((r) => r.kind === "input").length, 2);
  });

  test("parses models, denominators, privacy and peak rules", () => {
    const snap = loadGoFixture();
    assert.equal(snap.models.length, 3);
    const deepseek = resolveCatalogModel(snap, "opencode-go", "deepseek-v4.1-flash");
    assert.ok(deepseek);
    assert.equal(deepseek.goMonthlyUsageUsdMicros?.["go"], 100_000_000n);
    assert.equal(deepseek.goMonthlyUsageUsdMicros?.["go-plus"], 200_000_000n);
    assert.equal(deepseek.privacy?.training, false);
    assert.equal(deepseek.timeMultipliers.length, 1);
    assert.equal(deepseek.timeMultipliers[0]?.factorScaled, 20000);
    assert.deepEqual(deepseek.timeMultipliers[0]?.utcDays, [1, 2, 3, 4, 5]);
    assert.equal(deepseek.timeMultipliers[0]?.utcWindows.length, 2);
    const glm = resolveCatalogModel(snap, "opencode-go", "glm-5.3");
    assert.equal(glm?.privacy?.training, true);
    const grok = resolveCatalogModel(snap, "opencode-go", "grok-4.7");
    const grokInputRates = grok?.rates.filter((r) => r.kind === "input") ?? [];
    assert.equal(grokInputRates.length, 2);
    assert.equal(grokInputRates[1]?.tierMinContextTokens, 200001);
    assert.equal(grokInputRates[1]?.usdMicrosPerMillionTokens, 4_000_000n);
  });

  test("TTL-banded cache write yields no rate (unknown later, not a guess)", () => {
    const snap = parseOpenAiCatalog({
      payload: {
        data: [{
          id: "ttl-model",
          cost: { text: { input: { price: 1, cache: { write: { "30m": 1.25, "12h": 2.5 } } }, output: { price: 2 } } },
        }],
      },
      sourceKind: "zen",
      providerId: "opencode",
      sourceUrl: "https://example.invalid/zen/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: "h",
      snapshotId: SNAPSHOT_ID,
    });
    const model = snap.models[0];
    assert.equal(model?.rates.some((r) => r.kind === "cache_write"), false);
    assert.equal(model?.rates.some((r) => r.kind === "input"), true);
  });

  test("models.dev payload normalizes per-million prices", () => {
    const snap = parseModelsDevCatalog({
      payload: {
        anthropic: {
          models: {
            "claude-test": {
              cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
              canonical_model_id: "claude-test-canonical",
            },
          },
        },
      },
      sourceUrl: "https://example.invalid/api.json",
      fetchedAtMs: FETCHED_AT,
      contentHash: "h2",
      snapshotId: SNAPSHOT_ID,
    });
    const model = resolveCatalogModel(snap, "anthropic", "claude-test");
    assert.ok(model);
    assert.equal(model.canonicalId, "claude-test-canonical");
    assert.equal(
      model.rates.find((r) => r.kind === "output")?.usdMicrosPerMillionTokens,
      15_000_000n,
    );
    assert.equal(
      model.rates.find((r) => r.kind === "cache_write")?.usdMicrosPerMillionTokens,
      3_750_000n,
    );
    assert.equal(resolveCatalogModel(snap, "anthropic", "claude-test-canonical")?.modelId, "claude-test");
  });
});

describe("snapshot selection, diff, staleness", () => {
  test("snapshotInEffectAt picks the last fetched no later than the message", () => {
    const snap = loadGoFixture();
    assert.equal(snapshotInEffectAt([snap], FETCHED_AT - 1), undefined);
    assert.equal(snapshotInEffectAt([snap], FETCHED_AT)?.id, SNAPSHOT_ID);
    assert.equal(snapshotInEffectAt([snap], FETCHED_AT + 1000)?.id, SNAPSHOT_ID);
  });

  test("equal fetchedAt resolves by snapshot id, not input order", () => {
    const base = loadGoFixture();
    const a: CatalogSnapshot = { ...base, id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV") };
    const b: CatalogSnapshot = { ...base, id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV") };
    assert.equal(snapshotInEffectAt([a, b], FETCHED_AT)?.id, b.id);
    assert.equal(snapshotInEffectAt([b, a], FETCHED_AT)?.id, b.id);
  });

  test("priceMessage resolves equal fetch times by snapshot id, not input order", () => {
    const snapshot = (id: string, rate: number): CatalogSnapshot => ({
      id: asUlid(id),
      sourceKind: "zen",
      sourceUrl: "https://example.invalid/models",
      fetchedAtMs: FETCHED_AT,
      contentHash: `hash-${id}`,
      models: [{
        providerId: "opencode",
        modelId: "m1",
        aliases: [],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(rate),
          tierMinContextTokens: 0,
        }],
        timeMultipliers: [],
      }],
    });
    const a = snapshot("01ARZ3NDEKTSV4RRFFQ69G5FAV", 1_000_000);
    const b = snapshot("01ARZ3NDEKTSV4RRFFQ69G5FBV", 2_000_000);
    const call = (snapshots: CatalogSnapshot[]) => priceMessage({
      counts: [tokenCount("input", "tokens", 1n)],
      timestampMs: FETCHED_AT,
      providerId: "opencode",
      modelId: "m1",
      snapshots,
      options: { reasoningUsesOutputRate: false },
    });
    const ab = call([a, b]);
    const ba = call([b, a]);
    assert.equal(ab.status, "priced");
    assert.equal(ba.status, "priced");
    if (ab.status === "priced" && ba.status === "priced") {
      assert.equal(ab.lines[0]?.rateUsdMicrosPerMillionTokens, 2_000_000n);
      assert.equal(ba.lines[0]?.rateUsdMicrosPerMillionTokens, 2_000_000n);
    }
  });

  test("diff reports added/removed/changed models", () => {
    const before = loadGoFixture();
    const after: CatalogSnapshot = {
      ...before,
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"),
      fetchedAtMs: FETCHED_AT + 1000,
      models: before.models
        .filter((m) => m.modelId !== "glm-5.3")
        .map((m) =>
          m.modelId === "grok-4.7"
            ? { ...m, rates: m.rates.map((r) => (r.kind === "output" && r.tierMinContextTokens === 0 ? { ...r, usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(11_000_000) } : r)) }
            : m,
        ),
    };
    const diff = diffSnapshots(before, after);
    assert.deepEqual(diff.removed, ["opencode-go\u0000glm-5.3"]);
    assert.deepEqual(diff.changed, ["opencode-go\u0000grok-4.7"]);
    assert.deepEqual(diff.added, []);
  });

  test("staleness is strictly older than max age", () => {
    const snap = loadGoFixture();
    assert.equal(isSnapshotStale(snap, FETCHED_AT + 1000, 2000), false);
    assert.equal(isSnapshotStale(snap, FETCHED_AT + 2000, 2000), false);
    assert.equal(isSnapshotStale(snap, FETCHED_AT + 2001, 2000), true);
  });
});

function counts(spec: {
  readonly input?: number;
  readonly output?: number;
  readonly reasoning?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}): TokenCount[] {
  const out: TokenCount[] = [];
  const mapping = [
    ["input", spec.input],
    ["output", spec.output],
    ["reasoning", spec.reasoning],
    ["cache_read", spec.cacheRead],
    ["cache_write", spec.cacheWrite],
  ] as const;
  for (const [kind, v] of mapping) {
    if (v !== undefined && v > 0) out.push(tokenCount(kind, "tokens", v));
  }
  return out;
}

describe("pricing engine", () => {
  const snap = loadGoFixture();

  test("exact scaled cost without peak (Wednesday noon)", () => {
    const result = priceMessage({
      counts: counts({ input: 1_000_000, output: 500_000, reasoning: 100_000, cacheRead: 200_000 }),
      timestampMs: Date.UTC(2026, 0, 7, 12), // Wed 2026-01-07 12:00 UTC
      providerId: "opencode-go",
      modelId: "deepseek-v4.1-flash",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "priced");
    if (result.status !== "priced") return;
    // input 150000*1e6 + output 600000*5e5 + reasoning at output rate
    // 600000*1e5 + cache_read 3000*2e5, all x factor 10000
    const expected =
      (150_000n * 1_000_000n + 600_000n * 500_000n + 600_000n * 100_000n + 3_000n * 200_000n) * 10_000n;
    assert.equal(result.exactScaledUsd, expected);
    assert.equal(result.lines.length, 4);
  });

  test("peak multiplier doubles on Monday 02:00 UTC", () => {
    const base = counts({ input: 1_000_000 });
    const peak = priceMessage({
      counts: base, timestampMs: Date.UTC(2026, 0, 5, 2),
      providerId: "opencode-go", modelId: "deepseek-v4.1-flash",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    const offPeak = priceMessage({
      counts: base, timestampMs: Date.UTC(2026, 0, 5, 12),
      providerId: "opencode-go", modelId: "deepseek-v4.1-flash",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    assert.equal(peak.status, "priced");
    assert.equal(offPeak.status, "priced");
    if (peak.status === "priced" && offPeak.status === "priced") {
      assert.equal(peak.exactScaledUsd, offPeak.exactScaledUsd * 2n);
      assert.equal(peak.lines[0]?.factorScaled, 20000);
      assert.equal(offPeak.lines[0]?.factorScaled, 10000);
    }
  });

  test("context tier override applies above the threshold", () => {
    const small = priceMessage({
      counts: counts({ input: 100_000, output: 10_000 }),
      timestampMs: Date.UTC(2026, 0, 7, 12),
      providerId: "opencode-go", modelId: "grok-4.7",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    const large = priceMessage({
      counts: counts({ input: 300_000, output: 10_000 }),
      timestampMs: Date.UTC(2026, 0, 7, 12),
      providerId: "opencode-go", modelId: "grok-4.7",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    assert.equal(small.status, "priced");
    assert.equal(large.status, "priced");
    if (small.status === "priced" && large.status === "priced") {
      assert.equal(small.lines.find((l) => l.kind === "input")?.rateUsdMicrosPerMillionTokens, 2_000_000n);
      assert.equal(large.lines.find((l) => l.kind === "input")?.rateUsdMicrosPerMillionTokens, 4_000_000n);
      assert.equal(large.lines.find((l) => l.kind === "output")?.rateUsdMicrosPerMillionTokens, 12_000_000n);
    }
  });

  test("unknown cases stay unknown with reasons, never zero", () => {
    const before = priceMessage({
      counts: counts({ input: 100 }),
      timestampMs: FETCHED_AT - 1,
      providerId: "opencode-go", modelId: "glm-5.3",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    assert.deepEqual(before, { status: "unknown", reason: "before_first_snapshot" });

    const unknownModel = priceMessage({
      counts: counts({ input: 100 }),
      timestampMs: FETCHED_AT + 1000,
      providerId: "opencode-go", modelId: "no-such-model",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    assert.equal(unknownModel.status, "unknown");
    if (unknownModel.status === "unknown") assert.equal(unknownModel.reason, "unknown_model");

    // deepseek fixture has no cache-write rate: positive cache_write ->
    // PARTIAL (input known, cache_write listed unknown), never a guess.
    const unpricedKind = priceMessage({
      counts: counts({ input: 100, cacheWrite: 5 }),
      timestampMs: FETCHED_AT + 1000,
      providerId: "opencode-go", modelId: "deepseek-v4.1-flash",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    assert.equal(unpricedKind.status, "partial");
    if (unpricedKind.status === "partial") {
      assert.deepEqual(
        unpricedKind.unknownLines.map((u) => [u.kind, u.unit, u.count, u.reason]),
        [["cache_write", "tokens", 5n, "unknown_token_semantics"]],
      );
      assert.deepEqual(unpricedKind.lines.map((l) => l.kind), ["input"]);
    }

    // reasoning without the output-rate option and without its own rate
    // -> reasoning is the unknown line of a partial result.
    const reasoningNoFallback = priceMessage({
      counts: counts({ input: 100, reasoning: 10 }),
      timestampMs: FETCHED_AT + 1000,
      providerId: "opencode-go", modelId: "glm-5.3",
      snapshots: [snap], options: { reasoningUsesOutputRate: false },
    });
    assert.equal(reasoningNoFallback.status, "partial");
    if (reasoningNoFallback.status === "partial") {
      assert.equal(reasoningNoFallback.unknownLines[0]?.kind, "reasoning");
      assert.equal(reasoningNoFallback.unknownLines[0]?.triedRateKind, null);
    }
  });

  test("retroactive latest mode prices pre-snapshot history and flags it", () => {
    const result = priceMessage({
      counts: counts({ input: 100_000 }),
      timestampMs: FETCHED_AT - 1000,
      providerId: "opencode-go", modelId: "glm-5.3",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true, snapshotMode: "latest" },
    });
    assert.equal(result.status, "priced");
    if (result.status === "priced") {
      assert.equal(result.retroactive, true);
      assert.ok(result.exactScaledUsd > 0n);
    }
  });

  test("snapshot selection resolves per model across sources", () => {
    const zenSnap: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FDV"),
      sourceKind: "zen", sourceUrl: "x", fetchedAtMs: FETCHED_AT - 10_000,
      contentHash: "zen",
      models: [{
        providerId: "opencode", modelId: "zen-only-model", aliases: [],
        rates: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(1_000_000), tierMinContextTokens: 0 }],
        timeMultipliers: [],
      }],
    };
    const result = priceMessage({
      counts: counts({ input: 100_000 }),
      timestampMs: FETCHED_AT + 1000,
      providerId: "opencode", modelId: "zen-only-model",
      snapshots: [snap, zenSnap], // go snapshot is newer but lacks this model
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "priced");
    if (result.status === "priced") assert.equal(result.snapshotId, zenSnap.id);
  });

  test("model removed in the newest same-source snapshot is unknown, not stale at_time", () => {
    const newer: CatalogSnapshot = {
      ...snap,
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FEV"),
      fetchedAtMs: FETCHED_AT + 10_000,
      models: snap.models.filter((m) => m.modelId !== "glm-5.3"),
    };
    const removed = priceMessage({
      counts: counts({ input: 100 }),
      timestampMs: FETCHED_AT + 20_000,
      providerId: "opencode-go", modelId: "glm-5.3",
      snapshots: [snap, newer],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(removed.status, "unknown");
    if (removed.status === "unknown") {
      assert.equal(removed.reason, "unknown_model");
      assert.equal(removed.snapshotId, newer.id);
    }
    // Explicit fallback may still resolve the model in another source,
    // but only as a labelled assumption, never as at_time.
    const mdSnap: CatalogSnapshot = {
      ...newer,
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FEW"),
      sourceKind: "modelsdev",
      fetchedAtMs: FETCHED_AT + 5_000,
      models: snap.models,
    };
    const viaFallback = priceMessage({
      counts: counts({ input: 100 }),
      timestampMs: FETCHED_AT + 20_000,
      providerId: "opencode-go", modelId: "glm-5.3",
      snapshots: [snap, newer, mdSnap, {
        ...newer, id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FEX"),
        sourceKind: "zen", fetchedAtMs: FETCHED_AT + 15_000, models: [],
      }],
      options: { reasoningUsesOutputRate: true, sourceMode: "fallback_latest" },
    });
    assert.equal(viaFallback.status, "priced");
    if (viaFallback.status === "priced") {
      assert.equal(viaFallback.snapshotId, mdSnap.id);
      assert.equal(viaFallback.pricingBasis, "fallback_assumption");
    }
  });

  test("midnight-crossing time window belongs to its start day", () => {
    const base = snap.models.find((m) => m.modelId === "deepseek-v4.1-flash");
    assert.ok(base);
    const model = {
      ...base,
      timeMultipliers: [{ factorScaled: 20_000, utcDays: [1], utcWindows: [{ start: "23:00", end: "01:00" }] }],
    };
    const at = (ms: number) =>
      priceMessage({
        counts: counts({ input: 100_000 }),
        timestampMs: ms, providerId: "opencode-go", modelId: "deepseek-v4.1-flash",
        snapshots: [{ ...snap, models: [model] }],
        options: { reasoningUsesOutputRate: true },
      });
    const factorOf = (ms: number) => {
      const r = at(ms);
      assert.equal(r.status, "priced");
      return r.status === "priced" ? r.lines[0]?.factorScaled : undefined;
    };
    // Monday 2026-01-05 00:30 UTC: spillover would belong to Sunday, not listed.
    assert.equal(factorOf(Date.UTC(2026, 0, 5, 0, 30)), 10_000);
    // Monday 23:30: inside the window start.
    assert.equal(factorOf(Date.UTC(2026, 0, 5, 23, 30)), 20_000);
    // Tuesday 00:30: Monday window spilling past midnight.
    assert.equal(factorOf(Date.UTC(2026, 0, 6, 0, 30)), 20_000);
    // Tuesday 23:30: Tuesday is not listed.
    assert.equal(factorOf(Date.UTC(2026, 0, 6, 23, 30)), 10_000);
  });

  test("fallback mode still prefers the pinned billing source", () => {
    const mkSnap = (id: string, sourceKind: "go" | "modelsdev", fetchedAtMs: number, price: number): CatalogSnapshot => ({
      id: asUlid(id),
      sourceKind, sourceUrl: "x", fetchedAtMs, contentHash: id,
      models: [{
        providerId: "opencode-go", modelId: "shared-model", aliases: [],
        rates: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(price), tierMinContextTokens: 0 }],
        timeMultipliers: [],
      }],
    });
    const goSnap = mkSnap("01ARZ3NDEKTSV4RRFFQ69G5FAV", "go", FETCHED_AT, 1_000_000);
    const mdSnap = mkSnap("01ARZ3NDEKTSV4RRFFQ69G5FBV", "modelsdev", FETCHED_AT + 10_000, 9_000_000);
    const result = priceMessage({
      counts: counts({ input: 1000 }),
      timestampMs: FETCHED_AT + 20_000,
      providerId: "opencode-go", modelId: "shared-model",
      snapshots: [mdSnap, goSnap],
      options: { reasoningUsesOutputRate: true, snapshotMode: "latest", sourceMode: "fallback_latest" },
    });
    assert.equal(result.status, "priced");
    if (result.status === "priced") {
      assert.equal(result.snapshotId, goSnap.id);
      // Resolved in the pinned source: not a fallback assumption.
      assert.equal(result.pricingBasis, "at_time");
    }
  });

  test("zero-usage message prices to exact zero", () => {
    const result = priceMessage({
      counts: [],
      timestampMs: FETCHED_AT - 1000,
      providerId: "opencode-go", modelId: "anything",
      snapshots: [snap], options: { reasoningUsesOutputRate: true },
    });
    assert.equal(result.status, "priced");
    if (result.status === "priced") assert.equal(result.exactScaledUsd, 0n);
  });

  test("exactScaled presentation rounds half-even only at the end", () => {
    // $0.015 exactly = 15000 micros; exactScaled = micros * 1e10 / 1e6? No:
    // micros = exactScaled / 1e10, so 15000 * 1e10 = 1.5e14.
    assert.equal(exactScaledToUsdMicrosRounded(15_000n * 10_000_000_000n), 15_000n);
    // 1.5 micros worth -> half-even to 2
    assert.equal(exactScaledToUsdMicrosRounded(15_000_000_000n), 2n);
    // 2.5 micros -> half-even to 2
    assert.equal(exactScaledToUsdMicrosRounded(25_000_000_000n), 2n);
  });

  test("quota share: $1.50 of a $15 monthly limit is 10%", () => {
    const exactScaled = 1_500_000n * 10_000_000_000n;
    assert.equal(quotaSharePercentScaled(exactScaled, 15_000_000n), 10_000_000n);
  });
});

describe("catalog multiplier normalization (audit #37 A1)", () => {
  const normalize = (multipliers: unknown[]) => parseOpenAiCatalog({
    payload: {
      data: [{
        id: "m1",
        cost: { text: { input: { price: 1 }, output: { price: 2 } }, multipliers },
      }],
    },
    sourceKind: "zen",
    providerId: "opencode",
    sourceUrl: "x",
    fetchedAtMs: FETCHED_AT,
    contentHash: "multipliers",
    snapshotId: SNAPSHOT_ID,
  }).models[0]!;

  test("a date and UTC window conjunction is never applied twice or guessed", () => {
    const model = normalize([{
      factor: 2,
      when: {
        all: [
          { date: { gte: "2026-01-01" } },
          { utc_days: { in: ["mon"] } },
          { utc_hours: { gte: "09:00" } },
          { utc_hours: { lt: "17:00" } },
        ],
      },
    }]);
    // Not two multipliers, and not a date-less x2 either: unknown.
    assert.equal(model.rates.length, 0);
    assert.equal(model.timeMultipliers.length, 0);
    assert.equal(model.dateMultipliers, undefined);
  });

  test("nested utc_days is honoured, and an hour window without it applies every day", () => {
    const nested = normalize([{
      factor: 2,
      when: {
        all: [
          { utc_days: { in: ["mon"] } },
          { utc_hours: { gte: "09:00" } },
          { utc_hours: { lt: "17:00" } },
        ],
      },
    }]);
    assert.deepEqual(nested.timeMultipliers[0]?.utcDays, [1]);
    assert.equal(timeFactorScaledAt(nested, Date.UTC(2026, 0, 5, 10)), 20_000); // Monday
    assert.equal(timeFactorScaledAt(nested, Date.UTC(2026, 0, 6, 10)), 10_000); // Tuesday
    const everyDay = normalize([{
      factor: 2, when: { utc_hours: { gte: "09:00", lt: "17:00" } },
    }]);
    assert.deepEqual(everyDay.timeMultipliers[0]?.utcDays, [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(timeFactorScaledAt(everyDay, Date.UTC(2026, 0, 4, 10)), 20_000); // Sunday
  });

  test("multi-window and wrapped conditions are exact or unknown, never partial", () => {
    const hours = (start: string, end: string) => ({ utc_hours: { gte: start, lt: end } });
    // any of two windows is a union: both are kept and both apply.
    const union = normalize([{
      factor: 2, when: { any: [hours("01:00", "04:00"), hours("06:00", "10:00")] },
    }]);
    assert.equal(union.timeMultipliers[0]?.utcWindows.length, 2);
    assert.equal(timeFactorScaledAt(union, Date.UTC(2026, 0, 5, 6, 30)), 20_000);
    // Bounds split across a mixed all element still pair exactly.
    const mixed = normalize([{
      factor: 2,
      when: {
        all: [
          { utc_days: { in: ["mon"] }, utc_hours: { gte: "09:00" } },
          { utc_hours: { lt: "17:00" } },
        ],
      },
    }]);
    assert.deepEqual(mixed.timeMultipliers[0]?.utcDays, [1]);
    assert.deepEqual(mixed.timeMultipliers[0]?.utcWindows, [{ start: "09:00", end: "17:00" }]);
    assert.equal(timeFactorScaledAt(mixed, Date.UTC(2026, 0, 5, 10)), 20_000); // Monday
    assert.equal(timeFactorScaledAt(mixed, Date.UTC(2026, 0, 6, 10)), 10_000); // Tuesday
    // all of two windows is an intersection we do not guess.
    assert.equal(normalize([{
      factor: 2, when: { all: [hours("01:00", "04:00"), hours("06:00", "10:00")] },
    }]).rates.length, 0);
    // any and all together are a conjunction we cannot represent.
    assert.equal(normalize([{
      factor: 2,
      when: { any: [hours("09:00", "10:00")], all: [hours("12:00", "13:00")] },
    }]).rates.length, 0);
    // A record factor combined with a time condition is not separable.
    assert.equal(normalize([{
      factor: { text: 0.5 },
      when: { utc_days: { in: ["mon"] }, utc_hours: { gte: "09:00", lt: "17:00" } },
    }]).rates.length, 0);
    // A numeric factor without a readable condition is a lost multiplier.
    assert.equal(normalize([{ factor: 2 }]).rates.length, 0);
    // An empty disjunction is false, and an empty condition set is an
    // unconditional multiplier: neither may be silently applied/lost.
    assert.equal(normalize([{
      factor: 2, when: { any: [], utc_hours: { gte: "09:00", lt: "17:00" } },
    }]).rates.length, 0);
    assert.equal(normalize([{ factor: 2, when: {} }]).rates.length, 0);
    assert.equal(normalize([{ factor: 2, when: { all: [] } }]).rates.length, 0);
    // Date rules only under plain/all: negation and disjunction are unknown.
    assert.equal(normalize([{
      factor: 2, when: { not: { date: { gte: "2026-01-01" } } },
    }]).rates.length, 0);
    assert.equal(normalize([{
      factor: 2, when: { any: [{ date: { gte: "2026-01-01" } }, {}] },
    }]).rates.length, 0);
  });

  test("two date rules at the same instant never resolve by array order", () => {
    const model = {
      ...normalize([]),
      dateMultipliers: [
        { factorScaled: 20_000, fromMs: FETCHED_AT },
        { factorScaled: 30_000, fromMs: FETCHED_AT },
      ],
    };
    assert.equal(timeFactorScaledAt(model, FETCHED_AT + 1), undefined);
  });

  test("invalid hours and malformed any/all groups fail closed", () => {
    assert.equal(normalize([{
      factor: 2, when: { utc_hours: { gte: "99:99", lt: "99:99" } },
    }]).rates.length, 0);
    assert.equal(normalize([{
      factor: 2, when: { any: null, utc_hours: { gte: "09:00", lt: "17:00" } },
    }]).rates.length, 0);
    assert.equal(normalize([{
      factor: 2, when: { all: "x", utc_hours: { gte: "09:00", lt: "17:00" } },
    }]).rates.length, 0);
  });

  test("duplicate context tiers never resolve by payload order", () => {
    const modelWith = (overrides: unknown[]) => parseOpenAiCatalog({
      payload: { data: [{ id: "m1", cost: { text: { input: { price: 1, overrides } } } }] },
      sourceKind: "zen", providerId: "opencode", sourceUrl: "x",
      fetchedAtMs: FETCHED_AT, contentHash: "tiers", snapshotId: SNAPSHOT_ID,
    }).models[0]!;
    const tier = (price: number) => ({ when: { context: { gt: 5 } }, price });
    const tierCount = (model: ReturnType<typeof modelWith>) =>
      model.rates.filter((r) => r.kind === "input" && r.tierMinContextTokens === 6).length;
    assert.equal(tierCount(modelWith([tier(2), tier(3)])), 0);
    assert.equal(tierCount(modelWith([tier(3), tier(2)])), 0);
    assert.equal(tierCount(modelWith([tier(2), tier(2)])), 1);
  });

  test("a conflicting date-rule pair is not a free era", () => {
    const base = normalize([]);
    const zeroFirst = {
      ...base,
      dateMultipliers: [
        { factorScaled: 0, fromMs: FETCHED_AT },
        { factorScaled: 20_000, fromMs: FETCHED_AT },
      ],
    };
    const paidFirst = {
      ...base,
      dateMultipliers: [
        { factorScaled: 20_000, fromMs: FETCHED_AT },
        { factorScaled: 0, fromMs: FETCHED_AT },
      ],
    };
    assert.equal(hasExplicitZeroFactorAt(zeroFirst, FETCHED_AT + 1), false);
    assert.equal(hasExplicitZeroFactorAt(paidFirst, FETCHED_AT + 1), false);
  });

  test("unrepresentable factors, units or weekdays fail closed by clearing rates", () => {
    const hours = { gte: "09:00", lt: "17:00" };
    for (const multipliers of [
      [{ factor: -1, when: { utc_days: { in: ["mon"] }, utc_hours: hours } }],
      [{ factor: 0.00001, when: { utc_days: { in: ["mon"] }, utc_hours: hours } }],
      [{ factor: "2", when: { utc_days: { in: ["mon"] }, utc_hours: hours } }],
      [{ factor: null, when: { utc_days: { in: ["mon"] }, utc_hours: hours } }],
      [{ factor: [], when: { utc_days: { in: ["mon"] }, utc_hours: hours } }],
      [{ factor: 2, when: { utc_days: { in: ["fun"] }, utc_hours: hours } }],
      // Prototype names are not weekdays.
      [{ factor: 2, when: { utc_days: { in: ["constructor"] }, utc_hours: hours } }],
      // A day condition of the wrong shape is not "no restriction".
      [{ factor: 2, when: { utc_days: "mon", utc_hours: hours } }],
      // A text-modality factor applies to the token kinds we price.
      [{ factor: { text: 0.5 } }],
      // Not batch-only: the local utc branch can match, so dropping the
      // text factor would misprice; fail closed instead.
      [{
        factor: { text: 2 },
        when: { any: [{ batch: true }, { utc_hours: { gte: "09:00", lt: "17:00" } }] },
      }],
    ]) {
      assert.equal(normalize(multipliers).rates.length, 0, JSON.stringify(multipliers));
    }
    // A record factor is a modality/batch rule, not a broken time rule.
    const batch = normalize([
      { factor: { text: 0.5 }, when: { batch: true } },
      { factor: 2, when: { utc_days: { in: ["mon"] }, utc_hours: hours } },
    ]);
    assert.ok(batch.rates.length > 0);
    assert.equal(timeFactorScaledAt(batch, Date.UTC(2026, 0, 5, 10)), 20_000);
  });
});
