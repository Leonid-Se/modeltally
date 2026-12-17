import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isNewTariffEffective, resolveTariffBoundary } from "../../src/core/tariff-boundary.js";

describe("conservative tariff boundary", () => {
  const base = {
    observedBeforeMs: 100, observedAfterMs: 200, modelUsedInInterval: true,
    hiddenChangesPossible: false, clockReliable: true,
  };
  test("exact official evidence precedes state evidence; conflicts remain unknown", () => {
    assert.deepEqual(resolveTariffBoundary({ ...base, officialExactMs: [130], exactEventBoundaryMs: [150] }),
      { status: "resolved", atMs: 130, method: "official" });
    assert.deepEqual(resolveTariffBoundary({ ...base, officialExactMs: [130, 140] }),
      { status: "unknown", reason: "conflicting_evidence" });
  });
  test("launch and midpoint require evidence and coverage", () => {
    assert.deepEqual(resolveTariffBoundary({ ...base, launch: { atMs: 120, covered: true, refreshConfirmed: true } }),
      { status: "resolved", atMs: 120, method: "launch" });
    assert.deepEqual(resolveTariffBoundary(base), { status: "resolved", atMs: 150, method: "midpoint" });
    assert.equal(resolveTariffBoundary({ ...base, modelUsedInInterval: false }).status, "unknown");
    assert.equal(resolveTariffBoundary({ ...base, hiddenChangesPossible: true }).status, "unknown");
  });
  test("new rule begins inclusively at max of launch and boundary", () => {
    assert.equal(isNewTariffEffective(149, 150, 140), false);
    assert.equal(isNewTariffEffective(150, 150, 140), true);
    assert.equal(isNewTariffEffective(149, 100, 150), false);
    assert.equal(isNewTariffEffective(150, 100, 150), true);
  });
});
