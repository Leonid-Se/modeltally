// Minimal, bounded execution of dated tariff rules stored as immutable
// rule_assertion rows. Only the documented multiplier contract is
// interpreted here; unknown formats or conflicts stay unknown.
//
// Rule contract (category = "multiplier", ruleFormat = TARIFF_RULE_FORMAT):
//   scope_json: { providerId?, modelId?, sourceKind? }
//   value_json: { factorScaled: non-negative safe integer, when?: TariffPredicate }
//   effective_from / effective_to on the row bound the application window.
// An applicable rule multiplies the catalog time/date multiplier once,
// with the same half-up x10,000 rounding; factorScaled 0 is an explicit
// free rule. Conflicting applicable rules never pick a winner.

import type { RuleAssertionInput } from "./observations.js";
import {
  evaluateTariffPredicate,
  parseTariffPredicate,
  type Scalar,
  type TariffPredicate,
} from "./tariff-predicate.js";

export const TARIFF_RULE_FORMAT = "modeltally.tariff-rule.v1";

export type TariffRuleFactor =
  | { readonly status: "none" }
  | { readonly status: "resolved"; readonly factorScaled: number; readonly ruleId: string }
  | { readonly status: "unknown"; readonly reason: string };

const MAX_RULES = 2048;
const MAX_RULE_JSON = 64 * 1024;
const MAX_RULE_ID = 4096;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseJsonValue(text: string | undefined, label: string): unknown {
  if (text === undefined || text === "") return {};
  if (text.length > MAX_RULE_JSON) throw new Error(`${label}: exceeds size limit`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label}: invalid JSON`);
  }
  return parsed;
}

function parseScope(text: string | undefined): {
  providerId?: string;
  modelId?: string;
  sourceKind?: string;
} {
  const raw = parseJsonValue(text, "rule scope");
  if (!isRecord(raw)) throw new Error("rule scope must be an object");
  const out: { providerId?: string; modelId?: string; sourceKind?: string } = {};
  for (const [key, value] of Object.entries(raw)) {
    const field =
      key === "providerId" || key === "provider_id" || key === "provider"
        ? "providerId"
        : key === "modelId" || key === "model_id" || key === "model"
          ? "modelId"
          : key === "sourceKind" || key === "source_kind" || key === "source"
            ? "sourceKind"
            : undefined;
    if (field === undefined || typeof value !== "string" || value.length === 0 || value.length > 200) {
      throw new Error(`rule scope field ${key} is invalid`);
    }
    if (out[field] !== undefined) throw new Error(`rule scope field ${field} is duplicated`);
    out[field] = value;
  }
  return out;
}

function parseValue(text: string | undefined): { factorScaled: number; when?: TariffPredicate } {
  const raw = parseJsonValue(text, "rule value");
  if (!isRecord(raw)) throw new Error("rule value must be an object");
  const keys = Object.keys(raw);
  if (keys.some((key) => key !== "factorScaled" && key !== "when")) {
    throw new Error("rule value has unsupported fields");
  }
  const factorScaled = raw["factorScaled"];
  if (
    typeof factorScaled !== "number" ||
    !Number.isSafeInteger(factorScaled) ||
    factorScaled < 0
  ) {
    throw new Error("rule factorScaled must be a non-negative safe integer");
  }
  const when = raw["when"] === undefined ? undefined : parseTariffPredicate(raw["when"]);
  return { factorScaled, ...(when !== undefined ? { when } : {}) };
}

function applicable(rule: RuleAssertionInput, atMs: number): boolean {
  if (rule.effectiveFromMs !== undefined && atMs < rule.effectiveFromMs) return false;
  if (rule.effectiveToMs !== undefined && atMs >= rule.effectiveToMs) return false;
  return true;
}

export function validateImportedTariffRule(rule: RuleAssertionInput): void {
  if (rule.id.length === 0 || rule.id.length > MAX_RULE_ID ||
      !Number.isSafeInteger(rule.recordedAtMs) || rule.recordedAtMs < 0 ||
      !Number.isSafeInteger(rule.acceptedAtMs) || rule.acceptedAtMs < 0 ||
      [rule.effectiveFromMs, rule.effectiveToMs].some((time) =>
        time !== undefined && (!Number.isSafeInteger(time) || time < 0)) ||
      (rule.effectiveFromMs !== undefined && rule.effectiveToMs !== undefined &&
        rule.effectiveFromMs >= rule.effectiveToMs)) {
    throw new Error("invalid rule identity or time");
  }
  if (rule.ruleFormat === TARIFF_RULE_FORMAT) {
    if (rule.category !== "multiplier") throw new Error("invalid tariff rule category");
    parseScope(rule.scopeJson);
    parseValue(rule.valueJson);
  } else {
    // Unknown formats can be archived; no interpreter is selected for them.
    parseJsonValue(rule.scopeJson, "rule scope");
    parseJsonValue(rule.valueJson, "rule value");
  }
}

export function resolveTariffRuleFactorAt(input: {
  readonly rules: readonly RuleAssertionInput[];
  readonly atMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly sourceKind: string;
  readonly predicateInputs?: Readonly<Record<string, Scalar | undefined>>;
}): TariffRuleFactor {
  if (!Number.isSafeInteger(input.atMs) || input.atMs < 0) {
    return { status: "unknown", reason: "invalid_time" };
  }
  const relevant = new Map<string, RuleAssertionInput>();
  const matched = new Map<string, number>();
  for (const row of input.rules) {
    if ((row.status !== undefined && row.status !== "active") ||
        row.category !== "multiplier" || !applicable(row, input.atMs)) continue;
    let scope: ReturnType<typeof parseScope>;
    try {
      scope = parseScope(row.scopeJson);
    } catch {
      return { status: "unknown", reason: "invalid_scope" };
    }
    if (
      (scope.providerId !== undefined && scope.providerId !== input.providerId) ||
      (scope.modelId !== undefined && scope.modelId !== input.modelId) ||
      (scope.sourceKind !== undefined && scope.sourceKind !== input.sourceKind)
    ) {
      continue;
    }
    if (relevant.has(row.id) || row.id.length === 0 || row.id.length > MAX_RULE_ID) {
      return { status: "unknown", reason: "invalid_rule_graph" };
    }
    relevant.set(row.id, row);
    if (relevant.size > MAX_RULES) return { status: "unknown", reason: "rule_limit" };
  }
  const complete = new Set<string>();
  for (const row of relevant.values()) {
    const seen = new Set<string>();
    let node: RuleAssertionInput | undefined = row;
    while (node !== undefined && !complete.has(node.id)) {
      if (seen.has(node.id)) return { status: "unknown", reason: "invalid_rule_graph" };
      seen.add(node.id);
      node = node.supersedes === undefined ? undefined : relevant.get(node.supersedes);
    }
    for (const id of [...seen].reverse()) complete.add(id);
  }
  const superseded = new Set<string>();
  for (const id of [...complete].reverse()) {
    const row = relevant.get(id)!;
    if (superseded.has(id)) {
      if (row.supersedes !== undefined) superseded.add(row.supersedes);
      continue;
    }
    if (row.ruleFormat !== TARIFF_RULE_FORMAT) {
      return { status: "unknown", reason: "unsupported_rule_format" };
    }
    let value: ReturnType<typeof parseValue>;
    try {
      value = parseValue(row.valueJson);
    } catch {
      return { status: "unknown", reason: "invalid_rule_value" };
    }
    if (value.when !== undefined) {
      const verdict = evaluateTariffPredicate(value.when, {
        providerId: input.providerId,
        modelId: input.modelId,
        sourceKind: input.sourceKind,
        ...(input.predicateInputs ?? {}),
      });
      if (verdict === "unknown") return { status: "unknown", reason: "predicate_unknown" };
      if (!verdict) continue;
    }
    matched.set(row.id, value.factorScaled);
    if (row.supersedes !== undefined) {
      if (superseded.has(row.supersedes)) return { status: "unknown", reason: "conflicting_rules" };
      superseded.add(row.supersedes);
    }
  }
  const heads = [...matched];
  if (heads.length === 0) return { status: "none" };
  const factors = new Set(heads.map(([, factor]) => factor));
  if (factors.size !== 1) return { status: "unknown", reason: "conflicting_rules" };
  // Equal factors agree; retain one actual, deterministic assertion ID.
  const [id, factor] = heads.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)[0]!;
  return {
    status: "resolved",
    factorScaled: factor,
    ruleId: id,
  };
}

/** Combines two x10,000 scaled factors with one half-up rounding. */
export function combineScaledFactors(a: number, b: number): number | undefined {
  if (
    !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0
  ) {
    return undefined;
  }
  if (a === 0 || b === 0) return 0;
  const rounded = (BigInt(a) * BigInt(b) + 5_000n) / 10_000n;
  if (rounded === 0n || rounded > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(rounded);
}
