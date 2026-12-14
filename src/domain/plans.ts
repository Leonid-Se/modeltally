// Subscription plan entities and the generic UTC window model.
// Windows are intervals defined by (length, anchor, cap); calendar
// monthly windows are anchored on the provider billing reset.

import type { SubscriptionUsdMicros, AllowanceUnits } from "./money.js";
import type { EntityId } from "./identity.js";

export type PlanId = EntityId;
export type PlanVersionId = EntityId;

export interface WindowSpec {
  readonly key: string;
  /**
   * "fixed": grid of `lengthMs` intervals aligned to `anchorMs`.
   * "calendarMonthly": monthly intervals starting on anchor's day-of-month (UTC).
   */
  readonly kind: "fixed" | "calendarMonthly";
  readonly lengthMs?: number;
  readonly anchorMs: number;
  /** Share of the monthly allowance this window caps, in percent (0-100). */
  readonly capPercent: number;
}

export interface PlanVersion {
  readonly id: PlanVersionId;
  readonly version: number;
  /** Subscription price per month, native USD micros (never mixed with allowance). */
  readonly monthlyPriceUsdMicros: SubscriptionUsdMicros;
  readonly effectiveFromMs: number;
  readonly windows: readonly WindowSpec[];
  /** Provider plan tier key used for catalog denominators, e.g. Go "go" | "go-plus". */
  readonly tierKey: string;
}

export interface Plan {
  readonly id: PlanId;
  readonly providerId: string;
  readonly tierKey: string;
  readonly versions: readonly PlanVersion[];
}

export interface WindowInterval {
  readonly startMs: number;
  readonly endMs: number;
}

function assertWindowSpec(spec: WindowSpec): void {
  if (!Number.isFinite(spec.anchorMs)) {
    throw new RangeError("plans: anchorMs must be finite");
  }
  if (spec.kind === "fixed") {
    if (spec.lengthMs === undefined || !(spec.lengthMs > 0)) {
      throw new RangeError("plans: fixed window needs positive lengthMs");
    }
  }
  if (!(spec.capPercent > 0) || spec.capPercent > 100) {
    throw new RangeError("plans: capPercent must be in (0, 100]");
  }
}

function fixedInterval(spec: WindowSpec, atMs: number): WindowInterval {
  const length = spec.lengthMs as number;
  const offset = ((atMs - spec.anchorMs) % length + length) % length;
  const startMs = atMs - offset;
  return { startMs, endMs: startMs + length };
}

function calendarMonthlyInterval(spec: WindowSpec, atMs: number): WindowInterval {
  const anchor = new Date(spec.anchorMs);
  const day = anchor.getUTCDate();
  const at = new Date(atMs);
  const startOfMonthMs = (year: number, month: number, dayOfMonth: number) => {
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(
      year, month, Math.min(dayOfMonth, lastDay),
      anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds(),
    );
  };
  let startMs = startOfMonthMs(at.getUTCFullYear(), at.getUTCMonth(), day);
  if (atMs < startMs) {
    const prev = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1));
    startMs = startOfMonthMs(prev.getUTCFullYear(), prev.getUTCMonth(), day);
  }
  const startDate = new Date(startMs);
  const endMs = startOfMonthMs(
    startDate.getUTCFullYear(),
    startDate.getUTCMonth() + 1,
    day,
  );
  return { startMs, endMs };
}

/** UTC interval of `spec` containing `atMs`. */
export function windowInterval(spec: WindowSpec, atMs: number): WindowInterval {
  assertWindowSpec(spec);
  return spec.kind === "fixed"
    ? fixedInterval(spec, atMs)
    : calendarMonthlyInterval(spec, atMs);
}

/** Plan version effective at `atMs` (latest `effectiveFromMs <= atMs`), if any. */
export function planVersionAt(
  plan: Plan,
  atMs: number,
): PlanVersion | undefined {
  let best: PlanVersion | undefined;
  for (const version of plan.versions) {
    if (
      version.effectiveFromMs <= atMs &&
      (best === undefined ||
        version.effectiveFromMs > best.effectiveFromMs ||
        (version.effectiveFromMs === best.effectiveFromMs &&
          version.version > best.version))
    ) {
      best = version;
    }
  }
  return best;
}

/** Allowance cap of a window in native units, when the cap is a whole-unit value. */
export function windowCapAllowance(
  spec: WindowSpec,
  monthlyAllowance: AllowanceUnits,
): AllowanceUnits {
  // capPercent is a presentation-level number (e.g. 20), caps in whole
  // allowance units use exact integer math on percent*100.
  const scaled = BigInt(Math.round(spec.capPercent * 100));
  return ((monthlyAllowance * scaled) / 10_000n) as AllowanceUnits;
}
