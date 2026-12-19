import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  GO_QUOTA_POLICY,
  evaluateUsageGate,
  formatBoundPercent,
  hasShowableIndicatorWindow,
  indicatorFromEvaluation,
  indicatorFromLimits,
  indicatorView,
  isQuotaIndicatorState,
  shortWindowLabel,
  type GateThresholds,
  type QuotaIndicatorState,
} from "../../src/index.js";
import type { ProviderUsageSnapshot } from "../../src/core/reconcile.js";

const NOW = 1_800_000_000_000;
const THRESHOLDS: GateThresholds = { warnRemainingPercent: 20, blockRemainingPercent: 5 };
const TTL = 300_000;
const HARD = 3_600_000;

function snapshot(windows: Array<{ key: string; percent: number; resetsAtMs?: number }>, capturedAtMs = NOW): ProviderUsageSnapshot {
  return {
    capturedAtMs,
    windows: windows.map((w) => ({
      key: w.key,
      percent: w.percent,
      status: "ok",
      ...(w.resetsAtMs !== undefined ? { resetsAtMs: w.resetsAtMs } : {}),
    })),
  } as ProviderUsageSnapshot;
}

function stateFrom(
  windows: Array<{ key: string; percent: number; resetsAtMs?: number }>,
  nowMs = NOW,
  mode: "warn" | "block" | "observe" | "off" = "warn",
): QuotaIndicatorState {
  const evaluation = evaluateUsageGate({
    snapshot: snapshot(windows, nowMs),
    nowMs,
    thresholds: THRESHOLDS,
    policy: GO_QUOTA_POLICY,
    ttlMs: TTL,
  });
  return indicatorFromEvaluation(evaluation, {
    mode,
    thresholds: THRESHOLDS,
    ttlMs: TTL,
    hardStaleMs: HARD,
    publishedAtMs: nowMs,
  });
}

describe("indicatorFromEvaluation", () => {
  test("carries windows, bounds as strings, resets and thresholds", () => {
    const s = stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW + 60_000 },
      { key: "weekly", percent: 97, resetsAtMs: NOW + 3_600_000 },
    ]);
    assert.equal(s.v, 1);
    assert.equal(s.source, "gate");
    assert.equal(s.decision, "block");
    assert.equal(s.action, "warn"); // warn mode maps block decision to warn action
    assert.equal(s.tightestWindow, "weekly");
    assert.equal(s.windows.find((w) => w.key === "weekly")?.remainingBoundScaled, "3000000");
    assert.equal(s.windows.find((w) => w.key === "weekly")?.resetsAtMs, NOW + 3_600_000);
    assert.equal(s.windows.find((w) => w.key === "monthly")?.state, "absent");
    assert.deepEqual(s.thresholds, THRESHOLDS);
    assert.equal(isQuotaIndicatorState(s), true);
  });

  test("all-blind snapshot yields quota_unknown payload with blind windows", () => {
    const s = stateFrom([]);
    assert.equal(s.decision, "allow");
    assert.equal(s.reason, "quota_unknown");
    assert.equal(s.windows.length, 3);
    assert.ok(s.windows.every((w) => w.state === "blind" || w.state === "absent"));
    const view = indicatorView(s, NOW);
    assert.equal(view.kind, "unknown");
    assert.equal(view.ringFraction, null);
  });

  test("fresh_no_reset only while snapshot is within TTL", () => {
    const s = stateFrom([
      { key: "rolling", percent: 40 },
      { key: "weekly", percent: 50 },
    ]);
    assert.equal(s.windows.find((w) => w.key === "weekly")?.state, "fresh_no_reset");
    assert.equal(indicatorView(s, NOW + TTL - 1).kind, "known");
    assert.equal(indicatorView(s, NOW + TTL).kind, "unknown"); // missing-reset windows die at TTL
  });
});

