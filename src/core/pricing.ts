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
import {
  listPriceUsdMicrosPerMillionTokens,
  type UnknownPriceReason,
} from "../domain/money.js";
import {
  TOKEN_KINDS,
  TOKEN_UNITS,
  type TokenCount,
  type TokenKind,
  type TokenUnit,
} from "../domain/tokens.js";
import {
  resolveCatalogModel,
  snapshotInEffectAt,
  type CatalogModel,
  type CatalogSnapshot,
  type RateEntry,
  type TimeMultiplierRule,
} from "./catalog.js";
import { sourceKindForProvider, type PolicyStatus } from "./policy.js";
import type { RuleAssertionInput } from "./observations.js";
import {
  combineScaledFactors,
  resolveTariffRuleFactorAt,
  type TariffRateOverride,
} from "./tariff-rules.js";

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
/**
 * Partial-capable generation: rows of this generation may be partial
 * (known lines priced, unknown lines listed explicitly). All earlier
 * generations are full-only by construction. See PRICE_GENERATION
 * history note above; this is a generation stamp, not layout.
 */
export const PRICE_GENERATION = "pricegen-policy3-rules1";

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
  /** Kind whose rate was actually used; defaults to `kind` when absent
   * (legacy rows). Differs only for reasoning priced via output. */
  readonly rateKind?: TokenKind;
  /** Policy status at pricing time; present only for reasoning priced
   * via the output fallback. */
  readonly reasoningStatus?: PolicyStatus;
  /** Dated rule assertion(s) whose multiplier produced factorScaled. */
  readonly ruleAssertionId?: string;
  /** Dated rule assertion that supplied this line's exact rate. */
  readonly rateRuleAssertionId?: string;
}

/** One token kind (positive count) that could not be priced. */
export interface UnknownTokenLine {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  readonly count: bigint;
  readonly reason: UnknownPriceReason;
  /** Reasoning only: "output" when the output-rate fallback was tried
   * and also missing, null when policy forbids the fallback. */
  readonly triedRateKind?: TokenKind | null;
  /** Reasoning only: policy status at pricing time. */
  readonly reasoningStatus?: PolicyStatus;
}

export type PriceResult =
  | {
      readonly status: "priced";
      readonly completeness: "full";
      /** Absent only for zero-usage messages priced before any snapshot. */
      readonly snapshotId?: EntityId;
      /** True when a snapshot fetched after the message priced it. */
      readonly retroactive?: boolean;
      readonly pricingBasis: PricingBasis;
      readonly lines: readonly PricedLine[];
      readonly unknownLines: readonly [];
      readonly exactScaledUsd: bigint;
    }
  | {
      /** Some kinds priced from the pinned snapshot/model, others not.
       * `knownExactScaledUsd` is the known-lines sum only — never a
       * message total, never quota-bearing. */
      readonly status: "partial";
      readonly completeness: "partial";
      readonly snapshotId: EntityId;
      readonly retroactive?: boolean;
      readonly pricingBasis: PricingBasis;
      readonly lines: readonly PricedLine[];
      readonly unknownLines: readonly UnknownTokenLine[];
      readonly knownExactScaledUsd: bigint;
    }
  | {
      readonly status: "unknown";
      readonly reason: UnknownPriceReason;
      readonly snapshotId?: EntityId;
      readonly pricingBasis?: PricingBasis;
    };

export type PricingBasis =
  | "at_time"
  | "retroactive_estimate"
  | "fallback_assumption"
  | "no_usage";

