import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  extractSessionEvidence,
  planPayloadBlobEvictions,
  validateObservationProvenanceValue,
} from "../../src/core/observations.js";

describe("observation contracts", () => {
  test("provenance values reject credential-shaped text and impossible dates", () => {
    assert.throws(() => validateObservationProvenanceValue("sourceVersion", "sk-abcdefghijklmnop1234"));
    assert.throws(() =>
      validateObservationProvenanceValue("etag", `"${"a".repeat(40)}"`));
    assert.doesNotThrow(() =>
      validateObservationProvenanceValue("etag", `sha256:${"a".repeat(64)}`));
    assert.doesNotThrow(() =>
      validateObservationProvenanceValue("httpDate", "Mon, 05 Jan 2026 10:00:00 GMT"));
    // Shape-valid but not a real calendar instant.
    assert.throws(() =>
      validateObservationProvenanceValue("lastModified", "2026-02-31T12:00:00Z"));
    assert.throws(() =>
      validateObservationProvenanceValue("httpDate", "Mon, 32 Jan 2026 10:00:00 GMT"));
  });

  test("eviction planning rejects invalid sizes instead of trusting them", () => {
    const base = { id: "a", byteSize: 10, createdAtMs: 1 };
    for (const bad of [
      { ...base, byteSize: -1 },
      { ...base, byteSize: Number.NaN },
      { ...base, byteSize: 1.5 },
      { ...base, createdAtMs: -1 },
    ]) {
      assert.throws(() => planPayloadBlobEvictions([bad], 0), RangeError);
    }
    assert.throws(() => planPayloadBlobEvictions([base], 0, { budgetBytes: -1 }), RangeError);
    assert.throws(() => planPayloadBlobEvictions([base], 0, { budgetBytes: Number.NaN }), RangeError);
    // Sums beyond 2^53-1 stay exact: the oldest is evicted first.
    const big = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(
      planPayloadBlobEvictions([
        { id: "old", byteSize: big, createdAtMs: 1 },
        { id: "new", byteSize: big, createdAtMs: 2 },
      ], 0, { budgetBytes: big }),
      ["old"],
    );
  });

  test("session evidence never parses an oversized payload", () => {
    const row = {
      type: "assistant",
      dataJson: `{"time":{"completed":1},"pad":"${"x".repeat(1024 * 1024)}"}`,
      timeCreatedMs: 1,
      timeUpdatedMs: 2,
    };
    assert.equal(extractSessionEvidence(row), undefined);
    assert.equal(extractSessionEvidence({ ...row, dataJson: "{not json" }), undefined);
    const ok = extractSessionEvidence({
      type: "assistant", dataJson: '{"time":{"completed":7},"error":{"status":429,"type":"rate_limit"}}',
      timeCreatedMs: 1, timeUpdatedMs: 2,
    });
    assert.equal(ok?.completedAtMs, 7);
    assert.equal(ok?.errorStatus, 429);
    assert.equal(ok?.errorType, "rate_limit");
  });
});
