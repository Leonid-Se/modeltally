import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { selectProjectionAsOf, type ProjectionFact } from "../../src/core/tariff-projection.js";

describe("dated tariff projection selection", () => {
  const partial: ProjectionFact = {
    id: "p", revisionId: "r", basis: "at_time", completeness: "partial",
    recordedAtMs: 1, acceptedAtMs: 1,
  };
  const fallback: ProjectionFact = {
    id: "f", revisionId: "r", basis: "fallback_assumption", completeness: "full",
    recordedAtMs: 1, acceptedAtMs: 1,
  };
  const input = {
    revisionId: "r", asOfMs: 10, clock: "accepted" as const, usage: "positive" as const,
  };
  test("higher-basis partial wins over lower-basis full, with manifest", () => {
    const result = selectProjectionAsOf({ ...input, facts: [fallback, partial] });
    assert.equal(result.status, "selected");
    if (result.status === "selected") {
      assert.equal(result.fact.id, "p");
      assert.deepEqual(result.manifest, {
        revisionId: "r", factId: "p", basis: "at_time", asOfMs: 10, clock: "accepted",
      });
    }
  });
  test("a local retraction hides a fact only under the accepted clock", () => {
    const retracted = { ...partial, id: "retracted", retractedAtMs: 5 };
    assert.deepEqual(selectProjectionAsOf({ ...input, facts: [retracted] }),
      { status: "unknown", reason: "no_fact" });
    const recorded = selectProjectionAsOf({ ...input, clock: "recorded", facts: [retracted] });
    assert.equal(recorded.status, "selected");
  });

  test("conflicting higher basis does not fall back, no-usage cannot cover positive usage", () => {
    const conflict = { ...partial, id: "other" };
    assert.deepEqual(selectProjectionAsOf({ ...input, facts: [partial, conflict, fallback] }),
      { status: "unknown", reason: "conflict" });
    const noUsage = { ...fallback, id: "z", basis: "no_usage" };
    assert.deepEqual(selectProjectionAsOf({ ...input, facts: [noUsage] }),
      { status: "unknown", reason: "no_fact" });
  });
});
