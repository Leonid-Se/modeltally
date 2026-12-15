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