describe("hasShowableIndicatorWindow (recovery trigger)", () => {
  test("false when every window reset has passed, true with one survivor", () => {
    const allDead = stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW - 1 },
      { key: "weekly", percent: 50, resetsAtMs: NOW - 1 },
    ]);
    assert.equal(hasShowableIndicatorWindow(allDead, NOW), false);
    const oneAlive = stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW - 1 },
      { key: "weekly", percent: 50, resetsAtMs: NOW + 60_000 },
    ]);
    assert.equal(hasShowableIndicatorWindow(oneAlive, NOW), true);
  });

  test("fresh_no_reset windows stop being showable at TTL age", () => {
    const s = stateFrom([
      { key: "rolling", percent: 40 },
      { key: "weekly", percent: 50 },
    ]);
    assert.equal(hasShowableIndicatorWindow(s, NOW + TTL - 1), true);
    assert.equal(hasShowableIndicatorWindow(s, NOW + TTL), false);
  });
});

describe("formatBoundPercent (owner rule: tenths only with sub-percent precision, always ceil)", () => {
  test("pins", () => {
    // Whole-percent bounds never show a fake decimal.
    assert.equal(formatBoundPercent(0n), "0%");
    assert.equal(formatBoundPercent(4_000_000n), "4%");
    assert.equal(formatBoundPercent(10_000_000n), "10%");
    // Fractional bounds below 10% show tenths (rounded up).
    assert.equal(formatBoundPercent(3_970_000n), "4.0%");
    assert.equal(formatBoundPercent(3_100_000n), "3.1%");
    // Tenths rounding to 100 falls back to the whole form.
    assert.equal(formatBoundPercent(9_990_000n), "10%");
    assert.equal(formatBoundPercent(42_300_000n), "43%");
    assert.equal(formatBoundPercent(100_000_000n), "100%");
  });
  test("short window labels are 5h/w/m", () => {
    assert.equal(shortWindowLabel("rolling"), "5h");
    assert.equal(shortWindowLabel("weekly"), "w");
    assert.equal(shortWindowLabel("monthly"), "m");
    assert.equal(shortWindowLabel("other"), "other");
  });
});

describe("indicatorView death rules", () => {
  const base = () =>
    stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW + 60_000 },
      { key: "weekly", percent: 60, resetsAtMs: NOW + 3_600_000 },
      { key: "monthly", percent: 80, resetsAtMs: NOW + 86_400_000 },
    ]);

  test("hard-stale boundary: alive at hard, unknown past it", () => {
    const s = base();
    assert.notEqual(indicatorView(s, NOW + HARD).kind, "unknown");
    assert.equal(indicatorView(s, NOW + HARD + 1).kind, "unknown");
  });

  test("stale between TTL and hard-stale, with age text", () => {
    const view = indicatorView(base(), NOW + TTL + 5_000);
    assert.equal(view.kind, "stale");
    assert.equal(view.ageText, "305s old");
  });

  test("reset-passed tightest window is replaced by the next survivor", () => {
    const s = stateFrom([
      { key: "rolling", percent: 99, resetsAtMs: NOW + 10_000 },
      { key: "weekly", percent: 60, resetsAtMs: NOW + 3_600_000 },
    ]);
    const view = indicatorView(s, NOW + 20_000);
    assert.equal(view.tightestKey, "weekly");
    assert.match(view.textLabel, /^w ≤40%/);
  });

  test("observation slightly ahead of the render clock (within skew) still renders", () => {
    const s = { ...base(), observedAtMs: NOW + 30 };
    assert.equal(indicatorView(s, NOW).kind, "known");
    const beyond = { ...base(), observedAtMs: NOW + 120_000 };
    assert.equal(indicatorView(beyond, NOW).kind, "unknown");
  });

  test("clock-backwards publication renders unknown", () => {
    const s = { ...base(), publishedAtMs: NOW + 3_600_000 };
    assert.equal(indicatorView(s, NOW).kind, "unknown");
  });

  test("partial labelling when a required window is blind but others survive", () => {
    const partial = stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW - 1 },
      { key: "weekly", percent: 60, resetsAtMs: NOW + 3_600_000 },
    ]);
    assert.equal(partial.partialBlind, true);
    const view = indicatorView(partial, NOW);
    assert.equal(view.kind, "partial");
    assert.match(view.textLabel, /· partial$/);
  });

  test("off and inert states render their labelled unknown faces", () => {
    const off = { ...base(), mode: "off" as const };
    assert.equal(indicatorView(off, NOW).textLabel, "quota off");
    const inert = { ...base(), inert: "unsupported_host_version" };
    assert.equal(indicatorView(inert, NOW).textLabel, "quota inert");
    assert.equal(indicatorView(undefined, NOW).textLabel, "quota ?");
  });

  test("publication-instant tone follows the action, not the hypothetical decision", () => {
    const windows = (weekly: number) => [
      { key: "rolling", percent: 5, resetsAtMs: NOW + 60_000 },
      { key: "weekly", percent: weekly, resetsAtMs: NOW + 3_600_000 },
    ];
    // warn mode: block decision maps to warn action.
    assert.equal(indicatorView(stateFrom(windows(97), NOW, "warn"), NOW).tone, "warn");
    assert.equal(indicatorView(stateFrom(windows(85), NOW, "warn"), NOW).tone, "warn");
    assert.equal(indicatorView(stateFrom(windows(10), NOW, "warn"), NOW).tone, "ok");
    // block mode: block decision is an applied block.
    assert.equal(indicatorView(stateFrom(windows(97), NOW, "block"), NOW).tone, "block");
    // observe: hypothetical severity recolours to warn and labels itself.
    const observed = indicatorView(stateFrom(windows(97), NOW, "observe"), NOW);
    assert.equal(observed.tone, "warn");
    assert.match(observed.textLabel, /· observe$/);
    assert.equal(indicatorView(stateFrom(windows(10), NOW, "observe"), NOW).tone, "ok");
  });
});

