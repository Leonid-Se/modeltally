// Recommendation ranking over stored outcomes (extracted verbatim
// from the CLI; plugin design §6.2). Pure: the CLI and the plugin
// status tool share this ranking, including the untagged-failure
// aggregate automatic outcomes need because they carry no
// taskClass (see computeRecommendations).

import type { StoredOutcome } from "./ports.js";
import type { PrivacyInfo } from "./privacy.js";

export interface RecommendGroup {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly taskClass?: string;
  readonly successes: number;
  readonly failures: number;
  readonly total: number;
  readonly outcomesSeen: number;
  readonly effectiveSuccessesScaled: string;
  readonly effectiveTotalScaled: string;
  readonly successRatePercentScaled: bigint;
  readonly status: "advise" | "shadow";
  readonly sources: { readonly manual: number; readonly automatic: number };
  readonly noPositiveEvidence?: boolean;
  /** Privacy classification + applied level (eligible wrapper only). */
  readonly privacy?: PrivacyInfo;
  /** Untagged evidence for this provider/model/variant, across task classes. */
  readonly untaggedFailures?: UntaggedFailureAggregate;
  /**
   * Whether the host's own model catalog lists this model. Absent when
   * no host catalog was supplied; never guessed from a price catalog.
   */
  readonly hostAllowed?: boolean;
}

export interface UntaggedFailureAggregate {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly failures: number;
  readonly successes: number;
  readonly total: number;
}

export interface RecommendResult {
  readonly groups: readonly RecommendGroup[];
  readonly untaggedFailures: readonly UntaggedFailureAggregate[];
}

const SAMPLE_CAP = 50;
const HALF_LIFE_MS = 90 * 86400_000;

function modelVariantKey(scope: Pick<RecommendGroup, "providerId" | "modelId" | "variant">): string {
  return JSON.stringify([scope.providerId, scope.modelId, scope.variant]);
}

/**
 * Rank outcomes per (provider, model, variant, taskClass) group.
 * `outcomes` must be in recorded_at DESC order (as listOutcomes
 * returns). Latest verdict per (device,message,signal) wins; a
 * manual mark supersedes automatic evidence for the same message
 * before the per-group sample cap. Advise requires >=2 successes
 * AND at least half effective (90d half-life decay) weight
 * successful, with a non-zero effective total.
 *
 * Automatic outcomes carry no taskClass, so a task-class filter
 * would silently drop automatic failures entirely. They stay
 * visible as `untaggedFailures`: a per-(provider, model, variant)
 * aggregate over untagged automatic outcomes (computed regardless
 * of the task filter; empty under manualOnly), surfaced next to
 * the groups they could block. Assigning automatic signals a real
 * task class remains an owner decision, out of scope here.
 */
