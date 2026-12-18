// Subscription plan entities and the generic UTC window model.
// Windows are intervals defined by (length, anchor, cap); calendar
// monthly windows are anchored on the provider billing reset.

import type { SubscriptionUsdMicros } from "./money.js";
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

/**
 * Entitlement episode kind. A free period (trial/promo of a paid
 * subscription) is recorded as its own plan version with kind
 * "free_period" and price 0, so usage in that era can be compared
 * against the paid era without mixing the two money kinds.
 * Defaults to "subscription" for versions recorded before eras.
 */
export type EntitlementKind = "subscription" | "free_period";

export function planVersionKind(version: PlanVersion): EntitlementKind {
  return version.kind ?? "subscription";
}

export interface PlanVersion {
  readonly id: PlanVersionId;
  readonly version: number;
  /** Subscription price per month, native USD micros (never mixed with allowance). */
  readonly monthlyPriceUsdMicros: SubscriptionUsdMicros;
  /** Inclusive start of this episode (message time attributed to it). */
  readonly effectiveFromMs: number;
  /**
   * Exclusive end of this episode, when bounded (e.g. trial expiry).
   * Facts at/after the end are NOT attributed to this version — there
   * is an explicit unattributed gap until the next version starts.
   * Absent = open-ended (superseded only by a later version).
   */
  readonly effectiveToMs?: number;
  /** Episode kind; absent means "subscription" (pre-era rows). */
  readonly kind?: EntitlementKind;
  readonly windows: readonly WindowSpec[];
  /** Provider plan tier key used for catalog denominators, e.g. Go "go" | "go-plus". */
  readonly tierKey: string;
  /**
   * Operator-recorded monthly allowance denominators (USD micros) per
   * model for tiers the catalog does not publish (e.g. a trial tier).
   * When present for a model, this wins over the catalog denominator
   * for facts attributed to this version. Absent per model = catalog.
   */
  readonly denominatorsByModelUsdMicros?: Readonly<Record<string, bigint>>;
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

/**
 * Whether `version` covers instant `atMs`: started, and not yet ended
 * when an exclusive end is recorded. A bounded version with
 * effectiveToMs <= effectiveFromMs is corrupt data, not empty range.
 */
export function planVersionCovers(version: PlanVersion, atMs: number): boolean {
  if (
    version.effectiveToMs !== undefined &&
    version.effectiveToMs <= version.effectiveFromMs
  ) {
    throw new RangeError(
      "plans: effectiveToMs must be after effectiveFromMs",
    );
  }
  return (
    version.effectiveFromMs <= atMs &&
    (version.effectiveToMs === undefined || atMs < version.effectiveToMs)
  );
}

/** Plan version effective at `atMs` (latest `effectiveFromMs <= atMs` covering it), if any. */
export function planVersionAt(
  plan: Plan,
  atMs: number,
): PlanVersion | undefined {
  let best: PlanVersion | undefined;
  for (const version of plan.versions) {
    if (
      planVersionCovers(version, atMs) &&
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

/**
 * Deterministic winner across plans (e.g. several tiers effective at the
 * same instant): latest start, then higher version number, then tier
 * key, then plan id. Never "whichever plan happened to be first".
 */
export function latestPlanVersionAt(
  plans: readonly Plan[],
  atMs: number,
): { readonly plan: Plan; readonly version: PlanVersion } | undefined {
  const rank = (version: PlanVersion): readonly [number, number, string] =>
    [version.effectiveFromMs, version.version, version.tierKey];
  let best: { plan: Plan; version: PlanVersion } | undefined;
  for (const plan of plans) {
    const version = planVersionAt(plan, atMs);
    if (version === undefined) continue;
    if (best === undefined) {
      best = { plan, version };
      continue;
    }
    const a = rank(version);
    const b = rank(best.version);
    const order =
      a[0] !== b[0] ? a[0] - b[0]
        : a[1] !== b[1] ? a[1] - b[1]
          : a[2] !== b[2] ? (a[2] < b[2] ? -1 : 1)
            : plan.id < best.plan.id ? -1 : plan.id > best.plan.id ? 1 : 0;
    if (order > 0) best = { plan, version };
  }
  return best;
}

