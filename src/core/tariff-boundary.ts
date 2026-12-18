// Conservative boundary selection. Inputs are already attributed to
// one verified change and scope by the caller; a timestamp alone is
// never evidence of a rate or causation.

export type BoundaryResult =
  | { readonly status: "resolved"; readonly atMs: number; readonly method: "official" | "event" | "launch" | "midpoint" }
  | { readonly status: "resolved"; readonly date: string; readonly precision: "date"; readonly method: "official" }
  | { readonly status: "unknown"; readonly reason: string };

export interface BoundaryInputs {
  readonly observedBeforeMs?: number;
  readonly observedAfterMs?: number;
  /** Exact timestamps only; date-only claims must not be inserted here. */
  readonly officialExactMs?: readonly number[];
  /** Calendar dates, not instants; timezone is not inferred. */
  readonly officialDates?: readonly string[];
  /** Events that establish the exact boundary, not merely state by this time. */
  readonly exactEventBoundaryMs?: readonly number[];
  readonly launch?: { readonly atMs: number; readonly covered: boolean; readonly refreshConfirmed: boolean };
  readonly modelUsedInInterval: boolean;
  readonly hiddenChangesPossible: boolean;
  readonly clockReliable: boolean;
  /** False when the caller cannot attribute the bracket to one change. */
  readonly allowMidpoint?: boolean;
}

export function resolveTariffBoundary(input: BoundaryInputs): BoundaryResult {
  const before = input.observedBeforeMs;
  const after = input.observedAfterMs;
  const timestamps = [
    before, after, input.launch?.atMs,
    ...(input.officialExactMs ?? []), ...(input.exactEventBoundaryMs ?? []),
  ].filter((value): value is number => value !== undefined);
  if (timestamps.some((value) => !Number.isSafeInteger(value) || value < 0)) {
    return { status: "unknown", reason: "invalid_time" };
  }
  if (!input.clockReliable || (before !== undefined && after !== undefined && before >= after)) {
    return { status: "unknown", reason: "clock_or_interval" };
  }
  if (input.hiddenChangesPossible) return { status: "unknown", reason: "hidden_changes" };
  const chooseExact = (values: readonly number[] | undefined, method: "official" | "event"): BoundaryResult | undefined => {
    if (values === undefined || values.length === 0) return undefined;
    const distinct = [...new Set(values)];
    if (distinct.length !== 1) return { status: "unknown", reason: "conflicting_evidence" };
    const atMs = distinct[0] as number;
    if ((before !== undefined && atMs <= before) || (after !== undefined && atMs > after)) {
      return { status: "unknown", reason: "evidence_outside_interval" };
    }
    return { status: "resolved", atMs, method };
  };
  const official = chooseExact(input.officialExactMs, "official");
  const dates = [...new Set(input.officialDates ?? [])];
  if (dates.length > 0) {
    if (dates.length !== 1 || official !== undefined) return { status: "unknown", reason: "conflicting_evidence" };
    const date = dates[0]!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ||
        new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
      return { status: "unknown", reason: "invalid_time" };
    }
    // No timezone accompanies the claim. Cover all civil offsets from
    // UTC+14 through UTC-12 without asserting a transition instant.
    const start = Date.parse(`${date}T00:00:00Z`) - 14 * 3_600_000;
    const end = Date.parse(`${date}T00:00:00Z`) + 36 * 3_600_000;
    if ((before !== undefined && before >= end) || (after !== undefined && after < start)) {
      return { status: "unknown", reason: "evidence_outside_interval" };
    }
    return { status: "resolved", date, precision: "date", method: "official" };
  }
  if (official !== undefined) return official;
  const event = chooseExact(input.exactEventBoundaryMs, "event");
  if (event !== undefined) return event;
  const launch = input.launch;
  if (launch?.covered === true && launch.refreshConfirmed &&
      (before === undefined || launch.atMs > before) &&
      (after === undefined || launch.atMs <= after)) {
    return { status: "resolved", atMs: launch.atMs, method: "launch" };
  }
  if (input.allowMidpoint === false || before === undefined || after === undefined || !input.modelUsedInInterval) {
    return { status: "unknown", reason: "insufficient_evidence" };
  }
  // BigInt avoids overflow when both endpoints are individually safe integers.
  const midpoint = (BigInt(before) + BigInt(after)) / 2n;
  return { status: "resolved", atMs: Number(midpoint), method: "midpoint" };
}

export function isNewTariffEffective(callTimeMs: number, launchMs: number, boundaryMs: number): boolean {
  if (![callTimeMs, launchMs, boundaryMs].every(Number.isSafeInteger)) {
    throw new RangeError("tariff boundary: invalid timestamp");
  }
  return callTimeMs >= Math.max(launchMs, boundaryMs);
}
