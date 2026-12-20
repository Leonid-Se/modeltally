// Catalog payload normalizers (pure, no I/O): OpenAI-style Go/Zen
// /v1/models payloads and models.dev api.json into CatalogSnapshot
// models. Prices are USD per million tokens. Anything whose semantics
// cannot be represented exactly (e.g. TTL-banded cache-write prices)
// yields no rate entry, so pricing later reports "unknown" instead of
// guessing.

import type { EntityId } from "../../domain/identity.js";
import {
  parseListPriceUsdPerMillionTokens,
  type ListUsdMicrosPerMillionTokens,
} from "../../domain/money.js";
import { TOKEN_UNITS, type TokenKind, type TokenUnit } from "../../domain/tokens.js";
import type {
  CatalogModel,
  CatalogSnapshot,
  DateMultiplierRule,
  RateEntry,
  TimeMultiplierRule,
} from "../../core/catalog.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function dollarsToScaledMicros(value: unknown): ListUsdMicrosPerMillionTokens | undefined {
  // JSON-number prices go through String(value): the shortest decimal
  // that round-trips the parsed double. String payloads keep their
  // lexical decimal form and are parsed exactly by the money parser.
  // Anything the exact parser rejects (negative, >6 fractional digits
  // beyond micros precision, non-decimal) yields no rate -> unknown
  // later, never a rounded-to-zero price.
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return undefined;
    try {
      return parseListPriceUsdPerMillionTokens(String(value));
    } catch {
      return undefined;
    }
  }
  if (typeof value === "string") {
    try {
      return parseListPriceUsdPerMillionTokens(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * An explicit price that cannot be represented must not silently
 * fall back to the base rate. An absent field can be an unrelated
 * tier override and does not itself invalidate that kind.
 */
function isInvalidTierPrice(value: unknown): boolean {
  return value !== undefined && dollarsToScaledMicros(value) === undefined;
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function hhmm(v: unknown): string | undefined {
  if (typeof v !== "string" || !/^\d{2}:\d{2}$/.test(v)) return undefined;
  const [hours, minutes] = v.split(":").map(Number);
  // 99:99 has the shape but is not a time; accepting it would create a
  // rule that never matches and silently drops the multiplier.
  return hours! <= 23 && minutes! <= 59 ? v : undefined;
}

/**
 * True when a `when` tree holds a condition this normalizer cannot
 * represent exactly (negation, batch/other keys, partial hour bounds).
 * Such a multiplier must fail closed: applying the time window while
 * ignoring the rest would invert or over-apply the price.
 */
function hasUnsupportedTimeCondition(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasUnsupportedTimeCondition);
  if (!isRecord(node)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "date") continue; // date rules are parsed separately
    if (key === "utc_days") continue;
    if (key === "utc_hours") {
      if (!isRecord(value)) return true;
      if (Object.keys(value).some((k) => k !== "gte" && k !== "lt")) return true;
      // Partial bounds are fine when the counterpart is a sibling in
      // the same group; the parser checks pairing after collecting.
      continue;
    }
    if (key === "any" || key === "all") {
      if (!Array.isArray(value) || hasUnsupportedTimeCondition(value)) return true;
      continue;
    }
    return true; // not, batch, context, ...
  }
  return false;
}

/** Whether a `when` tree mentions a UTC day/hour condition at all. */
function hasUtcCondition(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasUtcCondition);
  if (!isRecord(node)) return false;
  if (node["utc_days"] !== undefined || node["utc_hours"] !== undefined) return true;
  return Object.values(node).some(hasUtcCondition);
}

const ALL_UTC_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;

function hasUtcDays(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasUtcDays);
  if (!isRecord(node)) return false;
  if (node["utc_days"] !== undefined) return true;
  return Object.values(node).some(hasUtcDays);
}

/**
 * Day restriction of a `when` tree as a set (all days when there is
 * none). Conjunctions intersect; a disjunction containing a day
 * condition is "invalid" (not representable exactly), never guessed.
 */