describe("indicatorFromLimits (source C)", () => {
  test("maps meters, limited=true forces bound 0, budgets ignored", () => {
    const s = indicatorFromLimits(
      {
        go: {
          rolling: { percent: 10, limited: false, resetsAt: NOW + 60_000 },
          weekly: { percent: 96, limited: true, resetsAt: NOW + 3_600_000 },
          monthly: { percent: 50, limited: false, resetsAt: NOW + 86_400_000 },
        },
        // @ts-expect-error budgets are deliberately not part of the structural input
        budgets: [{ anything: true }],
      },
      { nowMs: NOW },
    );
    assert.equal(s.source, "host-limits");
    assert.equal(s.reason, "host_limits_unjudged");
    assert.equal(s.decision, "allow");
    assert.equal(s.windows.find((w) => w.key === "weekly")?.remainingBoundScaled, "0");
    assert.equal(s.tightestWindow, "weekly");
    assert.equal(isQuotaIndicatorState(s), true);
    const view = indicatorView(s, NOW);
    assert.equal(view.tone, "unknown"); // host-limits never tone-judges
    assert.match(view.textLabel, /^host w ≤0%/);
  });

  test("rounding is down on used percent (bound is an upper estimate)", () => {
    const s = indicatorFromLimits(
      { go: { weekly: { percent: 96.04, limited: false, resetsAt: NOW + 3_600_000 } } },
      { nowMs: NOW },
    );
    // remaining = 3.96% → floored-percent bound stays 3.96% scaled.
    assert.equal(s.windows[0]?.remainingBoundScaled, "3960000");
  });

  test("absent go yields an unknown-shaped payload", () => {
    for (const info of [undefined, {}, { go: null }] as const) {
      const s = indicatorFromLimits(info, { nowMs: NOW });
      assert.equal(s.windows.length, 0);
      assert.equal(s.observedAtMs, NOW);
      assert.equal(indicatorView(s, NOW).kind, "unknown");
    }
  });

  test("malformed host meters stay blind; limited=true still forces bound 0", () => {
    const s = indicatorFromLimits({
      go: {
        rolling: { percent: 10, limited: "yes", resetsAt: NOW + 1000 },
        weekly: { percent: 20, limited: false, resetsAt: Number.NaN },
        monthly: { percent: Number.NaN, limited: true, resetsAt: NOW + 1000 },
      } as never,
    }, { nowMs: NOW });
    assert.equal(s.windows.find((w) => w.key === "rolling")?.state, "blind");
    assert.equal(s.windows.find((w) => w.key === "weekly")?.state, "blind");
    // The documented zero-bound rule wins over an invalid percent.
    assert.equal(s.windows.find((w) => w.key === "monthly")?.state, "usable");
    assert.equal(s.windows.find((w) => w.key === "monthly")?.remainingBoundScaled, "0");
    assert.equal(s.tightestWindow, "monthly");
  });

  test("expired meter renders blind without a bound", () => {
    const s = indicatorFromLimits(
      { go: { weekly: { percent: 99, limited: false, resetsAt: NOW - 1 } } },
      { nowMs: NOW },
    );
    assert.equal(s.windows[0]?.state, "blind");
    assert.equal(s.windows[0]?.remainingBoundScaled, undefined);
  });
});

