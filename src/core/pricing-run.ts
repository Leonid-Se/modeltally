// Pricing run use-case: walk stored revisions in ULID order, price
// each with the snapshot in effect at its timestamp, append immutable
// cost rows. Already-priced revisions under (norm, algo) are skipped,
// so reruns are idempotent; a new algo/snapshot appends new rows.
// Unknown rows are retried when new snapshots arrive. Pricing rules
// (reasoning, source pinning) come from the per-provider policy.

import type { TokenCount } from "../domain/tokens.js";
import { latestPlanVersionAt, type Plan } from "../domain/plans.js";
import type { SidecarDatabase } from "../storage/port.js";
import {
  PRICE_GENERATION,
  priceMessage,
  serializeCostLines,
  type PricingBasis,
} from "./pricing.js";
import { NORM_GENERATION } from "./token-shape-go.js";
import { policyForProvider } from "./policy.js";
import type { SidecarStorePort } from "./ports.js";
import type { CatalogSnapshot } from "./catalog.js";

export interface PricingRunReport {
  /** New FULL rows inserted (partial rows are not counted here). */
  readonly priced: number;
  /** New PARTIAL rows inserted. Disjoint from `priced`. */
  readonly partial: number;
  /** Retried partials already stored under the same PK (no-op). */
  readonly partialAlreadyPresent: number;
  /** `"kind:unit"` -> partial revisions with that unknown kind.
   * A revision with two unknown kinds counts in both (histogram). */
  readonly partialUnknownByKind: Readonly<Record<string, number>>;
  readonly unknown: number;
  readonly unknownByReason: Readonly<Record<string, number>>;
  readonly skippedAlreadyPriced: number;
  readonly plansPriced: number;
  /** Facts appended as superseding corrections (reprice runs). */
  readonly superseded: number;
}

