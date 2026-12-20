import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { GateMode } from "../../src/core/quota-gate.js";
import { indicatorFromLimits } from "../../src/core/quota-indicator.js";
import {
  isQuotaIndicatorState,
  type IndicatorMode,
} from "../../packages/pill/src/contract.js";

describe("quota indicator contract (packages/pill)", () => {
  test("contract and gate vocabularies stay assignable in both directions", () => {
    const gateMode: GateMode = "observe";
    const contractMode: IndicatorMode = gateMode;
    const back: GateMode = contractMode;
    assert.equal(back, "observe");
  });

  test("a real indicator validates; malformed variants do not", () => {
    const state = indicatorFromLimits(undefined, { nowMs: 1000 });
    assert.equal(isQuotaIndicatorState(state), true);
    assert.equal(isQuotaIndicatorState({ ...state, v: 2 }), false);
    assert.equal(isQuotaIndicatorState({ ...state, extra: true }), false);
    assert.equal(isQuotaIndicatorState({
      ...state, windows: [{ key: "x", state: "usable" }],
    }), false); // usable without a reset instant
    assert.equal(isQuotaIndicatorState({
      ...state, windows: [{ key: "x", state: "blind", remainingBoundScaled: "1" }],
    }), false); // blind windows carry no bound
  });

  test("window list is bounded, unique and key-bounded", () => {
    const base = indicatorFromLimits(undefined, { nowMs: 1000 });
    const w = { key: "k", state: "usable" as const, remainingBoundScaled: "1", resetsAtMs: 2000 };
    assert.equal(isQuotaIndicatorState({ ...base, windows: [w] }), true);
    assert.equal(isQuotaIndicatorState({
      ...base, windows: Array.from({ length: 65 }, (_, i) => ({ ...w, key: `k${i}` })),
    }), false);
    assert.equal(isQuotaIndicatorState({ ...base, windows: [w, w] }), false);
    assert.equal(isQuotaIndicatorState({
      ...base, windows: [{ ...w, key: "k".repeat(65) }],
    }), false);
  });
});