function collectUtcDays(node: unknown): Set<number> | "invalid" {
  const all = () => new Set<number>(ALL_UTC_DAYS);
  const intersect = (a: Set<number>, b: Set<number>): Set<number> => {
    const out = new Set<number>();
    for (const value of a) if (b.has(value)) out.add(value);
    return out;
  };
  const visit = (n: unknown): Set<number> | "invalid" => {
    if (Array.isArray(n)) {
      let acc = all();
      for (const el of n) {
        const days = visit(el);
        if (days === "invalid") return "invalid";
        acc = intersect(acc, days);
      }
      return acc;
    }
    if (!isRecord(n)) return all();
    let acc = all();
    for (const [key, value] of Object.entries(n)) {
      if (key === "utc_days") {
        if (
          !isRecord(value) || Object.keys(value).some((k) => k !== "in") ||
          !Array.isArray(value["in"]) || value["in"].length === 0
        ) {
          return "invalid";
        }
        const days = new Set<number>();
        for (const day of value["in"]) {
          const name = typeof day === "string" ? day.toLowerCase() : "";
          // Own keys only: "constructor"/"toString" are not weekdays.
          if (!Object.hasOwn(WEEKDAY_INDEX, name)) return "invalid";
          days.add(WEEKDAY_INDEX[name]!);
        }
        acc = intersect(acc, days);
      } else if (key === "all") {
        if (!Array.isArray(value)) return "invalid";
        const days = visit(value);
        if (days === "invalid") return "invalid";
        acc = intersect(acc, days);
      } else if (key === "any") {
        if (!Array.isArray(value) || hasUtcDays(value)) return "invalid";
      }
    }
    return acc;
  };
  const result = visit(node);
  if (result === "invalid") return "invalid";
  return result.size === 0 ? "invalid" : result;
}

/**
 * The single date lower bound of a `when` tree, `undefined` when none,
 * or "invalid" when it cannot be represented exactly (several bounds,
 * malformed date node, unparseable value).
 */
/**
 * True only when the condition PROVES the rule is batch-only: a batch:true
 * in a conjunction, all of whose disjunction branches are batch-only.
 * `any: [{batch:true}, {utc_hours}]` is not batch-only (the local branch
 * can match).
 */
function isBatchOnly(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(isBatchOnly); // bare array = all
  if (!isRecord(node)) return false;
  let required = false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "batch") {
      if (value === true || (isRecord(value) && value["equals"] === true)) required = true;
      else if (value !== false && !(isRecord(value) && value["equals"] === false)) return false;
    } else if (key === "all") {
      if (isBatchOnly(value)) required = true;
    } else if (key === "any") {
      if (Array.isArray(value) && value.length > 0 && value.every(isBatchOnly)) required = true;
    }
  }
  return required;
}

function dateGteOf(node: unknown): string | undefined | "invalid" {
  const gtes: string[] = [];
  let invalid = false;
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const el of n) visit(el);
      return;
    }
    if (!isRecord(n)) return;
    if (n["date"] !== undefined) {
      const date = n["date"];
      if (
        !isRecord(date) ||
        typeof date["gte"] !== "string" ||
        Object.keys(date).some((k) => k !== "gte") ||
        !Number.isFinite(Date.parse(date["gte"]))
      ) {
        invalid = true;
      } else {
        gtes.push(date["gte"]);
      }
    }
    for (const [key, value] of Object.entries(n)) {
      if (key !== "date") visit(value);
    }
  };
  visit(node);
  if (invalid || gtes.length > 1) return "invalid";
  return gtes[0];
}

/**
 * Date rules are only representable as a plain lower bound under `all`
 * groups. A negation, disjunction or extra condition would be guessed.
 */
function hasUnsupportedDateWrapper(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasUnsupportedDateWrapper);
  if (!isRecord(node)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "date") continue;
    if (key === "all") {
      if (hasUnsupportedDateWrapper(value)) return true;
      continue;
    }
    return true; // any/not/batch/context/...
  }
  return false;
}