export function computeRecommendations(
  outcomes: readonly StoredOutcome[],
  nowMs: number,
  opts?: { readonly taskClass?: string; readonly manualOnly?: boolean },
): RecommendResult {
  const taskFilter = opts?.taskClass;
  // Latest verdict per (device,message,signal) wins: a corrected
  // manual mark supersedes the earlier one instead of adding.
  const seenMsgSignal = new Set<string>();
  const effectiveOutcomes = outcomes.filter((o) => {
    if (o.messageId === undefined) return true;
    const k = `${o.deviceId ?? ""}\u0000${o.messageId}\u0000${o.signal}`;
    if (seenMsgSignal.has(k)) return false;
    seenMsgSignal.add(k);
    return true;
  });
  // A manual mark supersedes automatic evidence for the same
  // message, applied BEFORE the per-group sample cap below so
  // automatic failures cannot evict older manual successes.
  const manualKeys = new Set<string>();
  for (const o of effectiveOutcomes) {
    if (o.signal === "manual_mark" && o.messageId !== undefined) {
      manualKeys.add(`${o.deviceId ?? ""}\u0000${o.messageId}`);
    }
  }
  let countedOutcomes = effectiveOutcomes.filter(
    (o) =>
      o.source !== "automatic" ||
      o.messageId === undefined ||
      !manualKeys.has(`${o.deviceId ?? ""}\u0000${o.messageId}`),
  );
  if (opts?.manualOnly === true) {
    countedOutcomes = countedOutcomes.filter((o) => o.source === "manual");
  }
  // Untagged automatic aggregate: independent of the task filter,
  // so filtered views never silently lose automatic failures.
  const untaggedByKey = new Map<string, UntaggedFailureAggregate & { failures: number }>();
  for (const o of countedOutcomes) {
    if (o.source !== "automatic" || o.taskClass !== undefined) continue;
    const key = modelVariantKey(o);
    const prev = untaggedByKey.get(key) ?? {
      providerId: o.providerId,
      modelId: o.modelId,
      ...(o.variant !== undefined ? { variant: o.variant } : {}),
      failures: 0,
      successes: 0,
      total: 0,
    };
    untaggedByKey.set(key, {
      ...prev,
      failures: prev.failures + (o.verdict === "failure" ? 1 : 0),
      successes: prev.successes + (o.verdict === "success" ? 1 : 0),
      total: prev.total + 1,
    });
  }
  const untaggedFailures = [...untaggedByKey.values()].sort(
    (a, b) =>
      b.failures - a.failures ||
      a.providerId.localeCompare(b.providerId) ||
      a.modelId.localeCompare(b.modelId) ||
      (a.variant ?? "").localeCompare(b.variant ?? ""),
  );
  const byKey = new Map<string, StoredOutcome[]>();
  for (const o of countedOutcomes) {
    if (taskFilter !== undefined && o.taskClass !== taskFilter) continue;
    const key = `${modelVariantKey(o)}\u0000${o.taskClass ?? ""}`;
    const list = byKey.get(key) ?? [];
    list.push(o);
    byKey.set(key, list);
  }
  const ranked = [...byKey.values()].map((list): RecommendGroup => {
    // Outcomes are recorded_at DESC: cap to the most recent
    // SAMPLE_CAP, then apply recency decay (half-life 90d).
    const capped = list.slice(0, SAMPLE_CAP);
    let successes = 0;
    let effSuccess = 0n;
    let effTotal = 0n;
    let manualCount = 0;
    let automaticCount = 0;
    for (const o of capped) {
      if (o.source === "automatic") automaticCount++;
      else manualCount++;
      const ageMs = Math.max(0, nowMs - o.recordedAtMs);
      const weightScaled = BigInt(Math.round(Math.pow(0.5, ageMs / HALF_LIFE_MS) * 1000));
      effTotal += weightScaled;
      if (o.verdict === "success") {
        successes++;
        effSuccess += weightScaled;
      }
    }
    const rate =
      effTotal === 0n ? 0n : (effSuccess * 100_000_000n) / effTotal;
    const first = list[0]!;
    const untagged = untaggedByKey.get(modelVariantKey(first));
    return {
      providerId: first.providerId,
      modelId: first.modelId,
      ...(first.variant !== undefined ? { variant: first.variant } : {}),
      ...(first.taskClass !== undefined ? { taskClass: first.taskClass } : {}),
      successes,
      failures: capped.length - successes,
      total: capped.length,
      outcomesSeen: list.length,
      effectiveSuccessesScaled: effSuccess.toString(),
      effectiveTotalScaled: effTotal.toString(),
      successRatePercentScaled: rate,
      // Advise requires >=2 successes AND at least half effective
      // weight successful; anything else stays shadow. A zero
      // effective total (all weights rounded away) is never
      // advise: 0 >= 0 must not pass as a 50% success rate.
      status:
        successes >= 2 && effTotal > 0n && effSuccess * 2n >= effTotal
          ? ("advise" as const)
          : ("shadow" as const),
      sources: { manual: manualCount, automatic: automaticCount },
      ...(untagged !== undefined ? { untaggedFailures: untagged } : {}),
      ...(successes === 0 && automaticCount > 0
        ? { noPositiveEvidence: true }
        : {}),
    };
  }).sort((a, b) =>
    b.total - a.total ||
    (a.successRatePercentScaled < b.successRatePercentScaled
      ? 1
      : a.successRatePercentScaled > b.successRatePercentScaled
        ? -1
        : a.providerId.localeCompare(b.providerId) ||
          a.modelId.localeCompare(b.modelId) ||
          (a.variant ?? "").localeCompare(b.variant ?? "") ||
          (a.taskClass ?? "").localeCompare(b.taskClass ?? "")),
  );
  return { groups: ranked, untaggedFailures };
}
