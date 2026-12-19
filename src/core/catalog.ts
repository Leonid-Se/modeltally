// Versioned catalog snapshots: identity/alias resolution, diff and
// staleness. Snapshots are immutable facts fetched at a moment in time;
// pricing always references the snapshot in effect at message time.

import type { EntityId } from "../domain/identity.js";
import type { ListUsdMicrosPerMillionTokens } from "../domain/money.js";
import type { TokenKind, TokenUnit } from "../domain/tokens.js";

export type CatalogSourceKind = "go" | "zen" | "modelsdev";

export interface RateEntry {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  /**
   * List price per million `unit` in USD micros. The field name is
   * historical (token-only origin); `unit` is the preserved
   * denominator dimension. Only token rates have a proven
   * per-million denominator in Phase ii — non-token rates are
   * stored/exported faithfully but do not price until a Phase iii
   * descriptor establishes their denominator.
   */
  readonly usdMicrosPerMillionTokens: ListUsdMicrosPerMillionTokens;
  /** Tier applies when context tokens exceed this threshold (0 = base rate). */
  readonly tierMinContextTokens: number;
}

export type CompletenessStatus = "complete" | "partial" | "unknown";

export interface CatalogCompleteness {
  /**
   * Whether the payload proves it enumerates every model of the
   * source. A models payload alone never proves inventory
   * completeness, so this stays "unknown" for snapshot-derived
   * assessments.
   */
  readonly inventory: CompletenessStatus;
  /** Every listed model carries both input and output rates. */
  readonly prices: CompletenessStatus;
  /** All three privacy attributes are published for every model. */
  readonly attributes: CompletenessStatus;
  readonly models: number;
  readonly modelsWithRates: number;
  readonly modelsWithPrivacy: number;
}

/**
 * Separately assesses inventory/price/attribute completeness of a
 * snapshot from what the payload itself contains. A successful 200
 * with a model list proves none of the three by itself: inventory
 * stays "unknown", prices are "complete" only when every model has
 * both input and output rates, attributes only when every model
 * published all three privacy values.
 */
export function assessCatalogCompleteness(snapshot: CatalogSnapshot): CatalogCompleteness {
  const models = snapshot.models.length;
  const modelsWithTextRates = snapshot.models.filter((m) =>
    m.rates.some((r) => r.kind === "input") &&
    m.rates.some((r) => r.kind === "output"),
  ).length;
  const modelsWithPrivacy = snapshot.models.filter((m) =>
    m.privacy !== undefined &&
    m.privacy.training !== undefined &&
    m.privacy.zdr !== undefined &&
    m.privacy.limitedRegions !== undefined,
  ).length;
  return {
    inventory: "unknown",
    prices: models === 0 ? "unknown" : modelsWithTextRates === models ? "complete" : "partial",
    attributes:
      models === 0 ? "unknown" : modelsWithPrivacy === models ? "complete" : "partial",
    models,
    modelsWithRates: modelsWithTextRates,
    modelsWithPrivacy,
  };
}

export interface TimeMultiplierRule {
  /** Factor scaled by 10,000 (2.0 -> 20000). */
  readonly factorScaled: number;
  /** UTC weekday numbers, 0 = Sunday .. 6 = Saturday. */
  readonly utcDays: readonly number[];
  /** UTC "HH:MM" half-open windows. */
  readonly utcWindows: ReadonlyArray<{ readonly start: string; readonly end: string }>;
}

export interface DateMultiplierRule {
  /** Factor scaled by 10,000 (2.0 -> 20000), applies on/after `fromMs`. */
  readonly factorScaled: number;
  readonly fromMs: number;
}

export interface CatalogModel {
  readonly providerId: string;
  readonly modelId: string;
  /**
   * A published multiplier could not be represented exactly. The model's
   * rates are withheld and no dated rule or rate override may resurrect a
   * price: the answer is unknown, never a partial known price.
   */
  readonly multiplierUnknown?: boolean;
  readonly canonicalId?: string;
  readonly aliases: readonly string[];
  readonly rates: readonly RateEntry[];
  /** Go: monthly allowance denominator in USD micros per plan tier, if published. */
  readonly goMonthlyUsageUsdMicros?: Readonly<Record<string, bigint>>;
  readonly timeMultipliers: readonly TimeMultiplierRule[];
  /** Date-effective price multipliers (e.g. scheduled price changes). */
  readonly dateMultipliers?: readonly DateMultiplierRule[];
  readonly privacy?: {
    readonly training?: boolean;
    readonly zdr?: boolean;
    readonly limitedRegions?: boolean;
  };
}