export function runPricing(input: {
  readonly database: SidecarDatabase;
  readonly store: SidecarStorePort;
  readonly snapshots: readonly CatalogSnapshot[];
  readonly plans?: readonly Plan[];
  readonly batchSize?: number;
  /** Retroactive bootstrap pricing with the latest pinned snapshot. */
  readonly retroactive?: boolean;
  /** Cross-source fallback estimates (labelled, never quota-bearing). */
  readonly fallback?: boolean;
  /**
   * Recalculate already-priced revisions too: changed facts are appended
   * with `supersedes_fact_id` (old rows preserved, never double counted).
   */
  readonly reprice?: boolean;
}): PricingRunReport {
  const batchSize = input.batchSize ?? 500;
  let priced = 0;
  let partial = 0;
  let partialAlreadyPresent = 0;
  const partialUnknownByKind: Record<string, number> = {};
  let unknown = 0;
  let skipped = 0;
  let plansPriced = 0;
  let superseded = 0;
  const unknownByReason: Record<string, number> = {};

  const runBasis: PricingBasis = input.fallback === true
    ? "fallback_assumption"
    : input.retroactive === true
      ? "retroactive_estimate"
      : "at_time";

  // A strict run may supersede retroactive/fallback estimates (the
  // facts view then prefers at_time); a fallback run never replaces
  // an existing priced row of any basis.
  const acceptableBasis =
    input.fallback === true
      ? ["at_time", "retroactive_estimate", "fallback_assumption"]
      : input.retroactive === true
        ? ["at_time", "retroactive_estimate"]
        : ["at_time"];
  const ruleAssertions = input.database.transaction((tx) => input.store.listRuleAssertions(tx));
  const already = input.reprice === true
    ? new Set<string>()
    : input.database.transaction((tx) =>
        input.store.pricedRevisionKeys(tx, NORM_GENERATION, PRICE_GENERATION, acceptableBasis),
      );

  let after = "";
  for (;;) {
    const batch = input.database.transaction((tx) =>
      input.store.listRevisionsForPricing(tx, after, batchSize),
    );
    if (batch.length === 0) break;
    after = batch[batch.length - 1]?.revisionId ?? after;
    const toPrice = batch.filter((r) => !already.has(r.revisionId));
    skipped += batch.length - toPrice.length;
    if (toPrice.length === 0) continue;
    input.database.transaction((tx) => {
      function activeBasisForUnknown(
        revisionId: string,
        basis: PricingBasis | undefined,
        normError: boolean,
      ) {
        const candidates = basis !== undefined
          ? [basis]
          : [...acceptableBasis, ...(normError ? ["no_usage"] : [])];
        for (const candidate of candidates) {
          // A --reprice unknown must retract the head it replaces even
          // when that head is from an earlier calculation generation;
          // the retraction stays append-only and historical as-of views
          // still see the old fact up to the retraction time.
          const fact = input.store.activeFact(tx, revisionId, candidate);
          if (fact !== undefined) return { ...fact, basis: candidate as PricingBasis };
          const retracted = input.store.retractedFactId(tx, revisionId, candidate);
          if (retracted !== undefined) return { basis: candidate as PricingBasis, factId: retracted, retracted: true };
        }
        return undefined;
      }
      for (const rev of toPrice) {
        // Latest effective plan version for this provider at message
        // time (multiple tier plans must not mix denominators); ties
        // across plans are resolved deterministically, never by order.
        const planVersion = latestPlanVersionAt(
          (input.plans ?? []).filter((p) => p.providerId === rev.providerId),
          rev.timeCreatedMs,
        )?.version;
        const planFields =
          planVersion !== undefined ? { planVersionId: planVersion.id } : {};

        if (rev.normStatus === "error") {
          const activeError = input.reprice === true
            ? activeBasisForUnknown(rev.revisionId, undefined, true)
            : undefined;
          const retractedError = activeError?.factId ??
            (input.reprice === true
              ? input.store.retractedFactId(tx, rev.revisionId, activeError?.basis ?? runBasis, PRICE_GENERATION)
              : undefined);
          const inserted = input.store.insertPricingAttempt(tx, {
            revisionId: rev.revisionId,
            normVersion: NORM_GENERATION,
            algoVersion: PRICE_GENERATION,
            pricingBasis: activeError?.basis ?? runBasis,
            reason: "unknown_token_semantics",
            ...(retractedError !== undefined ? { supersedesFactId: retractedError } : {}),
          });
          if (inserted) {
            unknown++;
            if (activeError !== undefined && !activeError.retracted) superseded++;
            unknownByReason["unknown_token_semantics"] =
              (unknownByReason["unknown_token_semantics"] ?? 0) + 1;
          } else {
            skipped++;
          }
          continue;
        }

        const counts: TokenCount[] = rev.tokenCounts.map((t) => ({
          kind: t.kind as TokenCount["kind"],
          unit: t.unit as TokenCount["unit"],
          count: t.count,
        }));
        const policy = policyForProvider(rev.providerId ?? "");
        const result = priceMessage({
          counts,
          timestampMs: rev.timeCreatedMs,
          providerId: rev.providerId ?? "",
          modelId: rev.modelId ?? "",
          snapshots: input.snapshots,
          options: {
            reasoningUsesOutputRate: policy.reasoningUsesOutputRate,
            reasoningStatus: policy.reasoningStatus,
            catalogProviderId: policy.catalogProviderId,
            contextTierDefinition: policy.contextTierDefinition,
            applyTimeMultipliers: policy.peakAppliesToListUsd,
            ruleAssertions,
            ...(input.retroactive === true || input.fallback === true
              ? { snapshotMode: "latest" as const }
              : {}),
            ...(input.fallback === true ? { sourceMode: "fallback_latest" as const } : {}),
          },
        });
        if (result.status === "priced") {
          const linesJson = serializeCostLines({
            retroactive: result.retroactive ?? false,
            completeness: "full",
            lines: result.lines,
            unknownLines: [],
          });
          const active = input.store.activeFact(tx, rev.revisionId, result.pricingBasis, PRICE_GENERATION);
          // A head from an earlier generation is still a head of this
          // revision/basis: the new fact supersedes it, so generations
          // never leave two independent heads in one scope.
          const previousHead = active ?? input.store.activeFact(tx, rev.revisionId, result.pricingBasis);
          // If the previous fact was retracted by an unknown attempt, a
          // restored price supersedes that retracted fact (new identity),
          // so the old retraction cannot keep hiding the calculation.
          const retractedRestored = previousHead === undefined
            ? input.store.retractedFactId(tx, rev.revisionId, result.pricingBasis, PRICE_GENERATION)
            : undefined;
          const supersedesRestored = previousHead?.factId ?? retractedRestored;
          if (
            active !== undefined &&
            active.exactScaledUsd === result.exactScaledUsd &&
            (active.linesJson ?? "") === linesJson &&
            (active.snapshotId ?? "") === String(result.snapshotId ?? "") &&
            (active.planVersionId ?? "") === String(planVersion?.id ?? "")
          ) {
            skipped++;
          } else {
            const inserted = input.store.insertCostRow(tx, {
              revisionId: rev.revisionId,
              normVersion: NORM_GENERATION,
              algoVersion: PRICE_GENERATION,
              ...(result.snapshotId !== undefined ? { snapshotId: result.snapshotId } : {}),
              ...planFields,
              exactScaledUsd: result.exactScaledUsd,
              pricingBasis: result.pricingBasis,
              linesJson,
              ...(supersedesRestored !== undefined
                ? { supersedesFactId: supersedesRestored }
                : {}),
            });
            if (inserted) {
              priced++;
              if (previousHead !== undefined) superseded++;
              if (planVersion !== undefined) plansPriced++;
            } else {
              skipped++;
            }
          }
        } else if (result.status === "partial") {
          const linesJson = serializeCostLines({
            retroactive: result.retroactive ?? false,
            completeness: "partial",
            lines: result.lines,
            unknownLines: result.unknownLines,
          });
          const active = input.store.activeFact(tx, rev.revisionId, result.pricingBasis, PRICE_GENERATION);
          const previousHead = active ?? input.store.activeFact(tx, rev.revisionId, result.pricingBasis);
          const retractedRestored = previousHead === undefined
            ? input.store.retractedFactId(tx, rev.revisionId, result.pricingBasis, PRICE_GENERATION)
            : undefined;
          const supersedesRestored = previousHead?.factId ?? retractedRestored;
          if (
            active !== undefined &&
            active.exactScaledUsd === result.knownExactScaledUsd &&
            (active.linesJson ?? "") === linesJson &&
            (active.snapshotId ?? "") === String(result.snapshotId ?? "") &&
            (active.planVersionId ?? "") === String(planVersion?.id ?? "")
          ) {
            partialAlreadyPresent++;
          } else {
            const inserted = input.store.insertCostRow(tx, {
              revisionId: rev.revisionId,
              normVersion: NORM_GENERATION,
              algoVersion: PRICE_GENERATION,
              snapshotId: result.snapshotId,
              ...planFields,
              exactScaledUsd: result.knownExactScaledUsd,
              pricingBasis: result.pricingBasis,
              linesJson,
              ...(supersedesRestored !== undefined
                ? { supersedesFactId: supersedesRestored }
                : {}),
            });
            if (inserted) {
              partial++;
              if (previousHead !== undefined) superseded++;
              for (const u of result.unknownLines) {
                const key = `${u.kind}:${u.unit}`;
                partialUnknownByKind[key] = (partialUnknownByKind[key] ?? 0) + 1;
              }
            } else {
              partialAlreadyPresent++;
            }
          }
        } else {
          // An explicit reprice that now establishes unknown retracts
          // the previous active fact via an append-only attempt row: the
          // old fact stays stored for history but is no longer active.
          const activeUnknown = input.reprice === true
            ? activeBasisForUnknown(rev.revisionId, result.pricingBasis, false)
            : undefined;
          const unknownBasis = activeUnknown?.basis ?? result.pricingBasis ?? runBasis;
          const retracted = activeUnknown?.factId ??
            (input.reprice === true
              ? input.store.retractedFactId(tx, rev.revisionId, unknownBasis, PRICE_GENERATION)
              : undefined);
          const inserted = input.store.insertPricingAttempt(tx, {
            revisionId: rev.revisionId,
            normVersion: NORM_GENERATION,
            algoVersion: PRICE_GENERATION,
            ...(result.snapshotId !== undefined ? { snapshotId: result.snapshotId } : {}),
            pricingBasis: unknownBasis,
            reason: result.reason,
            ...(retracted !== undefined ? { supersedesFactId: retracted } : {}),
          });
          if (inserted) {
            unknown++;
            if (activeUnknown !== undefined && !activeUnknown.retracted) superseded++;
            unknownByReason[result.reason] = (unknownByReason[result.reason] ?? 0) + 1;
          } else {
            skipped++;
          }
        }
      }
    });
    if (batch.length < batchSize) break;
  }
  return {
    priced,
    partial,
    partialAlreadyPresent,
    partialUnknownByKind,
    unknown,
    unknownByReason,
    skippedAlreadyPriced: skipped,
    plansPriced,
    superseded,
  };
}
