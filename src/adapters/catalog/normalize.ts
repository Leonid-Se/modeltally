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
import type { TokenKind } from "../../domain/tokens.js";
import type {
  CatalogModel,
  CatalogSnapshot,
  RateEntry,
  TimeMultiplierRule,
} from "../../core/catalog.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function dollarsToMicrosPerMillion(value: unknown): ListUsdMicrosPerMillionTokens | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  try {
    return parseListPriceUsdPerMillionTokens(String(value));
  } catch {
    return undefined;
  }
}

const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function hhmm(v: unknown): string | undefined {
  return typeof v === "string" && /^\d{2}:\d{2}$/.test(v) ? v : undefined;
}

function parseTimeMultipliers(cost: Record<string, unknown>): TimeMultiplierRule[] {
  const raw = cost["multipliers"];
  if (!Array.isArray(raw)) return [];
  const rules: TimeMultiplierRule[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const factor = entry["factor"];
    // Object factors (e.g. { text: 0.5 } for batch) are not time rules.
    if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) continue;
    const when = entry["when"];
    if (!isRecord(when)) continue;
    const daysRaw = isRecord(when["utc_days"]) ? when["utc_days"]["in"] : undefined;
    if (!Array.isArray(daysRaw)) continue; // batch/other conditions: not applicable to local messages
    const utcDays = daysRaw
      .filter((d): d is string => typeof d === "string")
      .map((d) => WEEKDAY_INDEX[d.toLowerCase()])
      .filter((d): d is number => d !== undefined);
    if (utcDays.length === 0) continue;
    const windows: Array<{ start: string; end: string }> = [];
    // Bounds arrive as sibling objects ({utc_hours:{gte}} and
    // {utc_hours:{lt}}) inside an all[] group: pair them per array.
    const collect = (node: unknown): void => {
      if (Array.isArray(node)) {
        let start: string | undefined;
        let end: string | undefined;
        for (const el of node) {
          if (isRecord(el) && isRecord(el["utc_hours"])) {
            start ??= hhmm(el["utc_hours"]["gte"]);
            end ??= hhmm(el["utc_hours"]["lt"]);
          }
        }
        if (start !== undefined && end !== undefined) windows.push({ start, end });
        node.forEach(collect);
        return;
      }
      if (!isRecord(node)) return;
      const hours = node["utc_hours"];
      if (isRecord(hours)) {
        const start = hhmm(hours["gte"]);
        const end = hhmm(hours["lt"]);
        if (start !== undefined && end !== undefined) windows.push({ start, end });
      }
      for (const v of Object.values(node)) collect(v);
    };
    collect(when["any"] ?? when["all"] ?? when);
    if (windows.length === 0) continue;
    rules.push({ factorScaled: Math.round(factor * 10_000), utcDays, utcWindows: windows });
  }
  return rules;
}

interface TierSpec { readonly minContext: number; readonly price: unknown; readonly cache?: unknown }

function tiersOf(node: Record<string, unknown>): TierSpec[] {
  const raw = node["overrides"];
  if (!Array.isArray(raw)) return [];
  const out: TierSpec[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const when = entry["when"];
    const context = isRecord(when) && isRecord(when["context"]) ? when["context"] : undefined;
    const gt = context?.["gt"];
    if (typeof gt !== "number" || !Number.isFinite(gt)) continue;
    out.push({ minContext: gt + 1, price: entry["price"], cache: entry["cache"] });
  }
  return out;
}

function pushRate(
  rates: RateEntry[],
  kind: TokenKind,
  priceMicros: ListUsdMicrosPerMillionTokens | undefined,
  tierMinContextTokens: number,
): void {
  if (priceMicros === undefined) return;
  rates.push({ kind, unit: "tokens", usdMicrosPerMillionTokens: priceMicros, tierMinContextTokens });
}

function ratesForTextCost(textCost: Record<string, unknown>): RateEntry[] {
  const rates: RateEntry[] = [];
  const input = isRecord(textCost["input"]) ? textCost["input"] : undefined;
  const output = isRecord(textCost["output"]) ? textCost["output"] : undefined;
  if (input !== undefined) {
    pushRate(rates, "input", dollarsToMicrosPerMillion(input["price"]), 0);
    const cache = isRecord(input["cache"]) ? input["cache"] : undefined;
    if (cache !== undefined) {
      pushRate(rates, "cache_read", dollarsToMicrosPerMillion(cache["read"]), 0);
      // TTL-banded write prices (object) cannot be represented exactly
      // from aggregated counts: no rate -> pricing reports unknown.
      pushRate(rates, "cache_write", dollarsToMicrosPerMillion(cache["write"]), 0);
    }
    for (const tier of tiersOf(input)) {
      pushRate(rates, "input", dollarsToMicrosPerMillion(tier.price), tier.minContext);
      const cache = isRecord(tier.cache) ? tier.cache : undefined;
      if (cache !== undefined) {
        pushRate(rates, "cache_read", dollarsToMicrosPerMillion(cache["read"]), tier.minContext);
        pushRate(rates, "cache_write", dollarsToMicrosPerMillion(cache["write"]), tier.minContext);
      }
    }
  }
  if (output !== undefined) {
    pushRate(rates, "output", dollarsToMicrosPerMillion(output["price"]), 0);
    for (const tier of tiersOf(output)) {
      pushRate(rates, "output", dollarsToMicrosPerMillion(tier.price), tier.minContext);
    }
  }
  return rates;
}

const MODALITY_KIND: Record<string, TokenKind> = {
  audio: "audio",
  image: "image",
  pdf: "pdf",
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
      for (const [modality, kind] of Object.entries(MODALITY_KIND)) {
        const mod = cost[modality];
        if (isRecord(mod) && isRecord(mod["input"])) {
          pushRate(rates, kind, dollarsToMicrosPerMillion(mod["input"]["price"]), 0);
        }
      }
    }
    const go = isRecord(entry["go"]) ? entry["go"] : undefined;
    let goMonthlyUsageUsdMicros: Record<string, bigint> | undefined;
    if (go !== undefined && isRecord(go["monthly_usage"])) {
      goMonthlyUsageUsdMicros = {};
      for (const [tier, dollars] of Object.entries(go["monthly_usage"])) {
        const micros = dollarsToMicrosPerMillion(dollars);
        if (micros !== undefined) goMonthlyUsageUsdMicros[tier] = micros;
      }
      if (Object.keys(goMonthlyUsageUsdMicros).length === 0) goMonthlyUsageUsdMicros = undefined;
    }
    const canonicalRaw = entry["canonical_id"];
    const canonicalId = typeof canonicalRaw === "string" ? canonicalRaw : undefined;
    models.push({
      providerId: input.providerId,
      modelId,
      ...(canonicalId !== undefined && canonicalId !== modelId ? { canonicalId } : {}),
      aliases: canonicalId !== undefined && canonicalId !== modelId ? [modelId] : [],
      rates,
      ...(goMonthlyUsageUsdMicros !== undefined ? { goMonthlyUsageUsdMicros } : {}),
      timeMultipliers: cost !== undefined ? parseTimeMultipliers(cost) : [],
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
      if (cost !== undefined) {
        pushRate(rates, "input", dollarsToMicrosPerMillion(cost["input"]), 0);
        pushRate(rates, "output", dollarsToMicrosPerMillion(cost["output"]), 0);
        pushRate(rates, "cache_read", dollarsToMicrosPerMillion(cost["cache_read"]), 0);
        pushRate(rates, "cache_write", dollarsToMicrosPerMillion(cost["cache_write"]), 0);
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
