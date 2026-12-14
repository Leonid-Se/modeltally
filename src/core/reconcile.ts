// Reconciliation against provider usage, at account scope.
// Computed shares are derived from stored costs (native units) via
// catalog denominators; provider percents come from /usage. Coverage
// names which devices' data are included — an incomplete local sum is
// labelled, never presented as drift. All percents are scaled by 1e6
// (100% = 100_000_000). Tolerance is ±2 percentage points.

import type { DeviceId } from "../domain/identity.js";
import type { Plan } from "../domain/plans.js";
import { catalogProviderIdFor } from "./policy.js";

/** Provider window usage as normalized by usage adapters (e.g. Go /usage). */
export interface ProviderWindowUsage {
  readonly key: string;
  readonly status: string;
  readonly percent: number;
  readonly resetsAtMs?: number;
}

export interface ProviderUsageSnapshot {
  readonly capturedAtMs: number;
  readonly windows: readonly ProviderWindowUsage[];
}
import {
  quotaSharePercentScaled,
  exactScaledToUsdMicrosRounded,
} from "./pricing.js";
import type { CatalogSnapshot } from "./catalog.js";
import { resolveCatalogModel } from "./catalog.js";

export const PERCENT_SCALE = 1_000_000n;
export const TOLERANCE_PERCENT_SCALED = 2n * PERCENT_SCALE;

export interface Coverage {
  readonly devicesIncluded: readonly DeviceId[];
  readonly complete: boolean;
}

export interface ModelShareRow {
  readonly providerId: string;
  readonly modelId: string;
  readonly computedSharePercentScaled: bigint;
  readonly providerSharePercentScaled?: bigint;
  readonly diffPercentScaled?: bigint;
  readonly withinTolerance?: boolean;
  /** True when coverage is incomplete: comparison is provisional, no tolerance verdict. */
  readonly provisional?: boolean;
}

export interface WindowReconcileRow {
  readonly windowKey: string;
  /** Absent when this window was not computed (never fabricated as 0). */
  readonly computedPercentScaled?: bigint;
  readonly providerPercentScaled?: bigint;
  /** Provider percents are floored integers upstream: true value in [lower, upper). */
  readonly providerPercentLowerScaled?: bigint;
  readonly providerPercentUpperExclusiveScaled?: bigint;
  readonly diffPercentScaled?: bigint;
  readonly withinTolerance?: boolean;
  readonly provisional?: boolean;
  readonly coverage: Coverage;
}

function absBigint(v: bigint): bigint {
  return v < 0n ? -v : v;
}

export interface ShareFact {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly exactScaledUsd: bigint;
  readonly snapshotId?: string;
  readonly pricingBasis?: string;
  readonly planVersionId?: string;
}

/** Tier key for a fact: its attributed plan version wins over the caller default. */
function tierKeyForFact(
  fact: ShareFact,
  plans: readonly Plan[] | undefined,
  fallbackTierKey: string,
): string {
  if (fact.planVersionId !== undefined && plans !== undefined) {
    for (const plan of plans) {
      for (const version of plan.versions) {
        if (version.id === fact.planVersionId) return version.tierKey;
      }
    }
  }
  return fallbackTierKey;
}

/** Monthly-allowance share (percent scaled by 1e6) of one priced fact. */
export function factQuotaShareScaled(
  fact: ShareFact,
  snapshots: readonly CatalogSnapshot[],
  tierKey: string,
  plans?: readonly Plan[],
): bigint | undefined {
  if (fact.providerId === undefined || fact.modelId === undefined) return undefined;
  // Fallback estimates never contribute to quota share, whatever
  // snapshot priced them.
  if (fact.pricingBasis === "fallback_assumption") return undefined;
  // No silent snapshot substitution: the fact's own snapshot must be
  // present, and only Go-source facts carry quota denominators.
  const snapshot = snapshots.find((s) => s.id === fact.snapshotId);
  if (snapshot === undefined || snapshot.sourceKind !== "go") return undefined;
  const model = resolveCatalogModel(
    snapshot,
    catalogProviderIdFor(fact.providerId),
    fact.modelId,
  );
  const denominator =
    model?.goMonthlyUsageUsdMicros?.[tierKeyForFact(fact, plans, tierKey)];
  if (denominator === undefined || denominator <= 0n) return undefined;
  return quotaSharePercentScaled(fact.exactScaledUsd, denominator);
}

/**
 * Converts a monthly-allowance share to the percent of a capped window
 * consumed (window cap is `capPercent` of the monthly allowance).
 * Percent scaled by 1e6 throughout.
 */
export function windowPercentFromMonthlyShare(
  monthlySharePercentScaled: bigint,
  capPercent: number,
): bigint {
  const capScaled = BigInt(Math.round(capPercent * 1_000_000));
  if (capScaled <= 0n) throw new RangeError("reconcile: capPercent must be positive");
  return (monthlySharePercentScaled * 100_000_000n) / capScaled;
}