function parseDateMultipliers(
  cost: Record<string, unknown>,
): DateMultiplierRule[] | undefined {
  const raw = cost["multipliers"];
  if (!Array.isArray(raw)) return [];
  const rules: DateMultiplierRule[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const factor = entry["factor"];
    const when = entry["when"];
    if (typeof factor !== "number") {
      if (isRecord(factor)) {
        // A provably batch-only rule never applies to local calls.
        if (isRecord(when) && isBatchOnly(when)) continue;
        // A record factor is a modality adjustment. A `text` factor
        // applies to the token kinds we price, so it must not be
        // silently dropped; other modalities do not price here.
        if (Object.hasOwn(factor, "text")) return undefined;
        // With a time/date condition the two cannot be separated.
        if (isRecord(when) && (hasUtcCondition(when) || dateGteOf(when) !== undefined)) {
          return undefined;
        }
        continue;
      }
      return undefined; // string/null/array: unrepresentable
    }
    // A multiplier we cannot represent must not be silently dropped:
    // the price would be computed as if the condition did not exist.
    if (!Number.isFinite(factor) || factor < 0) return undefined;
    if (!isRecord(when)) return undefined; // a lost multiplier is unknown
    // A date together with a UTC condition is one conjunction, handled
    // (as unknown) by the time parser; never split it into two rules.
    if (hasUtcCondition(when)) continue;
    if (hasUnsupportedDateWrapper(when)) return undefined;
    const gte = dateGteOf(when);
    if (gte === undefined) continue;
    if (gte === "invalid") return undefined;
    const fromMs = Date.parse(gte);
    const factorScaled = Math.round(factor * 10_000);
    // An explicit 0 is a published free rule and must survive. A
    // positive factor below half a scaled unit rounds to 0 and must
    // not become a free rule either.
    if (factor > 0 && factorScaled <= 0) return undefined;
    rules.push({ factorScaled, fromMs });
  }
  return rules;
}

interface WindowSet {
  readonly windows: ReadonlyArray<{ readonly start: string; readonly end: string }>;
  readonly invalid: boolean;
}

const EMPTY_WINDOWS: WindowSet = { windows: [], invalid: false };

/** Conjunction of window sets. Non-empty intersections are not guessed. */
function windowsIntersect(a: WindowSet, b: WindowSet): WindowSet {
  if (a.invalid || b.invalid) return { windows: [], invalid: true };
  if (a.windows.length === 0) return b;
  if (b.windows.length === 0) return a;
  return { windows: [], invalid: true };
}

/** Disjunction of window sets (a branch without hours makes it unrestricted). */
function windowsUnion(a: WindowSet, b: WindowSet): WindowSet {
  if (a.invalid || b.invalid) return { windows: [], invalid: true };
  if (a.windows.length === 0 && b.windows.length === 0) return EMPTY_WINDOWS;
  if (a.windows.length === 0 || b.windows.length === 0) return { windows: [], invalid: true };
  const merged = [...a.windows, ...b.windows];
  return merged.length > 8 ? { windows: [], invalid: true } : { windows: merged, invalid: false };
}