export interface CatalogSnapshot {
  readonly id: EntityId;
  readonly sourceKind: CatalogSourceKind;
  readonly sourceUrl: string;
  /** First time this exact content was fetched (snapshot-in-effect key). */
  readonly fetchedAtMs: number;
  /** Last time this content was seen again (staleness key); defaults to fetchedAtMs. */
  readonly lastSeenAtMs?: number;
  readonly contentHash: string;
  readonly models: readonly CatalogModel[];
}

/**
 * URL safe to record/store/export: strips query, fragment and
 * userinfo so secrets embedded in user-configured URLs never leak
 * into snapshots, error messages or exports.
 */
export function sanitizeRecordedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return url.split(/[?#]/)[0] ?? url;
  }
}

export function modelKey(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

/** Resolves a model id or alias to the catalog model within a snapshot. */
export function resolveCatalogModel(
  snapshot: CatalogSnapshot,
  providerId: string,
  modelIdOrAlias: string,
): CatalogModel | undefined {
  let byAlias: CatalogModel | undefined;
  for (const model of snapshot.models) {
    if (model.providerId !== providerId) continue;
    if (model.modelId === modelIdOrAlias) return model;
    if (model.canonicalId === modelIdOrAlias || model.aliases.includes(modelIdOrAlias)) {
      byAlias ??= model;
    }
  }
  return byAlias;
}

/**
 * The last snapshot fetched no later than `atMs`, if any. Equal fetch
 * times resolve by snapshot id (higher wins), never by input order.
 */
export function snapshotInEffectAt(
  snapshots: readonly CatalogSnapshot[],
  atMs: number,
): CatalogSnapshot | undefined {
  let best: CatalogSnapshot | undefined;
  for (const snapshot of snapshots) {
    if (
      snapshot.fetchedAtMs <= atMs &&
      (best === undefined ||
        snapshot.fetchedAtMs > best.fetchedAtMs ||
        (snapshot.fetchedAtMs === best.fetchedAtMs && snapshot.id > best.id))
    ) {
      best = snapshot;
    }
  }
  return best;
}

export interface CatalogDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

function ratesSignature(model: CatalogModel): string {
  const rates = [...model.rates]
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.tierMinContextTokens - b.tierMinContextTokens)
    .map((r) => `${r.kind}:${r.unit}:${r.usdMicrosPerMillionTokens}:${r.tierMinContextTokens}`)
    .join(";");
  const monthly = model.goMonthlyUsageUsdMicros
    ? Object.entries(model.goMonthlyUsageUsdMicros)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(",")
    : "";
  return `${rates}|${monthly}|${JSON.stringify(model.timeMultipliers)}|${JSON.stringify(model.dateMultipliers ?? [])}|${JSON.stringify(model.privacy ?? {})}|${model.aliases.join(",")}`;
}

/** Model-level diff between two snapshots of the same source. */
export function diffSnapshots(
  before: CatalogSnapshot,
  after: CatalogSnapshot,
): CatalogDiff {
  const beforeMap = new Map(before.models.map((m) => [modelKey(m.providerId, m.modelId), m]));
  const afterMap = new Map(after.models.map((m) => [modelKey(m.providerId, m.modelId), m]));
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [key, model] of afterMap) {
    const prev = beforeMap.get(key);
    if (prev === undefined) added.push(key);
    else if (ratesSignature(prev) !== ratesSignature(model)) changed.push(key);
  }
  for (const key of beforeMap.keys()) {
    if (!afterMap.has(key)) removed.push(key);
  }
  added.sort();
  removed.sort();
  changed.sort();
  return { added, removed, changed };
}

/** A snapshot is stale once its age exceeds `maxAgeMs` at `nowMs`. */
export function isSnapshotStale(
  snapshot: CatalogSnapshot,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  return nowMs - (snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs) > maxAgeMs;
}