describe("isQuotaIndicatorState", () => {
  const valid = () =>
    stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW + 60_000 },
      { key: "weekly", percent: 60, resetsAtMs: NOW + 3_600_000 },
    ]);

  test("accepts a built state, rejects malformed shapes", () => {
    assert.equal(isQuotaIndicatorState(valid()), true);
    assert.equal(isQuotaIndicatorState({ ...valid(), v: 2 }), false);
    assert.equal(isQuotaIndicatorState({ ...valid(), thresholds: undefined }), false);
    assert.equal(isQuotaIndicatorState({ ...valid(), hardStaleMs: 1 }), false);
    assert.equal(isQuotaIndicatorState(null), false);
    assert.equal(isQuotaIndicatorState("state"), false);
  });

  test("expired required window at render makes the view partial, not known", () => {
    const s = {
      ...stateFrom([
        { key: "rolling", percent: 99, resetsAtMs: NOW + 1_000 },
        { key: "weekly", percent: 50, resetsAtMs: NOW + 3_600_000 },
      ]),
    };
    const view = indicatorView(s, NOW + 2_000);
    assert.equal(view.kind, "partial");
    assert.equal(view.tightestKey, "weekly");
  });

  test("rejects usable without reset, fresh_no_reset with reset, and extra fields", () => {
    const s = stateFrom([
      { key: "rolling", percent: 10, resetsAtMs: NOW + 60_000 },
      { key: "weekly", percent: 60, resetsAtMs: NOW + 3_600_000 },
    ]);
    const noReset: QuotaIndicatorState = {
      ...s,
      windows: s.windows.map((w) => {
        if (w.key !== "weekly") return w;
        return { key: w.key, state: w.state, ...(w.remainingBoundScaled !== undefined ? { remainingBoundScaled: w.remainingBoundScaled } : {}) };
      }),
    };
    assert.equal(isQuotaIndicatorState(noReset), false);
    const extra = { ...s, surprise: true } as unknown;
    assert.equal(isQuotaIndicatorState(extra), false);
  });

  test("rejects a bound on a blind window and a missing bound on a usable window", () => {
    const s = valid();
    const withBlindBound: QuotaIndicatorState = {
      ...s,
      windows: s.windows.map((w) => (w.key === "monthly" ? { ...w, remainingBoundScaled: "1000" } : w)),
    };
    assert.equal(isQuotaIndicatorState(withBlindBound), false);
    const missingBound: QuotaIndicatorState = {
      ...s,
      windows: s.windows.map((w) =>
        w.key === "weekly"
          ? { key: w.key, state: w.state, ...(w.resetsAtMs !== undefined ? { resetsAtMs: w.resetsAtMs } : {}) }
          : w,
      ),
    };
    assert.equal(isQuotaIndicatorState(missingBound), false);
  });
});
