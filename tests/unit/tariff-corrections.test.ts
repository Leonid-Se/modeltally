import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { selectCorrectionAsOf, type CorrectionFact } from "../../src/core/tariff-corrections.js";

describe("correction graph as-of", () => {
  const original: CorrectionFact = {
    id: "a", revisionId: "r", basis: "at_time", recordedAtMs: 1, acceptedAtMs: 1,
  };
  const imported: CorrectionFact = {
    id: "b", revisionId: "r", basis: "at_time", recordedAtMs: 2, acceptedAtMs: 10,
    supersedesId: "a",
  };
  test("local knowledge and source time use different clocks", () => {
    const facts = [imported, original];
    assert.deepEqual(selectCorrectionAsOf({ facts, asOfMs: 5, clock: "accepted" }),
      { status: "selected", fact: original });
    assert.deepEqual(selectCorrectionAsOf({ facts, asOfMs: 5, clock: "recorded" }),
      { status: "selected", fact: imported });
  });
  test("forks and dangling or cyclic graphs are never silently resolved", () => {
    const fork = { ...imported, id: "c" };
    assert.equal(selectCorrectionAsOf({ facts: [original, imported, fork], asOfMs: 20, clock: "accepted" }).status, "unknown");
    assert.deepEqual(selectCorrectionAsOf({ facts: [imported], asOfMs: 20, clock: "accepted" }),
      { status: "unknown", reason: "invalid_graph" });
    const a = { ...original, supersedesId: "b", recordedAtMs: 1, acceptedAtMs: 1 };
    const b = { ...imported, recordedAtMs: 1, acceptedAtMs: 1 };
    assert.deepEqual(selectCorrectionAsOf({ facts: [a, b], asOfMs: 20, clock: "accepted" }),
      { status: "unknown", reason: "invalid_graph" });
  });
});