/** Exact UTC-hour windows of a `when` tree, or invalid when not exact. */
function windowsOf(node: unknown): WindowSet {
  if (Array.isArray(node)) {
    // Arrays are conjunctions. Hour bounds may be split across elements
    // ({utc_days, utc_hours:{gte}} + {utc_hours:{lt}}), so gather every
    // gte/lt first: exactly one of each pairs, anything else is ambiguous.
    const gtes = new Set<string>();
    const lts = new Set<string>();
    let hasHours = false;
    for (const el of node) {
      if (!isRecord(el) || el["utc_hours"] === undefined) continue;
      hasHours = true;
      const hours = el["utc_hours"];
      if (!isRecord(hours)) return { windows: [], invalid: true };
      if (Object.keys(hours).some((k) => k !== "gte" && k !== "lt")) {
        return { windows: [], invalid: true };
      }
      if (hours["gte"] !== undefined) {
        const gte = hhmm(hours["gte"]);
        if (gte === undefined) return { windows: [], invalid: true };
        gtes.add(gte);
      }
      if (hours["lt"] !== undefined) {
        const lt = hhmm(hours["lt"]);
        if (lt === undefined) return { windows: [], invalid: true };
        lts.add(lt);
      }
    }
    let acc: WindowSet = EMPTY_WINDOWS;
    if (hasHours) {
      if (gtes.size !== 1 || lts.size !== 1) return { windows: [], invalid: true };
      acc = { windows: [{ start: [...gtes][0]!, end: [...lts][0]! }], invalid: false };
    }
    for (const el of node) {
      if (!isRecord(el) || el["utc_hours"] === undefined) {
        acc = windowsIntersect(acc, windowsOf(el));
        continue;
      }
      const rest = { ...el };
      delete rest["utc_hours"];
      if (Object.keys(rest).length > 0) acc = windowsIntersect(acc, windowsOf(rest));
    }
    return acc;
  }
  if (!isRecord(node)) return EMPTY_WINDOWS;
  let result = EMPTY_WINDOWS;
  for (const [key, value] of Object.entries(node)) {
    if (key === "utc_hours") {
      if (!isRecord(value)) return { windows: [], invalid: true };
      const start = hhmm(value["gte"]);
      const end = hhmm(value["lt"]);
      if (start === undefined || end === undefined) return { windows: [], invalid: true };
      result = windowsIntersect(result, { windows: [{ start, end }], invalid: false });
    } else if (key === "all") {
      if (!Array.isArray(value)) return { windows: [], invalid: true };
      result = windowsIntersect(result, windowsOf(value));
    } else if (key === "any") {
      // An empty disjunction is false: treating it as neutral would
      // apply the sibling hour window when the condition never holds.
      if (!Array.isArray(value) || value.length === 0) return { windows: [], invalid: true };
      const branches = value;
      let union: WindowSet | undefined;
      for (const branch of branches) {
        const windows = windowsOf(branch);
        union = union === undefined ? windows : windowsUnion(union, windows);
      }
      result = windowsIntersect(result, union ?? EMPTY_WINDOWS);
    }
  }
  return result;
}

function parseTimeMultipliers(
  cost: Record<string, unknown>,
): TimeMultiplierRule[] | undefined {
  const raw = cost["multipliers"];
  if (!Array.isArray(raw)) return [];
  const rules: TimeMultiplierRule[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const factor = entry["factor"];
    const when = entry["when"];
    if (typeof factor !== "number") {
      if (isRecord(factor)) {
        // A provably batch-only rule never applies to local calls.
        if (isRecord(when) && isBatchOnly(when)) continue;
        // A `text` factor applies to the token kinds we price: unknown.
        if (Object.hasOwn(factor, "text")) return undefined;
        // With a time/date condition the two cannot be separated.
        if (isRecord(when) && (hasUtcCondition(when) || dateGteOf(when) !== undefined)) {
          return undefined;
        }
        continue;
      }
      return undefined;
    }
    if (!Number.isFinite(factor) || factor < 0) return undefined;
    if (!isRecord(when)) return undefined; // a lost multiplier is unknown
    if (hasUnsupportedTimeCondition(when)) return undefined;
    const dateGte = dateGteOf(when);
    if (dateGte === "invalid") return undefined;
    // A date and a UTC window are one conjunction. Applying them as two
    // multipliers would double the factor, and the stored time-rule
    // schema cannot carry the date, so this stays unknown. A date-only
    // entry is not a time rule (parsed by parseDateMultipliers).
    if (dateGte !== undefined && hasUtcCondition(when)) return undefined;
    const days = collectUtcDays(when);
    if (days === "invalid") return undefined;
    const utcDays = [...days].sort((a, b) => a - b);
    const collected = windowsOf(when);
    if (collected.invalid) return undefined;
    const windows = collected.windows;
    if (windows.length === 0) {
      // A day-only condition is a full-day window we cannot represent;
      // a date-only entry is not a time rule at all (parsed separately).
      if (hasUtcDays(when)) return undefined;
      // No condition at all (empty object/all[]) is an unconditional
      // multiplier: it applies all day, which this rule cannot express.
      if (dateGte === undefined) return undefined;
      continue;
    }
    const factorScaled = Math.round(factor * 10_000);
    if (factor > 0 && factorScaled <= 0) return undefined;
    rules.push({ factorScaled, utcDays, utcWindows: windows });
  }
  return rules;
}