/** Per-model computed quota shares from priced facts in a window. */
export function computedModelShares(input: {
  readonly facts: ReadonlyArray<ShareFact>;
  readonly snapshots: readonly CatalogSnapshot[];
  readonly tierKey: string;
  readonly plans?: readonly Plan[];
}): ModelShareRow[] {
  const byModel = new Map<string, bigint>();
  for (const fact of input.facts) {
    const share = factQuotaShareScaled(fact, input.snapshots, input.tierKey, input.plans);
    if (share === undefined) continue;
    const key = `${fact.providerId}\u0000${fact.modelId}`;
    byModel.set(key, (byModel.get(key) ?? 0n) + share);
  }
  const rows: ModelShareRow[] = [];
  for (const [key, share] of byModel) {
    const [providerId, modelId] = key.split("\u0000");
    rows.push({
      providerId: providerId as string,
      modelId: modelId as string,
      computedSharePercentScaled: share,
    });
  }
  rows.sort((a, b) => (a.computedSharePercentScaled > b.computedSharePercentScaled ? -1 : 1));
  return rows;
}

/**
 * Compares computed per-model shares with a provider per-model
 * breakdown (percent scaled by 1e6). Used by golden/synthetic checks
 * and any future provider that publishes per-model usage.
 */
export function reconcileModelShares(input: {
  readonly computed: readonly ModelShareRow[];
  readonly providerByModel: ReadonlyMap<string, bigint>;
  readonly coverage: Coverage;
}): ModelShareRow[] {
  return input.computed.map((row) => {
    const provider = input.providerByModel.get(`${row.providerId}\u0000${row.modelId}`);
    if (provider === undefined) return row;
    const diff = row.computedSharePercentScaled - provider;
    if (!input.coverage.complete) {
      // Incomplete coverage can never prove drift within tolerance.
      return {
        ...row,
        providerSharePercentScaled: provider,
        diffPercentScaled: diff,
        provisional: true,
      };
    }
    return {
      ...row,
      providerSharePercentScaled: provider,
      diffPercentScaled: diff,
      withinTolerance: absBigint(diff) <= TOLERANCE_PERCENT_SCALED,
    };
  });
}

/**
 * Compares computed window percents (account scope) with /usage
 * windows. Window keys map directly: rolling/weekly/monthly.
 */
export function reconcileWindows(input: {
  readonly computedByWindow: Readonly<Record<string, bigint>>;
  readonly provider: ProviderUsageSnapshot;
  readonly coverage: Coverage;
}): WindowReconcileRow[] {
  const rows: WindowReconcileRow[] = [];
  for (const window of input.provider.windows) {
    const providerScaled = BigInt(Math.round(window.percent * 1_000_000));
    // Go /usage percents are floored integers upstream: the true
    // value lies in [percent, percent+1) percentage points.
    const intervalFields =
      Number.isInteger(window.percent)
        ? {
            providerPercentLowerScaled: providerScaled,
            providerPercentUpperExclusiveScaled: providerScaled + PERCENT_SCALE,
          }
        : {};
    if (!(window.key in input.computedByWindow)) {
      // Not computed: report provider-only, never a fabricated zero.
      rows.push({
        windowKey: window.key,
        providerPercentScaled: providerScaled,
        ...intervalFields,
        coverage: input.coverage,
      });
      continue;
    }
    const computed = input.computedByWindow[window.key] as bigint;
    const diff = computed - providerScaled;
    if (!input.coverage.complete) {
      rows.push({
        windowKey: window.key,
        computedPercentScaled: computed,
        providerPercentScaled: providerScaled,
        ...intervalFields,
        diffPercentScaled: diff,
        provisional: true,
        coverage: input.coverage,
      });
      continue;
    }
    rows.push({
      windowKey: window.key,
      computedPercentScaled: computed,
      providerPercentScaled: providerScaled,
      ...intervalFields,
      diffPercentScaled: diff,
      withinTolerance: absBigint(diff) <= TOLERANCE_PERCENT_SCALED,
      coverage: input.coverage,
    });
  }
  return rows;
}

/** Facts excluded from quota shares (no denominator / fallback / missing snapshot). */
export function countExcludedFromQuota(
  facts: readonly ShareFact[],
  snapshots: readonly CatalogSnapshot[],
  tierKey: string,
  plans?: readonly Plan[],
): number {
  let excluded = 0;
  for (const fact of facts) {
    if (factQuotaShareScaled(fact, snapshots, tierKey, plans) === undefined) excluded++;
  }
  return excluded;
}

/** Total computed monthly share (sum of per-model shares), percent scaled. */
export function totalComputedShare(rows: readonly ModelShareRow[]): bigint {
  let total = 0n;
  for (const row of rows) total += row.computedSharePercentScaled;
  return total;
}

export { exactScaledToUsdMicrosRounded };
