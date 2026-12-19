// Selection and manifest for a single revision. The caller supplies
// normalized, validated fact metadata; this module does not price.
import { selectCorrectionAsOf, type CorrectionFact } from "./tariff-corrections.js";

export interface ProjectionFact extends CorrectionFact {
  readonly completeness: "full" | "partial";
  /** Local time a retraction attempt hid this fact (single timestamp today). */
  readonly retractedAtMs?: number;
}

export type ProjectionResult =
  | {
      readonly status: "selected";
      readonly fact: ProjectionFact;
      readonly manifest: {
        readonly revisionId: string;
        readonly factId: string;
        readonly basis: string;
        readonly asOfMs: number;
        readonly clock: "accepted" | "recorded";
      };
    }
  | { readonly status: "unknown"; readonly reason: "no_fact" | "invalid_graph" | "conflict" | "invalid_basis" };

const BASIS_ORDER = ["at_time", "retroactive_estimate", "fallback_assumption"] as const;

/** Basis ranking precedes completeness. A conflicted higher basis
 * cannot be replaced with a seemingly complete lower-quality one. */
export function selectProjectionAsOf(input: {
  readonly revisionId: string;
  readonly facts: readonly ProjectionFact[];
  readonly asOfMs: number;
  readonly clock: "accepted" | "recorded";
  readonly usage: "positive" | "none" | "unknown";
}): ProjectionResult {
  if (input.revisionId.length === 0 || !Number.isSafeInteger(input.asOfMs)) {
    return { status: "unknown", reason: "invalid_graph" };
  }
  const ids = new Set<string>();
  const byBasis = new Map<string, ProjectionFact[]>();
  for (const fact of input.facts) {
    if (fact.revisionId !== input.revisionId || ids.has(fact.id)) {
      return { status: "unknown", reason: "invalid_graph" };
    }
    ids.add(fact.id);
    if (!(BASIS_ORDER as readonly string[]).includes(fact.basis) && fact.basis !== "no_usage") {
      return { status: "unknown", reason: "invalid_basis" };
    }
    if (fact.completeness !== "full" && fact.completeness !== "partial") {
      return { status: "unknown", reason: "invalid_graph" };
    }
    const group = byBasis.get(fact.basis) ?? [];
    group.push(fact);
    byBasis.set(fact.basis, group);
  }
  const order: readonly string[] = input.usage === "none" ? ["no_usage", ...BASIS_ORDER] : BASIS_ORDER;
  for (const basis of order) {
    const facts = byBasis.get(basis);
    if (facts === undefined) continue;
    // retractedAtMs is a LOCAL retraction time: it may hide a fact only
    // in the accepted-clock view, never in the source-recorded one.
    const hiddenIds = new Set(
      input.clock === "accepted"
        ? facts
            .filter((fact) => fact.retractedAtMs !== undefined && fact.retractedAtMs <= input.asOfMs)
            .map((fact) => fact.id)
        : [],
    );
    const selection = selectCorrectionAsOf({
      facts,
      asOfMs: input.asOfMs,
      clock: input.clock,
      ...(hiddenIds.size > 0 ? { hiddenIds } : {}),
    });
    if (selection.status === "unknown") {
      if (selection.reason === "no_fact") continue;
      return selection;
    }
    const fact = facts.find((candidate) => candidate.id === selection.fact.id) as ProjectionFact;
    return {
      status: "selected",
      fact,
      manifest: {
        revisionId: input.revisionId, factId: fact.id, basis,
        asOfMs: input.asOfMs, clock: input.clock,
      },
    };
  }
  return { status: "unknown", reason: "no_fact" };
}