interface TierSpec { readonly minContext: number; readonly price: unknown; readonly cache?: unknown }

function tiersOf(node: Record<string, unknown>, baseUnit: TokenUnit): TierSpec[] | undefined {
  const raw = node["overrides"];
  if (!Array.isArray(raw)) return [];
  const byTier = new Map<number, TierSpec>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const when = entry["when"];
    const context = isRecord(when) && isRecord(when["context"]) ? when["context"] : undefined;
    const gt = context?.["gt"];
    if (context !== undefined && (Object.keys(context).length !== 1 || typeof gt !== "number" || !Number.isSafeInteger(gt) || gt < 0)) return undefined;
    if (typeof gt !== "number" || !Number.isFinite(gt)) continue;
    // Dropping only this tier would silently fall back to a lower rate.
    // A tier without an explicit unit inherits the direction's unit.
    const tierUnit = catalogUnitOf(entry);
    if (tierUnit === "unknown" || (tierUnit !== undefined && tierUnit !== baseUnit)) return undefined;
    if (isInvalidTierPrice(entry["price"])) return undefined;
    const minContext = gt + 1;
    const existing = byTier.get(minContext);
    if (existing !== undefined) {
      // Same threshold, different price: never let payload order pick.
      if (
        dollarsToScaledMicros(existing.price) !== dollarsToScaledMicros(entry["price"]) ||
        JSON.stringify(existing.cache) !== JSON.stringify(entry["cache"])
      ) {
        return undefined;
      }
      continue;
    }
    byTier.set(minContext, { minContext, price: entry["price"], cache: entry["cache"] });
  }
  return [...byTier.values()].sort((a, b) => a.minContext - b.minContext);
}

function pushRate(
  rates: RateEntry[],
  kind: TokenKind,
  unit: TokenUnit,
  priceMicros: ListUsdMicrosPerMillionTokens | undefined,
  tierMinContextTokens: number,
): void {
  if (priceMicros === undefined) return;
  rates.push({ kind, unit, usdMicrosPerMillionTokens: priceMicros, tierMinContextTokens });
}

type CatalogUnit = TokenUnit | "unknown";

/**
 * Explicit catalog unit of a direction node: a known canonical unit,
 * "unknown" for any other explicit value (never reinterpreted), or
 * undefined when the payload omits `unit` (legacy catalog default:
 * tokens — the historical Go/Zen payloads without units are token
 * priced; callers map undefined to "tokens").
 */
function catalogUnitOf(cost: Record<string, unknown>): CatalogUnit | undefined {
  const unit = cost["unit"];
  if (unit === undefined) return undefined;
  if (typeof unit === "string" && (TOKEN_UNITS as readonly string[]).includes(unit)) {
    return unit as TokenUnit;
  }
  return "unknown";
}

