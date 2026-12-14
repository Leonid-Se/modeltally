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

  test("google model without cache-write rate: cache-write usage stays unknown", () => {
    const snap = loadModelsDev();
    const withWrite = priceMessage({
      counts: counts({ input: 1000, cacheWrite: 10 }),
      timestampMs: FETCHED_AT + 60_000,
      providerId: "google",
      modelId: "gemini-test",
      snapshots: [snap],
      options: { reasoningUsesOutputRate: true },
    });
    assert.equal(withWrite.status, "unknown");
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