export interface PriceOptions {
  /** Reasoning tokens are priced at the output rate, per-provider policy. */
  readonly reasoningUsesOutputRate: boolean;
  /** Provider policy status for reasoning (recorded on lines priced via
   * the output fallback, and on unknown reasoning lines). */
  readonly reasoningStatus?: PolicyStatus;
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
  /** Dated multiplier rule assertions retained in the sidecar. */
  readonly ruleAssertions?: readonly RuleAssertionInput[];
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

function timeRuleAppliesAt(rule: TimeMultiplierRule, atMs: number): boolean {
  const dayIdx = new Date(atMs).getUTCDay();
  const day = WEEKDAY[dayIdx] as string;
  const prevDay = WEEKDAY[(dayIdx + 6) % 7] as string;
  const minutes = minutesOfDayUtc(atMs);
  const days = rule.utcDays.map((d) => WEEKDAY[d]);
  return rule.utcWindows.some((w) => {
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
}

/**
 * Latest applicable date rule, "conflict" when two rules share the same
 * start with different factors (never resolved by array order), or
 * undefined when none applies.
 */
function latestDateRuleAt(
  model: CatalogModel,
  atMs: number,
): { factorScaled: number; fromMs: number } | "conflict" | undefined {
  let best: { factorScaled: number; fromMs: number } | undefined;
  for (const rule of model.dateMultipliers ?? []) {
    if (atMs < rule.fromMs) continue;
    if (best === undefined || rule.fromMs > best.fromMs) {
      best = rule;
    } else if (rule.fromMs === best.fromMs && rule.factorScaled !== best.factorScaled) {
      return "conflict";
    }
  }
  return best;
}

/**
 * True only when a published rule with factorScaled === 0 applies at
 * `atMs` (latest applicable date rule, or any applicable time rule).
 * A computed product of positive factors can round to 0 in scaled
 * arithmetic; that rounding is not evidence of an explicit free rule.
 * A conflicting date-rule pair is not free: pricing is unknown there.
 */
export function hasExplicitZeroFactorAt(model: CatalogModel, atMs: number): boolean {
  const latestDateRule = latestDateRuleAt(model, atMs);
  if (latestDateRule === "conflict") return false;
  if (latestDateRule !== undefined && latestDateRule.factorScaled === 0) return true;
  return model.timeMultipliers.some(
    (rule) => rule.factorScaled === 0 && timeRuleAppliesAt(rule, atMs),
  );
}

/** Product of applicable multipliers, rounded once at x10,000 precision.
 * A positive product that cannot be represented is unknown, never zero. */
export function timeFactorScaledAt(model: CatalogModel, atMs: number): number | undefined {
  // Date rules supersede, not accumulate: a later price change
  // replaces the earlier factor instead of multiplying onto it.
  const latestDateRule = latestDateRuleAt(model, atMs);
  if (latestDateRule === "conflict") return undefined;
  const factors: number[] = [];
  if (latestDateRule !== undefined) factors.push(latestDateRule.factorScaled);
  for (const rule of model.timeMultipliers) {
    if (timeRuleAppliesAt(rule, atMs)) factors.push(rule.factorScaled);
  }
  if (factors.length > 1024 || factors.some((factor) => !Number.isSafeInteger(factor) || factor < 0)) {
    return undefined;
  }
  if (factors.includes(0)) return 0;
  let numerator = 10_000n;
  let denominator = 1n;
  for (const factor of factors) {
    numerator *= BigInt(factor);
    denominator *= 10_000n;
  }
  const rounded = (numerator + denominator / 2n) / denominator;
  if (rounded === 0n || rounded > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(rounded);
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
    // Phase ii: only token-denominated rates have an established
    // per-million denominator. Non-token catalog rates (character,
    // minute, second, image) are preserved in storage/export with
    // their unit, but the payload alone does not prove their
    // denominator, so they never price here (Phase iii descriptors).
    if (rate.unit !== "tokens") continue;
    if (rate.kind !== kind || rate.unit !== unit) continue;
    if (BigInt(rate.tierMinContextTokens) > contextTokens) continue;
    if (best === undefined || rate.tierMinContextTokens > best.tierMinContextTokens) {
      best = rate;
    }
  }
  return best;
}

/** Highest applicable tier wins; equal tiers resolve by rule ID. */
function pickRateOverride(
  overrides: readonly TariffRateOverride[] | undefined,
  kind: TokenKind,
  unit: TokenCount["unit"],
  contextTokens: bigint,
): TariffRateOverride | undefined {
  let best: TariffRateOverride | undefined;
  for (const override of overrides ?? []) {
    if (override.kind !== kind || override.unit !== unit) continue;
    if (BigInt(override.tierMinContextTokens) > contextTokens) continue;
    if (best === undefined ||
        override.tierMinContextTokens > best.tierMinContextTokens ||
        (override.tierMinContextTokens === best.tierMinContextTokens && override.ruleId < best.ruleId)) {
      best = override;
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
      completeness: "full",
      snapshotId: snapshot?.id as EntityId,
      pricingBasis: "no_usage",
      lines: [],
      unknownLines: [],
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
    // Newest first; equal fetch times resolve by id (higher first), never
    // by the order the caller happened to pass snapshots in.
    .sort((a, b) =>
      b.fetchedAtMs - a.fetchedAtMs ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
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
  if (model.multiplierUnknown === true) {
    // A published multiplier was unrepresentable: no dated rule or rate
    // override may turn the withheld price into a known one.
    return { status: "unknown", reason: "unknown_token_semantics", snapshotId: snapshot.id, pricingBasis };
  }
  const contextTokens = contextTokensOf(positive, input.options.contextTierDefinition);
  const catalogFactorScaled =
    input.options.applyTimeMultipliers === false
      ? 10_000
      : timeFactorScaledAt(model, input.timestampMs);
  if (catalogFactorScaled === undefined) {
    return { status: "unknown", reason: "unknown_token_semantics", snapshotId: snapshot.id, pricingBasis };
  }
  let factorScaled = catalogFactorScaled;
  let ruleAssertionId: string | undefined;
  let rateOverrides: readonly TariffRateOverride[] | undefined;
  if (input.options.ruleAssertions !== undefined && input.options.ruleAssertions.length > 0) {
    const rule = resolveTariffRuleFactorAt({
      rules: input.options.ruleAssertions,
      atMs: input.timestampMs,
      providerId: input.providerId,
      modelId: input.modelId,
      sourceKind: snapshot.sourceKind,
      predicateInputs: {
        ...(contextTokens <= BigInt(Number.MAX_SAFE_INTEGER)
          ? { contextTokens: Number(contextTokens) }
          : {}),
      },
    });
    if (rule.status === "unknown") {
      return { status: "unknown", reason: "unknown_tariff_rule", snapshotId: snapshot.id, pricingBasis };
    }
    if (rule.status === "resolved") {
      const combined = combineScaledFactors(factorScaled, rule.factorScaled);
      if (combined === undefined) {
        return { status: "unknown", reason: "unknown_tariff_rule", snapshotId: snapshot.id, pricingBasis };
      }
      factorScaled = combined;
      if (rule.factorRuleId !== undefined) ruleAssertionId = rule.factorRuleId;
      rateOverrides = rule.rateOverrides;
    }
  }
  const lines: PricedLine[] = [];
  const unknownByKey = new Map<string, UnknownTokenLine>();
  let total = 0n;
  for (const count of positive) {
    let rate = pickRate(model, count.kind, count.unit, contextTokens);
    let rateKind: TokenKind = count.kind;
    let viaOutputFallback = false;
    // A dated rate override is an explicit exact assertion for this
    // dimension: it prices even when the catalog has no rate (this is
    // how a non-token unit gets a proven per-million denominator).
    let override = pickRateOverride(rateOverrides, count.kind, count.unit, contextTokens);
    // The output fallback applies only when the reasoning dimension has
    // neither a catalog rate nor an explicit override: an explicit
    // reasoning assertion is never replaced by the output rate.
    if (rate === undefined && override === undefined &&
        count.kind === "reasoning" && input.options.reasoningUsesOutputRate) {
      rate = pickRate(model, "output", count.unit, contextTokens);
      override = pickRateOverride(rateOverrides, "output", count.unit, contextTokens);
      if (rate !== undefined || override !== undefined) {
        rateKind = "output";
        viaOutputFallback = true;
      }
    }
    let rateRuleAssertionId: string | undefined;
    // Same tier ladder as the catalog: a more specific catalog tier is
    // not overridden by a less specific rule, and an equal tier prefers
    // the explicit dated assertion.
    if (
      override !== undefined &&
      (rate === undefined || override.tierMinContextTokens >= rate.tierMinContextTokens)
    ) {
      rate = {
        kind: override.kind,
        unit: override.unit,
        usdMicrosPerMillionTokens: listPriceUsdMicrosPerMillionTokens(
          BigInt(override.usdMicrosPerMillionTokens),
        ),
        tierMinContextTokens: override.tierMinContextTokens,
      };
      rateRuleAssertionId = override.ruleId;
    }
    if (rate === undefined) {
      // Partial pricing: record this (kind, unit) as unknown and keep
      // pricing the remaining kinds from the same pinned model.
      // Never borrow a rate from another snapshot/source (§8.4).
      const key = `${count.kind}\u0000${count.unit}`;
      const existing = unknownByKey.get(key);
      const base: UnknownTokenLine = {
        kind: count.kind,
        unit: count.unit,
        count: count.count,
        reason: "unknown_token_semantics",
        ...(count.kind === "reasoning"
          ? {
              triedRateKind: input.options.reasoningUsesOutputRate ? ("output" as const) : null,
              ...(input.options.reasoningStatus !== undefined
                ? { reasoningStatus: input.options.reasoningStatus }
                : {}),
            }
          : {}),
      };
      unknownByKey.set(key, existing === undefined ? base : { ...existing, count: existing.count + count.count });
      continue;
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
      rateKind,
      ...(viaOutputFallback && input.options.reasoningStatus !== undefined
        ? { reasoningStatus: input.options.reasoningStatus }
        : {}),
      ...(ruleAssertionId !== undefined ? { ruleAssertionId } : {}),
      ...(rateRuleAssertionId !== undefined ? { rateRuleAssertionId } : {}),
    });
    total += exact;
  }
  const unknownLines = [...unknownByKey.values()];
  if (unknownLines.length > 0 && lines.length === 0) {
    // All kinds unknown: a zero known sum must never read as a price.
    return { status: "unknown", reason: "unknown_token_semantics", snapshotId: snapshot.id, pricingBasis };
  }
  if (unknownLines.length > 0) {
    return {
      status: "partial",
      completeness: "partial",
      snapshotId: snapshot.id,
      ...(retroactive ? { retroactive: true } : {}),
      pricingBasis,
      lines,
      unknownLines,
      knownExactScaledUsd: total,
    };
  }
  return {
    status: "priced",
    completeness: "full",
    snapshotId: snapshot.id,
    ...(retroactive ? { retroactive: true } : {}),
    pricingBasis,
    lines,
    unknownLines: [],
    exactScaledUsd: total,
  };
}

/** Canonical lines_json writer for msg_cost rows (deterministic key
 * order; bigint fields as decimal strings). */
export function serializeCostLines(input: {
  readonly retroactive?: boolean;
  readonly completeness: "full" | "partial";
  readonly lines: readonly PricedLine[];
  readonly unknownLines: readonly UnknownTokenLine[];
}): string {
  return JSON.stringify(
    {
      retroactive: input.retroactive ?? false,
      completeness: input.completeness,
      lines: input.lines,
      unknownLines: input.unknownLines,
    },
    (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
  );
}

export interface ParsedCostLines {
  readonly completeness: "full" | "partial";
  readonly lines: readonly PricedLine[];
  readonly unknownLines: readonly UnknownTokenLine[];
  readonly retroactive: boolean;
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function linesJsonError(message: string): Error {
  return new Error(`pricing: lines_json ${message}`);
}

function parseDecimalField(value: unknown, field: string): bigint {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw linesJsonError(`field ${field} must be a non-negative integer decimal`);
}

function parseIntField(value: unknown, field: string, min: number): number {
  // Safe-integer bound: JSON numbers beyond 2^53-1 are already rounded
  // by JSON.parse and must never be silently accepted (Luna finding 2).
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= min) return value;
  throw linesJsonError(`field ${field} must be a safe integer >= ${min}`);
}

function parseKindField(value: unknown, field: string): TokenKind {
  if (typeof value === "string" && (TOKEN_KINDS as readonly string[]).includes(value)) {
    return value as TokenKind;
  }
  throw linesJsonError(`field ${field} is not a known token kind`);
}

function parseUnitField(value: unknown, field: string): TokenUnit {
  if (typeof value === "string" && (TOKEN_UNITS as readonly string[]).includes(value)) {
    return value as TokenUnit;
  }
  throw linesJsonError(`field ${field} is not a known token unit`);
}

function parseReasoningStatusField(value: unknown, field: string): PolicyStatus {
  if (value === "confirmed" || value === "assumed" || value === "unconfirmed") return value;
  throw linesJsonError(`field ${field} is not a policy status`);
}

function parsePricedLineRecord(value: unknown, index: number): PricedLine {
  if (!isRecordValue(value)) throw linesJsonError(`lines[${index}] is not an object`);
  const kind = parseKindField(value["kind"], `lines[${index}].kind`);
  const unit = parseUnitField(value["unit"], `lines[${index}].unit`);
  const count = parseDecimalField(value["count"], `lines[${index}].count`);
  const rate = parseDecimalField(
    value["rateUsdMicrosPerMillionTokens"],
    `lines[${index}].rateUsdMicrosPerMillionTokens`,
  );
  const exact = parseDecimalField(value["exactScaledUsd"], `lines[${index}].exactScaledUsd`);
  const tierMinContextTokens = parseIntField(
    value["tierMinContextTokens"],
    `lines[${index}].tierMinContextTokens`,
    0,
  );
  const factorScaled = parseIntField(value["factorScaled"], `lines[${index}].factorScaled`, 0);
  if (rate * count * BigInt(factorScaled) !== exact) {
    throw linesJsonError(`lines[${index}] exactScaledUsd does not equal rate*count*factor`);
  }
  const rateKindRaw = value["rateKind"];
  const reasoningStatusRaw = value["reasoningStatus"];
  const ruleAssertionIdRaw = value["ruleAssertionId"];
  const rateRuleAssertionIdRaw = value["rateRuleAssertionId"];
  for (const [field, raw] of [["ruleAssertionId", ruleAssertionIdRaw], ["rateRuleAssertionId", rateRuleAssertionIdRaw]] as const) {
    if (
      raw !== undefined &&
      (typeof raw !== "string" || raw.length === 0 || raw.length > 4096)
    ) {
      throw linesJsonError(`lines[${index}].${field} must be a bounded non-empty string`);
    }
  }
  const parsedRateKind = rateKindRaw !== undefined
    ? parseKindField(rateKindRaw, `lines[${index}].rateKind`)
    : kind;
  // Provenance contract (Luna/Savant): a different rateKind is valid
  // only for reasoning priced via output, and reasoningStatus may
  // appear only on exactly those lines.
  if (parsedRateKind !== kind && !(kind === "reasoning" && parsedRateKind === "output")) {
    throw linesJsonError(`lines[${index}] rateKind ${parsedRateKind} contradicts kind ${kind}`);
  }
  if (reasoningStatusRaw !== undefined && !(kind === "reasoning" && parsedRateKind === "output")) {
    throw linesJsonError(`lines[${index}] reasoningStatus only allowed on reasoning priced via output`);
  }
  return {
    kind,
    unit,
    count,
    rateUsdMicrosPerMillionTokens: rate,
    tierMinContextTokens,
    factorScaled,
    exactScaledUsd: exact,
    ...(rateKindRaw !== undefined ? { rateKind: parseKindField(rateKindRaw, `lines[${index}].rateKind`) } : {}),
    ...(reasoningStatusRaw !== undefined
      ? { reasoningStatus: parseReasoningStatusField(reasoningStatusRaw, `lines[${index}].reasoningStatus`) }
      : {}),
    ...(ruleAssertionIdRaw !== undefined ? { ruleAssertionId: String(ruleAssertionIdRaw) } : {}),
    ...(rateRuleAssertionIdRaw !== undefined ? { rateRuleAssertionId: String(rateRuleAssertionIdRaw) } : {}),
  };
}

function parseUnknownLineRecord(value: unknown, index: number): UnknownTokenLine {
  if (!isRecordValue(value)) throw linesJsonError(`unknownLines[${index}] is not an object`);
  const kind = parseKindField(value["kind"], `unknownLines[${index}].kind`);
  const unit = parseUnitField(value["unit"], `unknownLines[${index}].unit`);
  const count = parseDecimalField(value["count"], `unknownLines[${index}].count`);
  if (count <= 0n) throw linesJsonError(`unknownLines[${index}].count must be positive`);
  if (value["reason"] !== "unknown_token_semantics") {
    throw linesJsonError(`unknownLines[${index}].reason must be unknown_token_semantics`);
  }
  const triedRaw = value["triedRateKind"];
  const statusRaw = value["reasoningStatus"];
  // Provenance contract: triedRateKind/reasoningStatus exist only on
  // reasoning unknowns, and a reasoning unknown can only have tried
  // the output rate (or null when policy forbids the fallback).
  if (kind !== "reasoning" && (triedRaw !== undefined || statusRaw !== undefined)) {
    throw linesJsonError(`unknownLines[${index}] reasoning provenance on non-reasoning kind ${kind}`);
  }
  if (kind === "reasoning" && triedRaw !== undefined && triedRaw !== null && triedRaw !== "output") {
    throw linesJsonError(`unknownLines[${index}] triedRateKind must be "output" or null for reasoning`);
  }
  return {
    kind,
    unit,
    count,
    reason: "unknown_token_semantics",
    ...(triedRaw !== undefined
      ? { triedRateKind: triedRaw === null ? null : parseKindField(triedRaw, `unknownLines[${index}].triedRateKind`) }
      : {}),
    ...(statusRaw !== undefined
      ? { reasoningStatus: parseReasoningStatusField(statusRaw, `unknownLines[${index}].reasoningStatus`) }
      : {}),
  };
}

/**
 * Parses msg_cost.lines_json. Strictness is keyed to the partial-capable
 * generation (docs/research/partial-pricing.md §4.1): rows of the
 * current PRICE_GENERATION must carry explicit completeness, and any
 * row carrying the field is fully validated. Pre-partial legacy rows
 * without the field are opaque full rows — their JSON is not trusted
 * or required to parse. NULL/empty text reads as full only for
 * pre-partial (legacy) generations; for the partial-capable
 * generation it is an explicit error (rows must carry lines_json).
 */
export function parseCostLinesJson(
  text: string | null | undefined,
  opts?: {
    readonly algoVersion?: string;
    readonly expectedExactScaledUsd?: bigint;
  },
): ParsedCostLines {
  const isCurrent = opts?.algoVersion !== undefined && opts.algoVersion === PRICE_GENERATION;
  const full: ParsedCostLines = { completeness: "full", lines: [], unknownLines: [], retroactive: false };
  if (text === null || text === undefined || text === "") {
    if (isCurrent) {
      throw linesJsonError(`missing lines_json for partial-capable generation ${String(opts?.algoVersion)}`);
    }
    return full;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (isCurrent) throw linesJsonError(`malformed JSON for generation ${String(opts?.algoVersion)}`);
    return full;
  }
  if (!isRecordValue(parsed)) {
    if (isCurrent) throw linesJsonError(`not an object for generation ${String(opts?.algoVersion)}`);
    return full;
  }
  if (!("completeness" in parsed)) {
    if (isCurrent) throw linesJsonError(`missing completeness for generation ${String(opts?.algoVersion)}`);
    // Legacy opaque full row: best-effort lines for audit consumers.
    const legacyLines: PricedLine[] = [];
    if (Array.isArray(parsed["lines"])) {
      for (let i = 0; i < parsed["lines"].length; i++) {
        try {
          legacyLines.push(parsePricedLineRecord(parsed["lines"][i], i));
        } catch {
          // Opaque legacy payload: skip unparseable entries.
        }
      }
    }
    return {
      completeness: "full",
      lines: legacyLines,
      unknownLines: [],
      retroactive: parsed["retroactive"] === true,
    };
  }
  const completeness = parsed["completeness"];
  if (completeness !== "full" && completeness !== "partial") {
    throw linesJsonError(`completeness must be "full" or "partial"`);
  }
  if (parsed["retroactive"] !== undefined && typeof parsed["retroactive"] !== "boolean") {
    throw linesJsonError(`retroactive must be boolean`);
  }
  if (!Array.isArray(parsed["lines"])) throw linesJsonError(`lines must be an array`);
  if (!Array.isArray(parsed["unknownLines"])) throw linesJsonError(`unknownLines must be an array`);
  const lines = parsed["lines"].map((v, i) => parsePricedLineRecord(v, i));
  const unknownLines = parsed["unknownLines"].map((v, i) => parseUnknownLineRecord(v, i));
  if (completeness === "full" && unknownLines.length > 0) {
    throw linesJsonError(`completeness "full" with non-empty unknownLines`);
  }
  if (completeness === "partial" && unknownLines.length === 0) {
    throw linesJsonError(`completeness "partial" with empty unknownLines`);
  }
  if (completeness === "partial" && lines.length === 0) {
    throw linesJsonError(`completeness "partial" with no known lines`);
  }
  const knownKeys = new Set(lines.map((l) => `${l.kind}\u0000${l.unit}`));
  const unknownKeys = new Set<string>();
  for (const u of unknownLines) {
    const key = `${u.kind}\u0000${u.unit}`;
    if (unknownKeys.has(key)) throw linesJsonError(`duplicate unknownLines entry ${u.kind}:${u.unit}`);
    unknownKeys.add(key);
    if (knownKeys.has(key)) throw linesJsonError(`kind/unit ${u.kind}:${u.unit} both known and unknown`);
  }
  if (opts?.expectedExactScaledUsd !== undefined) {
    let sum = 0n;
    for (const l of lines) sum += l.exactScaledUsd;
    if (sum !== opts.expectedExactScaledUsd) {
      throw linesJsonError(`known lines sum ${sum} != exact_scaled_usd ${opts.expectedExactScaledUsd}`);
    }
  }
  return {
    completeness,
    lines,
    unknownLines,
    retroactive: parsed["retroactive"] === true,
  };
}

export interface UnknownTokenSummary {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  readonly reason: UnknownPriceReason;
  readonly count: bigint;
  readonly facts: number;
}

/** Aggregates unknown token lines across facts, per (kind, unit, reason).
 * Counts stay unit-segregated; `facts` counts contributing facts once
 * per key. Deterministically sorted. */
export function summarizeUnknownLines(
  facts: Iterable<{ readonly unknownLines?: readonly UnknownTokenLine[] }>,
): UnknownTokenSummary[] {
  const byKey = new Map<
    string,
    { kind: TokenKind; unit: TokenUnit; reason: UnknownPriceReason; count: bigint; facts: number }
  >();
  for (const fact of facts) {
    const seenInFact = new Set<string>();
    for (const u of fact.unknownLines ?? []) {
      const key = `${u.kind}\u0000${u.unit}\u0000${u.reason}`;
      const cur = byKey.get(key) ?? { kind: u.kind, unit: u.unit, reason: u.reason, count: 0n, facts: 0 };
      cur.count += u.count;
      if (!seenInFact.has(key)) {
        cur.facts += 1;
        seenInFact.add(key);
      }
      byKey.set(key, cur);
    }
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) || a.unit.localeCompare(b.unit) || a.reason.localeCompare(b.reason),
  );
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