function ratesForTextCost(textCost: Record<string, unknown>): RateEntry[] {
  const rates: RateEntry[] = [];
  const input = isRecord(textCost["input"]) ? textCost["input"] : undefined;
  const output = isRecord(textCost["output"]) ? textCost["output"] : undefined;
  const inputUnit: CatalogUnit | undefined = input !== undefined ? catalogUnitOf(input) : undefined;
  const outputUnit: CatalogUnit | undefined = output !== undefined ? catalogUnitOf(output) : undefined;
  const inputTiers =
    input !== undefined && inputUnit !== "unknown"
      ? tiersOf(input, inputUnit ?? "tokens")
      : undefined;
  const outputTiers =
    output !== undefined && outputUnit !== "unknown"
      ? tiersOf(output, outputUnit ?? "tokens")
      : undefined;
  if (input !== undefined && inputUnit !== "unknown" && inputTiers !== undefined) {
    const unit = inputUnit ?? "tokens";
    pushRate(rates, "input", unit, dollarsToScaledMicros(input["price"]), 0);
    // Cache counts are token-denominated regardless of the text
    // direction unit; a cache node explicitly declaring another
    // unit yields no cache rates (unknown, never relabelled tokens).
    const cache = isRecord(input["cache"]) ? input["cache"] : undefined;
    const cacheUnit = cache !== undefined ? catalogUnitOf(cache) : undefined;
    if (cache !== undefined && (cacheUnit === undefined || cacheUnit === "tokens")) {
      pushRate(rates, "cache_read", "tokens", dollarsToScaledMicros(cache["read"]), 0);
      // TTL-banded write prices (object) cannot be represented exactly
      // from aggregated counts: no rate -> pricing reports unknown.
      pushRate(rates, "cache_write", "tokens", dollarsToScaledMicros(cache["write"]), 0);
    }
    for (const tier of inputTiers) {
      pushRate(rates, "input", unit, dollarsToScaledMicros(tier.price), tier.minContext);
      const tierCache = isRecord(tier.cache) ? tier.cache : undefined;
      const tierCacheUnit = tierCache !== undefined ? catalogUnitOf(tierCache) : undefined;
      if (tierCache !== undefined && (tierCacheUnit === undefined || tierCacheUnit === "tokens")) {
        pushRate(rates, "cache_read", "tokens", dollarsToScaledMicros(tierCache["read"]), tier.minContext);
        pushRate(rates, "cache_write", "tokens", dollarsToScaledMicros(tierCache["write"]), tier.minContext);
      }
    }
  }
  if (output !== undefined && outputUnit !== "unknown" && outputTiers !== undefined) {
    pushRate(rates, "output", outputUnit ?? "tokens", dollarsToScaledMicros(output["price"]), 0);
    for (const tier of outputTiers) {
      pushRate(rates, "output", outputUnit ?? "tokens", dollarsToScaledMicros(tier.price), tier.minContext);
    }
  }
  // A scalar-invalid tier cache price must not fall back to the base
  // cache rate above the threshold: drop that cache kind entirely
  // (other kinds keep their rates; counts then price partial/unknown).
  const invalidCacheKinds = new Set<TokenKind>();
  for (const tier of [...(inputTiers ?? []), ...(outputTiers ?? [])]) {
    const cache = isRecord(tier.cache) ? tier.cache : undefined;
    if (cache === undefined) continue;
    const cacheUnit = catalogUnitOf(cache);
    if (cacheUnit !== undefined && cacheUnit !== "tokens") {
      // Explicit non-token tier cache unit: drop both cache kinds
      // (base rates included) rather than relabel or fall back.
      invalidCacheKinds.add("cache_read");
      invalidCacheKinds.add("cache_write");
      continue;
    }
    if (isInvalidTierPrice(cache["read"])) invalidCacheKinds.add("cache_read");
    if (isInvalidTierPrice(cache["write"])) invalidCacheKinds.add("cache_write");
  }
  if (invalidCacheKinds.size > 0) {
    rates.splice(0, rates.length, ...rates.filter((r) => !invalidCacheKinds.has(r.kind)));
  }
  return rates;
}

const MODALITY_KIND: Record<string, Partial<Record<"input" | "output", TokenKind>>> = {
  audio: { input: "audio", output: "audio_output" },
  image: { input: "image", output: "image_output" },
  pdf: { input: "pdf", output: "pdf_output" },
  video: { output: "video_output" },
};

