// Pricing engine (algo v1). Pure: given canonical token counts, a
// catalog snapshot and the message timestamp, produce an immutable
// priced result or an explicit "unknown".
//
// Exactness: a line's exact value is
//   rateMicrosPerMillion * count * peakFactorScaled (x10,000)
// kept as one bigint with no division, so nothing is rounded per
// message. Denominators (1e6 tokens, 1e4 factor) apply only when a
// derived view presents micros/dollars/share.

import type { EntityId } from "../domain/identity.js";
import type { UnknownPriceReason } from "../domain/money.js";
import type { TokenCount, TokenKind } from "../domain/tokens.js";
import {
  resolveCatalogModel,
  snapshotInEffectAt,
  type CatalogModel,
  type CatalogSnapshot,
  type RateEntry,
} from "./catalog.js";
import { sourceKindForProvider } from "./policy.js";

/**
 * Generation stamp, NOT a schema version. Price rows are immutable
 * historical facts stamped with the algo/norm generation that
 * produced them: different tariff eras/providers may legitimately
 * carry different generations, facts display under their own
 * period's system, and generations are comparable. Bumping this
 * stamp appends new-generation rows; old rows are never deleted
 * or rewritten. (The storage schema itself has exactly one
 * current version — see SIDECAR_LAYOUT.)
 */
export const PRICE_GENERATION = "pricegen-policy2";

export interface PricedLine {
  readonly kind: TokenKind;
  readonly unit: TokenCount["unit"];
  readonly count: bigint;
  readonly rateUsdMicrosPerMillionTokens: bigint;
  readonly tierMinContextTokens: number;
  /** Peak/time multiplier x10,000 applied (10000 = none). */
  readonly factorScaled: number;
  /** rate * count * factorScaled, exact integer, no division applied. */
  readonly exactScaledUsd: bigint;
}

export type PriceResult =
  | {
      readonly status: "priced";
      /** Absent only for zero-usage messages priced before any snapshot. */
      readonly snapshotId?: EntityId;
      /** True when a snapshot fetched after the message priced it. */
      readonly retroactive?: boolean;
      readonly pricingBasis: PricingBasis;
      readonly lines: readonly PricedLine[];
      readonly exactScaledUsd: bigint;
    }
  | {
      readonly status: "unknown";
      readonly reason: UnknownPriceReason;
      readonly snapshotId?: EntityId;
    };

export type PricingBasis =
  | "at_time"
  | "retroactive_estimate"
  | "fallback_assumption"
  | "no_usage";

export interface PriceOptions {
  /** Reasoning tokens are priced at the output rate, per-provider policy. */
  readonly reasoningUsesOutputRate: boolean;
  /**
   * "in_effect" (default): last snapshot fetched no later than the
   * message. "latest": newest snapshot overall — a retroactive view
   * for bootstrap history, always flagged on the result.
   */
  readonly snapshotMode?: "in_effect" | "latest";
  /**
   * "pinned" (default): only the billing provider's own catalog source
   * may price the message; missing model/rate stays unknown.
   * "fallback_latest": any source may price it as a labelled
   * fallback_assumption estimate (never for quota share).
   */
  readonly sourceMode?: "pinned" | "fallback_latest";
  /** Apply catalog time multipliers (per-provider policy; default true). */
  readonly applyTimeMultipliers?: boolean;
  /** Catalog provider key to resolve against (defaults to providerId). */
  readonly catalogProviderId?: string;
  /** Context-size definition for tier selection (per-provider policy). */
  readonly contextTierDefinition?: string;
}

const WEEKDAY = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

