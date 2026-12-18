// Plan pace and residual. Residual is observed | estimated | unknown
// and is never used as observed when it is not: provider /usage gives
// observed account-scope percents; locally computed shares are
// estimates whose device coverage is named explicitly.

import {
  planVersionCovers,
  windowInterval,
  type PlanVersion,
  type WindowInterval,
  type WindowSpec,
} from "../domain/plans.js";
import type { FlooredPercent, ProviderUsageSnapshot } from "./reconcile.js";
import { flooredPercentOf } from "./reconcile.js";
import type { Coverage } from "./reconcile.js";

export interface UsagePoint {
  readonly timestampMs: number;
  /** Quota share percent scaled by 1e6 consumed by this point. */
  readonly sharePercentScaled: bigint;
}

export interface WindowPace {
  readonly spec: WindowSpec;
  readonly interval: WindowInterval;
  readonly usedPercentScaled: bigint;
  /** Percent of this window's cap used, scaled by 1e6 (100% of cap = capPercent*1e6). */
  readonly capUsedPercentScaled: bigint;
  readonly minutesToReset: number;
  /** Estimated minutes until the cap is exhausted at the current pace, if pacing. */
  readonly minutesToExhaustionAtPace?: number;
}

export function windowPace(input: {
  readonly spec: WindowSpec;
  readonly atMs: number;
  readonly usage: readonly UsagePoint[];
  /** Explicit interval (e.g. all-history basis) instead of the spec grid. */
  readonly intervalOverride?: WindowInterval;
}): WindowPace {
  const interval = input.intervalOverride ?? windowInterval(input.spec, input.atMs);
  let used = 0n;
  for (const point of input.usage) {
    if (point.timestampMs >= interval.startMs && point.timestampMs < interval.endMs) {
      used += point.sharePercentScaled;
    }
  }
  const capScaled = BigInt(Math.round(input.spec.capPercent * 1_000_000));
  // Round UP: a positive usage never reads as 0% of the cap.
  const usedNumerator = used * 100_000_000n;
  const capUsed =
    capScaled === 0n || usedNumerator === 0n
      ? 0n
      : (usedNumerator + capScaled - 1n) / capScaled;
  const minutesToReset = Math.max(0, Math.round((interval.endMs - input.atMs) / 60_000));
  const elapsedMs = Math.max(1, input.atMs - interval.startMs);
  let minutesToExhaustionAtPace: number | undefined;
  if (used > 0n && used < capScaled) {
    // pace: share per minute over the elapsed part of the window
    const remaining = capScaled - used;
    const minutesElapsed = elapsedMs / 60_000;
    if (minutesElapsed > 0) {
      minutesToExhaustionAtPace = Math.round(
        (Number(remaining) / Number(used)) * minutesElapsed,
      );
    }
  }
  return {
    spec: input.spec,
    interval,
    usedPercentScaled: used,
    capUsedPercentScaled: capUsed,
    minutesToReset,
    ...(minutesToExhaustionAtPace !== undefined ? { minutesToExhaustionAtPace } : {}),
  };
}

export type Residual =
  | {
      readonly kind: "observed";
      /** Upper edge of the remaining bound (100% − floored percent);
       * retained for compatibility — read `floored` for the interval. */
      readonly remainingPercentScaled: bigint;
      /** The window this residual describes (labelled, never implied). */
      readonly windowKey: string;
      /** Floored provider percent with interval + remaining bound. */
      readonly floored: FlooredPercent;
      readonly resetsAtMs?: number;
      readonly coverage: Coverage;
      readonly observedAtMs: number;
    }
  | {
      readonly kind: "estimated";
      readonly remainingPercentScaled: bigint;
      readonly coverage: Coverage;
      readonly estimatedAtMs: number;
    }
  | { readonly kind: "unknown"; readonly coverage: Coverage };

const FULL_PERCENT_SCALED = 100_000_000n;

export function residualFromProvider(input: {
  readonly provider: ProviderUsageSnapshot;
  readonly windowKey: string;
  readonly coverage: Coverage;
}): Residual {
  const win = input.provider.windows.find((w) => w.key === input.windowKey);
  if (win === undefined) {
    return { kind: "unknown", coverage: input.coverage };
  }
  const floored = flooredPercentOf(win.percent);
  return {
    kind: "observed",
    remainingPercentScaled: floored.remainingBoundScaled,
    windowKey: win.key,
    floored,
    ...(win.resetsAtMs !== undefined ? { resetsAtMs: win.resetsAtMs } : {}),
    coverage: input.coverage,
    observedAtMs: input.provider.capturedAtMs,
  };
}

export function residualEstimated(input: {
  readonly computedUsedPercentScaled: bigint;
  readonly coverage: Coverage;
  readonly atMs: number;
}): Residual {
  const remaining = FULL_PERCENT_SCALED - input.computedUsedPercentScaled;
  return {
    kind: "estimated",
    remainingPercentScaled: remaining < 0n ? 0n : remaining,
    coverage: input.coverage,
    estimatedAtMs: input.atMs,
  };
}

export function tightestWindow(
  paces: readonly WindowPace[],
): WindowPace | undefined {
  let best: WindowPace | undefined;
  for (const pace of paces) {
    if (best === undefined || pace.capUsedPercentScaled > best.capUsedPercentScaled) {
      best = pace;
    }
  }
  return best;
}

export function planVersionFor(
  versions: readonly PlanVersion[],
  atMs: number,
): PlanVersion | undefined {
  let best: PlanVersion | undefined;
  for (const v of versions) {
    if (
      planVersionCovers(v, atMs) &&
      (best === undefined ||
        v.effectiveFromMs > best.effectiveFromMs ||
        (v.effectiveFromMs === best.effectiveFromMs && v.version > best.version))
    ) {
      best = v;
    }
  }
  return best;
}