export function parseOpenAiCatalog(input: {
  readonly payload: unknown;
  readonly sourceKind: "go" | "zen";
  readonly providerId: string;
  readonly sourceUrl: string;
  readonly fetchedAtMs: number;
  readonly contentHash: string;
  readonly snapshotId: EntityId;
}): CatalogSnapshot {
  if (!isRecord(input.payload) || !Array.isArray(input.payload["data"])) {
    throw new RangeError("catalog: OpenAI-style payload has no data array");
  }
  const models: CatalogModel[] = [];
  for (const entry of input.payload["data"]) {
    if (!isRecord(entry) || typeof entry["id"] !== "string") continue;
    const modelId = entry["id"];
    const cost = isRecord(entry["cost"]) ? entry["cost"] : undefined;
    const rates: RateEntry[] = cost !== undefined && isRecord(cost["text"])
      ? ratesForTextCost(cost["text"])
      : [];
    if (cost !== undefined) {
      for (const [modality, kinds] of Object.entries(MODALITY_KIND)) {
        const mod = cost[modality];
        if (!isRecord(mod)) continue;
        for (const direction of ["input", "output"] as const) {
          const kind = kinds[direction];
          const node = mod[direction];
          if (kind === undefined || !isRecord(node)) continue;
          const unit = catalogUnitOf(node);
          if (unit === "unknown") continue;
          // Modality tier pricing is not implemented. Any override on
          // this direction — unit mismatch, scalar-invalid tier
          // price (tiersOf -> undefined), or a valid tier we cannot
          // price — must not leave the base rate to be applied above
          // the override threshold. No rate: pricing reports unknown.
          const overrides = node["overrides"];
          if (tiersOf(node, unit ?? "tokens") === undefined) continue;
          if (Array.isArray(overrides) && overrides.length > 0) continue;
          pushRate(rates, kind, unit ?? "tokens", dollarsToScaledMicros(node["price"]), 0);
        }
      }
    }
    const go = isRecord(entry["go"]) ? entry["go"] : undefined;
    let goMonthlyUsageUsdMicros: Record<string, bigint> | undefined;
    if (go !== undefined && isRecord(go["monthly_usage"])) {
      goMonthlyUsageUsdMicros = {};
      for (const [tier, dollars] of Object.entries(go["monthly_usage"])) {
        const micros = dollarsToScaledMicros(dollars);
        if (micros !== undefined) goMonthlyUsageUsdMicros[tier] = micros;
      }
      if (Object.keys(goMonthlyUsageUsdMicros).length === 0) goMonthlyUsageUsdMicros = undefined;
    }
    const canonicalRaw = entry["canonical_id"];
    const canonicalId = typeof canonicalRaw === "string" ? canonicalRaw : undefined;
    // A multiplier condition we cannot represent exactly makes every
    // price of this model unknown: silently applying part of it (or
    // dropping it) would charge a wrong known price.
    const timeRules = cost !== undefined ? parseTimeMultipliers(cost) : [];
    const dateRules = cost !== undefined ? parseDateMultipliers(cost) : [];
    const multiplierUnknown = timeRules === undefined || dateRules === undefined;
    if (multiplierUnknown) rates.length = 0;
    models.push({
      providerId: input.providerId,
      modelId,
      ...(multiplierUnknown ? { multiplierUnknown: true } : {}),
      ...(canonicalId !== undefined && canonicalId !== modelId ? { canonicalId } : {}),
      aliases: canonicalId !== undefined && canonicalId !== modelId ? [modelId] : [],
      rates,
      ...(goMonthlyUsageUsdMicros !== undefined ? { goMonthlyUsageUsdMicros } : {}),
      timeMultipliers: timeRules ?? [],
      ...(dateRules !== undefined && dateRules.length > 0
        ? { dateMultipliers: dateRules }
        : {}),
      ...(go !== undefined
        ? {
            privacy: {
              ...(typeof go["training"] === "boolean" ? { training: go["training"] } : {}),
              ...(typeof go["zdr"] === "boolean" ? { zdr: go["zdr"] } : {}),
              ...(typeof go["limited_regions"] === "boolean"
                ? { limitedRegions: go["limited_regions"] }
                : {}),
            },
          }
        : {}),
    });
  }
  return {
    id: input.snapshotId,
    sourceKind: input.sourceKind,
    sourceUrl: input.sourceUrl,
    fetchedAtMs: input.fetchedAtMs,
    contentHash: input.contentHash,
    models,
  };
}