function minutesOfDayUtc(atMs: number): number {
  const d = new Date(atMs);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function parseHhMm(value: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (match === null) return Number.NaN;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Product of all time multipliers plus the latest applicable date rule (x10,000 each). */
export function timeFactorScaledAt(model: CatalogModel, atMs: number): number {
  let factor = 10_000;
  // Date rules supersede, not accumulate: a later price change
  // replaces the earlier factor instead of multiplying onto it.
  let latestDateRule: { factorScaled: number; fromMs: number } | undefined;
  for (const rule of model.dateMultipliers ?? []) {
    if (atMs >= rule.fromMs && (latestDateRule === undefined || rule.fromMs > latestDateRule.fromMs)) {
      latestDateRule = rule;
    }
  }
  if (latestDateRule !== undefined) {
    factor = Math.round((factor / 10_000) * latestDateRule.factorScaled);
  }
  const dayIdx = new Date(atMs).getUTCDay();
  const day = WEEKDAY[dayIdx] as string;
  const prevDay = WEEKDAY[(dayIdx + 6) % 7] as string;
  const minutes = minutesOfDayUtc(atMs);
  for (const rule of model.timeMultipliers) {
    const days = rule.utcDays.map((d) => WEEKDAY[d]);
    const inWindow = rule.utcWindows.some((w) => {
      const start = parseHhMm(w.start);
      const end = parseHhMm(w.end);
      if (start <= end) {
        return days.includes(day as (typeof WEEKDAY)[number]) && minutes >= start && minutes < end;
      }
      // Windows crossing midnight (e.g. Mon 23:00–01:00) belong to the
      // START day: the post-midnight part applies on the NEXT day only
      // when the previous day is listed, never on the listed day's own
      // early morning (that spillover belongs to the previous day).
      return (
        (days.includes(day as (typeof WEEKDAY)[number]) && minutes >= start) ||
        (days.includes(prevDay as (typeof WEEKDAY)[number]) && minutes < end)
      );
    });
    if (inWindow) factor = Math.round((factor / 10_000) * rule.factorScaled);
  }
  return factor;
}

function contextTokensOf(
  counts: readonly TokenCount[],
  definition: string | undefined,
): bigint {
  const def = definition ?? "input+cache_read+cache_write";
  let total = 0n;
  for (const c of counts) {
    if (c.unit !== "tokens") continue;
    const counted =
      def === "input_only"
        ? c.kind === "input"
        : def === "input+cache_read+cache_write"
          ? c.kind === "input" || c.kind === "cache_read" || c.kind === "cache_write"
          : null;
    if (counted === null) {
      throw new RangeError(`pricing: unknown contextTierDefinition ${JSON.stringify(def)}`);
    }
    if (counted) total += c.count;
  }
  return total;
}

function pickRate(
  model: CatalogModel,
  kind: TokenKind,
  unit: TokenCount["unit"],
  contextTokens: bigint,
): RateEntry | undefined {
  let best: RateEntry | undefined;
  for (const rate of model.rates) {
    if (rate.kind !== kind || rate.unit !== unit) continue;
    if (BigInt(rate.tierMinContextTokens) > contextTokens) continue;
    if (best === undefined || rate.tierMinContextTokens > best.tierMinContextTokens) {
      best = rate;
    }
  }
  return best;
}

export function priceMessage(input: {
  readonly counts: readonly TokenCount[];
  readonly timestampMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly snapshots: readonly CatalogSnapshot[];
  readonly options: PriceOptions;
}): PriceResult {
  const positive = input.counts.filter((c) => c.count > 0n);
  if (positive.length === 0) {
    // Zero-usage provenance respects the same source pinning.
    const ownSource = sourceKindForProvider(input.providerId);
    const pool =
      input.options.sourceMode === "fallback_latest"
        ? input.snapshots
        : input.snapshots.filter((s) => s.sourceKind === ownSource);
    const snapshot = snapshotInEffectAt(pool, input.timestampMs);
    return {
      status: "priced",
      snapshotId: snapshot?.id as EntityId,
      pricingBasis: "no_usage",
      lines: [],
      exactScaledUsd: 0n,
    };
  }
  const latestMode = input.options.snapshotMode === "latest";
  const fallbackMode = input.options.sourceMode === "fallback_latest";
  // Snapshot selection is pinned to the billing provider's source
  // unless fallback was explicitly requested. Within each source the
  // NEWEST eligible snapshot is the one in effect: if it no longer
  // lists the model, the model is gone from that source — older
  // same-source snapshots are NOT consulted, so a removed model can
  // never be silently priced at_time from a stale snapshot. Fallback
  // mode may still resolve in other sources (labelled assumption);
  // a missing rate kind in the pinned catalog stays unknown instead
  // of borrowing another catalog.
  const eligibleAll = [...input.snapshots]
    .filter((s) => latestMode || s.fetchedAtMs <= input.timestampMs)
    .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs);
  const ownSource = sourceKindForProvider(input.providerId);
  const ownGroup = eligibleAll.filter((s) => s.sourceKind === ownSource);
  const otherGroup = eligibleAll.filter((s) => s.sourceKind !== ownSource);
  const eligible = fallbackMode ? [...ownGroup, ...otherGroup] : ownGroup;
  if (eligible.length === 0) {
    return { status: "unknown", reason: "before_first_snapshot" };
  }
  let snapshot: CatalogSnapshot | undefined;
  let model: ReturnType<typeof resolveCatalogModel>;
  const catalogProviderId = input.options.catalogProviderId ?? input.providerId;
  const otherSources = [...new Set(otherGroup.map((s) => s.sourceKind))];
  const groups = fallbackMode
    ? [ownGroup, ...otherSources.map((source) => otherGroup.filter((s) => s.sourceKind === source))]
    : [ownGroup];
  for (const group of groups) {
    const newest = group[0];
    if (newest === undefined) continue;
    const resolved = resolveCatalogModel(newest, catalogProviderId, input.modelId);
    if (resolved !== undefined) {
      snapshot = newest;
      model = resolved;
      break;
    }
  }
  if (snapshot === undefined || model === undefined) {
    const newest = eligible[0] as CatalogSnapshot;
    return { status: "unknown", reason: "unknown_model", snapshotId: newest.id };
  }
  const retroactive = snapshot.fetchedAtMs > input.timestampMs;
  // Basis describes provenance: a fallback *run* that resolved in the
  // pinned source is not a fallback assumption; only a cross-source
  // resolution is.
  const pricingBasis: PricingBasis =
    fallbackMode && snapshot.sourceKind !== ownSource
      ? "fallback_assumption"
      : retroactive
        ? "retroactive_estimate"
        : "at_time";
  const contextTokens = contextTokensOf(positive, input.options.contextTierDefinition);
  const factorScaled =
    input.options.applyTimeMultipliers === false
      ? 10_000
      : timeFactorScaledAt(model, input.timestampMs);
  const lines: PricedLine[] = [];
  let total = 0n;
  for (const count of positive) {
    let rate = pickRate(model, count.kind, count.unit, contextTokens);
    if (rate === undefined && count.kind === "reasoning" && input.options.reasoningUsesOutputRate) {
      rate = pickRate(model, "output", count.unit, contextTokens);
    }
    if (rate === undefined) {
      return { status: "unknown", reason: "unknown_token_semantics", snapshotId: snapshot.id };
    }
    const exact = rate.usdMicrosPerMillionTokens * count.count * BigInt(factorScaled);
    lines.push({
      kind: count.kind,
      unit: count.unit,
      count: count.count,
      rateUsdMicrosPerMillionTokens: rate.usdMicrosPerMillionTokens,
      tierMinContextTokens: rate.tierMinContextTokens,
      factorScaled,
      exactScaledUsd: exact,
    });
    total += exact;
  }
  return {
    status: "priced",
    snapshotId: snapshot.id,
    ...(retroactive ? { retroactive: true } : {}),
    pricingBasis,
    lines,
    exactScaledUsd: total,
  };
}

/**
 * Converts an exact scaled USD total to USD micros, half-even.
 * exactScaled = micros * 1e6(tokens) * 1e4(factor) / 1e6 / 1e4 -> micros
 * are exactScaled / 1e10; presentation rounding happens only here.
 */
export function exactScaledToUsdMicrosRounded(exactScaled: bigint): bigint {
  const divisor = 10_000_000_000n;
  const negative = exactScaled < 0n;
  const abs = negative ? -exactScaled : exactScaled;
  let quotient = abs / divisor;
  const remainder = abs % divisor;
  const twice = remainder * 2n;
  if (twice > divisor || (twice === divisor && quotient % 2n === 1n)) {
    quotient += 1n;
  }
  return negative && quotient !== 0n ? -quotient : quotient;
}

/**
 * Quota share in percent scaled by 1e6 (100% = 100_000_000), derived
 * view only: share = cost / monthly denominator. Half-even rounding.
 */
export function quotaSharePercentScaled(
  exactScaledUsd: bigint,
  denominatorUsdMicros: bigint,
): bigint {
  if (denominatorUsdMicros <= 0n) {
    throw new RangeError("pricing: denominator must be positive");
  }
  // shareScaled = exactScaled / 1e10 / denom * 1e8 = exactScaled / (denom * 100)
  const numerator = exactScaledUsd;
  const denominator = denominatorUsdMicros * 100n;
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  let quotient = absNum / denominator;
  const remainder = absNum % denominator;
  const twice = remainder * 2n;
  if (twice > denominator || (twice === denominator && quotient % 2n === 1n)) {
    quotient += 1n;
  }
  return negative && quotient !== 0n ? -quotient : quotient;
}
