import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  TokenNormError,
  normalizeGoTokens,
} from "../../src/core/token-shape-go.js";
import { totalTokenCount } from "../../src/domain/tokens.js";

describe("Go token shape normalization", () => {
  test("maps input/output/reasoning/cache into canonical kinds", () => {
    const counts = normalizeGoTokens({
      input: 1200,
      output: 300,
      reasoning: 45,
      cache: { read: 900, write: 12 },
    });
    assert.equal(totalTokenCount(counts, "input", "tokens"), 1200n);
    assert.equal(totalTokenCount(counts, "output", "tokens"), 300n);
    assert.equal(totalTokenCount(counts, "reasoning", "tokens"), 45n);
    assert.equal(totalTokenCount(counts, "cache_read", "tokens"), 900n);
    assert.equal(totalTokenCount(counts, "cache_write", "tokens"), 12n);
    assert.equal(counts.length, 5);
  });

  test("omits zero counts, keeps absent cache as empty", () => {
    const counts = normalizeGoTokens({ input: 10, output: 0, reasoning: 0 });
    assert.equal(counts.length, 1);
    assert.equal(totalTokenCount(counts, "cache_read", "tokens"), 0n);
  });

  test("accepts only known token keys and reports unknown-key paths", () => {
    assert.throws(
      () => normalizeGoTokens({ input: 10, thinking: 500 }),
      (error: unknown) =>
        error instanceof TokenNormError && error.message.includes("tokens.thinking"),
    );
    assert.throws(
      () => normalizeGoTokens({ cache: { read: 5, write_5m: 7 } }),
      (error: unknown) =>
        error instanceof TokenNormError && error.message.includes("tokens.cache.write_5m"),
    );
  });

  test("absent optional counts are zero; explicit null is rejected", () => {
    assert.deepEqual(normalizeGoTokens({ output: undefined }), []);
    assert.deepEqual(normalizeGoTokens({ input: 0 }), []);
    assert.deepEqual(normalizeGoTokens({ cache: { write: 0 } }), []);
    assert.deepEqual(normalizeGoTokens({ input: 12n }), [
      { kind: "input", unit: "tokens", count: 12n },
    ]);
    for (const raw of [
      { input: null }, { output: null }, { reasoning: null }, { cache: null },
      { cache: { read: null } }, { cache: { write: null } },
    ]) {
      assert.throws(() => normalizeGoTokens(raw), TokenNormError, JSON.stringify(raw));
    }
  });

  test("rejects cache values that are not plain objects", () => {
    for (const cache of [[], 1, "cache", false]) {
      assert.throws(
        () => normalizeGoTokens({ cache }),
        (error: unknown) =>
          error instanceof TokenNormError && error.message.includes("tokens.cache"),
      );
    }
  });

  test("fails explicitly on negative, fractional or wrong-typed counts", () => {
    assert.throws(() => normalizeGoTokens({ input: -1 }), TokenNormError);
    assert.throws(() => normalizeGoTokens({ input: 1.5 }), TokenNormError);
    assert.throws(() => normalizeGoTokens({ input: "many" }), TokenNormError);
    assert.throws(() => normalizeGoTokens({ cache: { read: -3 } }), TokenNormError);
    assert.throws(() => normalizeGoTokens(null), TokenNormError);
    assert.throws(() => normalizeGoTokens(42), TokenNormError);
    assert.throws(() => normalizeGoTokens([]), TokenNormError);
  });
});