export function parseModelsDevCatalog(input: {
  readonly payload: unknown;
  readonly sourceUrl: string;
  readonly fetchedAtMs: number;
  readonly contentHash: string;
  readonly snapshotId: EntityId;
}): CatalogSnapshot {
  if (!isRecord(input.payload)) {
    throw new RangeError("catalog: models.dev payload is not an object");
  }
  const models: CatalogModel[] = [];
  for (const [providerId, providerRaw] of Object.entries(input.payload)) {
    if (!isRecord(providerRaw) || !isRecord(providerRaw["models"])) continue;
    for (const [modelId, modelRaw] of Object.entries(providerRaw["models"])) {
      if (!isRecord(modelRaw)) continue;
      const rates: RateEntry[] = [];
      const cost = isRecord(modelRaw["cost"]) ? modelRaw["cost"] : undefined;
      const pushKinds = (c: Record<string, unknown>, tierMin: number) => {
        pushRate(rates, "input", "tokens", dollarsToScaledMicros(c["input"]), tierMin);
        pushRate(rates, "output", "tokens", dollarsToScaledMicros(c["output"]), tierMin);
        pushRate(rates, "cache_read", "tokens", dollarsToScaledMicros(c["cache_read"]), tierMin);
        pushRate(rates, "cache_write", "tokens", dollarsToScaledMicros(c["cache_write"]), tierMin);
        // Explicit per-model reasoning rate wins over output fallback.
        pushRate(rates, "reasoning", "tokens", dollarsToScaledMicros(c["reasoning"]), tierMin);
        pushRate(rates, "audio", "tokens", dollarsToScaledMicros(c["input_audio"]), tierMin);
      };
      // Kinds whose tier price is a scalar exact parsing rejects:
      // their base rate must not fall back above the tier threshold.
      const invalidTierKindsOf = (c: Record<string, unknown>): Set<TokenKind> => {
        const invalid = new Set<TokenKind>();
        const fields: ReadonlyArray<readonly [string, TokenKind]> = [
          ["input", "input"],
          ["output", "output"],
          ["cache_read", "cache_read"],
          ["cache_write", "cache_write"],
          ["reasoning", "reasoning"],
          ["input_audio", "audio"],
        ];
        for (const [field, kind] of fields) {
          if (isInvalidTierPrice(c[field])) invalid.add(kind);
        }
        return invalid;
      };
      const dropKinds = (kinds: ReadonlySet<TokenKind>): void => {
        if (kinds.size === 0) return;
        rates.splice(0, rates.length, ...rates.filter((r) => !kinds.has(r.kind)));
      };
      if (cost !== undefined) {
        pushKinds(cost, 0);
        // Context tiers: [{..., tier:{type:"context", size:N}}] apply
        // above the size threshold. Legacy context_over_200k is used
        // only when no tiers array is present.
        const tiersRaw = cost["tiers"];
        if (Array.isArray(tiersRaw)) {
          let unknownBound = false;
          const invalidTierKinds = new Set<TokenKind>();
          for (const tier of tiersRaw) {
            if (!isRecord(tier) || !isRecord(tier["tier"])) { unknownBound = true; continue; }
            if (tier["tier"]["type"] !== "context") { unknownBound = true; continue; }
            const size = tier["tier"]["size"];
            if (typeof size !== "number" || !Number.isFinite(size)) { unknownBound = true; continue; }
            // models.dev tier bound is inclusive: the tier starts
            // applying AT `size` tokens (SDK schema docs), unlike
            // Zen/Go `when.context.gt` overrides which are strict.
            for (const kind of invalidTierKindsOf(tier)) invalidTierKinds.add(kind);
            pushKinds(tier, size);
          }
          dropKinds(invalidTierKinds);
          // An uninterpretable tier bound cannot be safely ignored:
          // base rates would misprice every long-context call.
          if (unknownBound) rates.length = 0;
        } else if (isRecord(cost["context_over_200k"])) {
          pushKinds(cost["context_over_200k"], 200_001);
          dropKinds(invalidTierKindsOf(cost["context_over_200k"]));
        }
      }
      const canonicalRaw = modelRaw["canonical_model_id"];
      const canonicalId = typeof canonicalRaw === "string" ? canonicalRaw : undefined;
      models.push({
        providerId,
        modelId,
        ...(canonicalId !== undefined && canonicalId !== modelId ? { canonicalId } : {}),
        aliases: canonicalId !== undefined && canonicalId !== modelId ? [modelId] : [],
        rates,
        timeMultipliers: [],
      });
    }
  }
  return {
    id: input.snapshotId,
    sourceKind: "modelsdev",
    sourceUrl: input.sourceUrl,
    fetchedAtMs: input.fetchedAtMs,
    contentHash: input.contentHash,
    models,
  };
}
