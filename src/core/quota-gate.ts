// Quota gate (plugin design §4–§6): pure evaluation of provider
// window percents against warn/block thresholds, snapshot fetching
// and caching behind ports, and the evaluation journal record
// shape + aggregator. The plugin supplies the fetcher (Go /usage
// with resolved key) and the cache file; this module decides and
// never touches OpenCode APIs or the sidecar.

import {
  flooredPercentOf,
  percentFloorScaled,
  type ProviderUsageSnapshot,
} from "./reconcile.js";

export type GateMode = "warn" | "block" | "observe" | "off";
export type GateDecision = "allow" | "warn" | "block";
export type GateWindowState = "usable" | "fresh_no_reset" | "blind" | "absent";

export interface QuotaWindowPolicy {
  readonly key: string;
  readonly required: boolean;
}

export interface QuotaSourcePolicy {
  readonly providerId: string;
  readonly windows: readonly QuotaWindowPolicy[];
  readonly spendWindows: readonly string[];
}

/** v1 registers only Go: rolling/weekly required, monthly optional. */
export const GO_QUOTA_POLICY: QuotaSourcePolicy = {
  providerId: "opencode-go",
  windows: [
    { key: "rolling", required: true },
    { key: "weekly", required: true },
    { key: "monthly", required: false },
  ],
  spendWindows: ["rolling", "weekly", "monthly"],
};

export interface GateThresholds {
  readonly warnRemainingPercent: number;
  readonly blockRemainingPercent: number;
}

export interface CacheIdentity {
  /** Origin + path, sanitised: never userinfo, query or fragment. */
  readonly endpointUrl: string;
  /**
   * Opaque short hash of the FULL request URL. The sanitised URL alone
   * cannot distinguish two endpoints that differ only in query, which
   * may select a different tenant or answer; the hash distinguishes
   * them without storing the (possibly secret) query text.
   */
  readonly endpointFingerprint?: string;
  readonly keySource: string;
  readonly sourceDbPath?: string;
  readonly credentialLabel?: string;
}

export interface UsageCacheEntry {
  readonly identity: CacheIdentity;
  readonly snapshot?: ProviderUsageSnapshot;
  readonly fetchedAtMs?: number;
  readonly expiresAtMs?: number;
  readonly lastError?: { readonly kind: string; readonly atMs: number };
}

export interface UsageFetcherPort {
  fetch(input: {
    readonly nowMs: number;
    readonly signal?: AbortSignal;
  }): Promise<ProviderUsageSnapshot>;
}

export interface UsageCachePort {
  load(identity: CacheIdentity, nowMs: number, ttlMs: number, negativeCacheMs: number, signal?: AbortSignal): Promise<UsageCacheEntry | undefined>;
  save(entry: UsageCacheEntry): Promise<void>;
}

export interface GateSnapshotResult {
  readonly snapshot?: ProviderUsageSnapshot;
  /** Age of a stale-served snapshot in ms (0 when fresh). */
  readonly staleAgeMs?: number;
  readonly errorKind?: string;
}

export function cacheIdentityEquals(a: CacheIdentity, b: CacheIdentity): boolean {
  return (
    a.endpointUrl === b.endpointUrl &&
    a.endpointFingerprint === b.endpointFingerprint &&
    a.keySource === b.keySource &&
    a.sourceDbPath === b.sourceDbPath &&
    a.credentialLabel === b.credentialLabel
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 8_640_000_000_000_000;
}

function validCacheIdentity(identity: unknown): identity is CacheIdentity {
  if (!isRecord(identity) || !isNonEmptyString(identity.endpointUrl) || !isNonEmptyString(identity.keySource) ||
      (identity.endpointFingerprint !== undefined &&
        (typeof identity.endpointFingerprint !== "string" || !/^[0-9a-f]{16,64}$/.test(identity.endpointFingerprint))) ||
      (identity.sourceDbPath !== undefined && !isNonEmptyString(identity.sourceDbPath)) ||
      (identity.credentialLabel !== undefined && typeof identity.credentialLabel !== "string")) {
    return false;
  }
  try {
    const url = new URL(identity.endpointUrl);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" && url.password === "" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

function isErrorKind(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value);
}

function validSnapshot(s: unknown): s is ProviderUsageSnapshot {
  if (!isRecord(s) || !validTime(s.capturedAtMs)) return false;
  if (!Array.isArray(s.windows) || s.windows.length === 0) return false;
  return s.windows.every(
    (w) =>
      isRecord(w) &&
      isNonEmptyString(w.key) &&
      typeof w.status === "string" &&
      typeof w.percent === "number" &&
      Number.isFinite(w.percent) &&
      w.percent >= 0 &&
      w.percent <= 100 &&
      (w.resetsAtMs === undefined || validTime(w.resetsAtMs)),
  );
}

export function validatedUsageCacheEntry(
  entry: unknown, nowMs: number, identity?: CacheIdentity,
): UsageCacheEntry | undefined {
  if (!isRecord(entry) || !validCacheIdentity(entry.identity)) return undefined;
  if (identity !== undefined && !cacheIdentityEquals(entry.identity, identity)) {
    return undefined;
  }
  const { snapshot, fetchedAtMs, expiresAtMs, lastError } = entry;
  if (fetchedAtMs !== undefined && !validTime(fetchedAtMs)) return undefined;
  if (snapshot !== undefined &&
      (!validSnapshot(snapshot) || (fetchedAtMs !== undefined && fetchedAtMs !== snapshot.capturedAtMs))) {
    return undefined;
  }
  const capturedAtMs = fetchedAtMs ?? snapshot?.capturedAtMs;
  if (capturedAtMs !== undefined && (!validTime(capturedAtMs) || capturedAtMs > nowMs + 60_000)) {
    return undefined;
  }
  if (expiresAtMs !== undefined && !validTime(expiresAtMs)) return undefined;
  if (lastError !== undefined &&
      (!isRecord(lastError) || !isErrorKind(lastError.kind) ||
        !validTime(lastError.atMs) || lastError.atMs > nowMs + 60_000)) {
    return undefined;
  }
  if (snapshot === undefined && lastError === undefined) return undefined;
  return entry as unknown as UsageCacheEntry;
}

/** Compare only entries already validated for the same identity. */
export function compareUsageCacheEntries(a: UsageCacheEntry, b: UsageCacheEntry): number {
  const observedAt = (entry: UsageCacheEntry) =>
    entry.fetchedAtMs ?? entry.snapshot?.capturedAtMs ?? entry.lastError?.atMs ?? 0;
  return observedAt(a) - observedAt(b) || (a.lastError?.atMs ?? 0) - (b.lastError?.atMs ?? 0);
}

export function isFreshUsageCacheEntry(entry: UsageCacheEntry | undefined, nowMs: number, ttlMs: number): boolean {
  if (entry?.snapshot === undefined) return false;
  const ageMs = nowMs - entry.snapshot.capturedAtMs;
  return ageMs >= 0 && ageMs < ttlMs &&
    !entry.snapshot.windows.some((w) => w.resetsAtMs !== undefined && w.resetsAtMs <= nowMs);
}

export function isFreshUsageError(entry: UsageCacheEntry | undefined, nowMs: number, ttlMs: number): boolean {
  const atMs = entry?.lastError?.atMs;
  return atMs !== undefined && atMs <= nowMs && nowMs - atMs < ttlMs;
}

/**
 * Cache-only snapshot for callers that must not fetch (plugin
 * status tool): identity-matching, valid, within hard staleness.
 */
export function snapshotFromCacheEntry(
  entry: UsageCacheEntry | undefined,
  identity: CacheIdentity,
  nowMs: number,
  hardStaleMs: number,
  ttlMs: number,
): GateSnapshotResult | undefined {
  entry = validatedUsageCacheEntry(entry, nowMs, identity);
  if (entry === undefined) return undefined;
  const error = entry.lastError !== undefined && entry.lastError.atMs <= nowMs
    ? { errorKind: entry.lastError.kind }
    : undefined;
  if (entry.snapshot === undefined) return error;
  const ageMs = nowMs - entry.snapshot.capturedAtMs;
  if (ageMs < 0 || ageMs > hardStaleMs) return error;
  const staleAgeMs = isFreshUsageCacheEntry(entry, nowMs, ttlMs) ? 0 : ageMs;
  return { snapshot: entry.snapshot, staleAgeMs, ...error };
}

function errorKindOf(err: unknown): string {
  if (err !== null && typeof err === "object") {
    const kind = (err as { kind?: unknown }).kind;
    if (isErrorKind(kind)) return kind;
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return "timeout";
  }
  return "fetch_failed";
}

/**
 * Resolve a usable snapshot for gating (§5.2): identity-bound cache
 * with TTL, hard staleness, negative caching and monotonic saves.
 * Cache I/O is best-effort: a load/save failure never discards a
 * valid fetch and never throws out of this function for cache
 * reasons. The caller owns single-flight and enforces the deadline.
 */
export async function getGateSnapshot(input: {
  readonly fetcher: UsageFetcherPort;
  readonly cache: UsageCachePort;
  readonly identity: CacheIdentity;
  readonly nowMs: number;
  readonly ttlMs: number;
  readonly hardStaleMs: number;
  readonly negativeCacheMs: number;
  readonly signal?: AbortSignal;
}): Promise<GateSnapshotResult> {
  const { nowMs, ttlMs, hardStaleMs, negativeCacheMs, identity } = input;
  let entry: UsageCacheEntry | undefined;
  try {
    entry = validatedUsageCacheEntry(await input.cache.load(identity, nowMs, ttlMs, negativeCacheMs), nowMs, identity);
  } catch {
    entry = undefined;
  }
  const snapshot = entry?.snapshot;
  const ageMs = snapshot === undefined ? undefined : nowMs - snapshot.capturedAtMs;
  // Freshness is age-based (stored expiresAtMs is advisory only and
  // never extends past hard staleness), and a snapshot whose window
  // already reset is never fresh (§5.2 rule 3) — refetch instead.
  if (
    snapshot !== undefined &&
    ageMs !== undefined &&
    ageMs <= hardStaleMs &&
    isFreshUsageCacheEntry(entry, nowMs, ttlMs)
  ) {
    return { snapshot, staleAgeMs: 0 };
  }
  const lastError = entry?.lastError;
  const staleUsable =
    snapshot !== undefined && ageMs !== undefined && ageMs >= 0 && ageMs <= hardStaleMs
      ? snapshot
      : undefined;
  if (lastError !== undefined && isFreshUsageError(entry, nowMs, negativeCacheMs)) {
    return staleUsable !== undefined
      ? { snapshot: staleUsable, staleAgeMs: ageMs ?? 0, errorKind: lastError.kind }
      : { errorKind: lastError.kind };
  }
  // Monotonic save: re-read at save time so a later-completing
  // older fetch cannot clobber a newer stored observation (the
  // file cache re-checks again at write time for cross-process
  // races). Save failures are best-effort.
  const saveMonotonic = async (candidate: UsageCacheEntry): Promise<void> => {
    let current: UsageCacheEntry | undefined;
    try {
      current = validatedUsageCacheEntry(await input.cache.load(identity, nowMs, ttlMs, negativeCacheMs), nowMs, identity);
    } catch {
      current = undefined;
    }
    if (current !== undefined && compareUsageCacheEntries(current, candidate) > 0) return;
    await input.cache.save(candidate);
  };
  try {
    const fresh = await input.fetcher.fetch({
      nowMs,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (!validSnapshot(fresh) || !validTime(nowMs) || fresh.capturedAtMs !== nowMs) {
      throw Object.assign(new Error("go usage: invalid snapshot"), { kind: "invalid_payload" });
    }
    const newEntry: UsageCacheEntry = {
      identity,
      snapshot: fresh,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    try {
      await saveMonotonic(newEntry);
    } catch {
      // Best-effort: the fresh result stands regardless.
    }
    return { snapshot: fresh, staleAgeMs: 0 };
  } catch (err) {
    const kind = errorKindOf(err);
    try {
      const negEntry: UsageCacheEntry = {
        identity,
        ...(snapshot !== undefined ? { snapshot } : {}),
        ...(entry?.fetchedAtMs !== undefined ? { fetchedAtMs: entry.fetchedAtMs } : {}),
        ...(entry?.expiresAtMs !== undefined ? { expiresAtMs: entry.expiresAtMs } : {}),
        lastError: { kind, atMs: nowMs },
      };
      await saveMonotonic(negEntry);
    } catch {
      // Best-effort negative caching.
    }
    return staleUsable !== undefined
      ? { snapshot: staleUsable, staleAgeMs: ageMs ?? 0, errorKind: kind }
      : { errorKind: kind };
  }
}

export interface GateEvaluation {
  readonly decision: GateDecision;
  readonly reason: string;
  readonly partialBlind: boolean;
  readonly tightestWindow?: string;
  readonly remainingBoundsByWindow: Readonly<Record<string, bigint>>;
  readonly windowStates: Readonly<Record<string, GateWindowState>>;
  /** Reset instants for usable windows (entry/status text only; never journalled). */
  readonly resetsAtByWindow: Readonly<Record<string, number>>;
  /** Snapshot window keys the policy does not handle (preserved, never gated on). */
  readonly unhandledWindows: readonly string[];
  readonly observedAtMs?: number;
  readonly staleAgeMs?: number;
}

export function validGateThresholds(thresholds: unknown): thresholds is GateThresholds {
  if (!isRecord(thresholds)) return false;
  const { warnRemainingPercent: warn, blockRemainingPercent: block } = thresholds;
  return typeof warn === "number" && warn > 0 && warn <= 100 &&
    typeof block === "number" && block >= 0 && block < warn;
}

/**
 * Pure gate decision over one snapshot (§4.2 decision table).
 * Unknown data (no snapshot) is `quota_unknown` with decision
 * `allow` — callers layer mode behaviour (blind entry / journal)
 * on the reason. A window without a usable reset time is usable
 * only while the snapshot is within TTL (`fresh_no_reset`); past
 * TTL it is `blind`. Extra payload windows not in the policy are
 * preserved in the snapshot and reported in `unhandledWindows` —
 * they never gate.
 */
export function evaluateUsageGate(input: {
  readonly snapshot?: ProviderUsageSnapshot;
  readonly nowMs: number;
  readonly thresholds: GateThresholds;
  readonly policy: QuotaSourcePolicy;
  readonly ttlMs: number;
  readonly staleAgeMs?: number;
}): GateEvaluation {
  const { nowMs, thresholds, policy, ttlMs } = input;
  if (!validGateThresholds(thresholds)) {
    throw new RangeError("Invalid quota thresholds: require 0 ≤ block < warn ≤ 100");
  }
  if (input.snapshot === undefined) {
    return {
      decision: "allow",
      reason: "quota_unknown",
      partialBlind: false,
      remainingBoundsByWindow: {},
      windowStates: {},
      resetsAtByWindow: {},
      unhandledWindows: [],
    };
  }
  const snapshot = input.snapshot;
  const snapshotAgeMs = Math.max(0, nowMs - snapshot.capturedAtMs);
  const staleAgeMs = input.staleAgeMs ?? (snapshotAgeMs >= ttlMs ? snapshotAgeMs : 0);
  const byKey = new Map(snapshot.windows.map((w) => [w.key, w]));
  const windowStates: Record<string, GateWindowState> = {};
  const bounds: Record<string, bigint> = {};
  const resetsAtByWindow: Record<string, number> = {};
  let partialBlind = false;
  for (const win of policy.windows) {
    if (!policy.spendWindows.includes(win.key)) continue;
    const w = byKey.get(win.key);
    if (w === undefined) {
      windowStates[win.key] = win.required ? "blind" : "absent";
      if (win.required) partialBlind = true;
      continue;
    }
    if (!Number.isFinite(w.percent) || w.percent < 0 || w.percent > 100) {
      windowStates[win.key] = win.required ? "blind" : "absent";
      if (win.required) partialBlind = true;
      continue;
    }
    const resets = w.resetsAtMs;
    if (resets !== undefined && Number.isFinite(resets)) {
      if (resets <= snapshot.capturedAtMs || resets <= nowMs) {
        windowStates[win.key] = win.required ? "blind" : "absent";
        if (win.required) partialBlind = true;
        continue;
      }
      windowStates[win.key] = "usable";
      resetsAtByWindow[win.key] = resets;
    } else if (snapshotAgeMs < ttlMs) {
      windowStates[win.key] = "fresh_no_reset";
    } else {
      windowStates[win.key] = win.required ? "blind" : "absent";
      if (win.required) partialBlind = true;
      continue;
    }
    bounds[win.key] = flooredPercentOf(w.percent).remainingBoundScaled;
  }
  const warnScaled = percentFloorScaled(thresholds.warnRemainingPercent);
  const blockScaled = percentFloorScaled(thresholds.blockRemainingPercent);
  let tightestWindow: string | undefined;
  let tightestBound: bigint | undefined;
  let decision: GateDecision = "allow";
  for (const [key, bound] of Object.entries(bounds)) {
    if (tightestBound === undefined || bound < tightestBound) {
      tightestBound = bound;
      tightestWindow = key;
    }
    if (bound <= blockScaled) decision = "block";
    else if (bound <= warnScaled && decision === "allow") decision = "warn";
  }
  // No usable window at all is unknown, not merely partial: there
  // is no quota evidence to evaluate (§9 all-blind pin).
  const reason =
    Object.keys(bounds).length === 0
      ? "quota_unknown"
      : decision === "block"
        ? "block_threshold"
        : decision === "warn"
          ? "warn_threshold"
          : partialBlind
            ? "partial_blind"
            : "within_thresholds";
  const policyKeys = new Set(policy.windows.map((w) => w.key));
  return {
    decision,
    reason,
    partialBlind,
    ...(tightestWindow !== undefined ? { tightestWindow } : {}),
    remainingBoundsByWindow: bounds,
    windowStates,
    resetsAtByWindow,
    unhandledWindows: snapshot.windows.map((w) => w.key).filter((k) => !policyKeys.has(k)),
    observedAtMs: snapshot.capturedAtMs,
    staleAgeMs,
  };
}

/** Map a pure decision to the session action for a mode (§4.3). */
export function gateActionFor(
  mode: GateMode,
  evaluation: GateEvaluation,
): "allow" | "warn" | "block" | "observe" {
  if (mode === "off" || mode === "observe") return mode === "observe" ? "observe" : "allow";
  if (evaluation.decision === "block") return mode === "block" ? "block" : "warn";
  if (evaluation.decision === "warn") return "warn";
  return "allow";
}

export interface GateEvaluationRecordWindow {
  readonly key: string;
  readonly state: GateWindowState;
  readonly remainingBoundScaled?: string;
}

export interface GateEvaluationRecord {
  readonly v: 1;
  readonly atMs: number;
  readonly mode: GateMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly decision: GateDecision;
  readonly reason: string;
  readonly thresholds: GateThresholds;
  readonly windows: readonly GateEvaluationRecordWindow[];
  readonly partialBlind: boolean;
  readonly staleAgeMs?: number;
}

export function isGateEvaluationRecord(value: unknown): value is GateEvaluationRecord {
  if (!isRecord(value) || value.v !== 1) return false;
  const { atMs, mode, providerId, modelId, decision, reason, thresholds, windows, partialBlind, staleAgeMs } = value;
  if (!validTime(atMs) || !isNonEmptyString(providerId) || !isNonEmptyString(modelId) ||
      typeof partialBlind !== "boolean" || (staleAgeMs !== undefined && !validTime(staleAgeMs)) ||
      !validGateThresholds(thresholds) || !Array.isArray(windows) ||
      (mode !== "warn" && mode !== "block" && mode !== "observe" && mode !== "off") ||
      (decision !== "allow" && decision !== "warn" && decision !== "block") ||
      (reason !== "quota_unknown" && reason !== "block_threshold" && reason !== "warn_threshold" &&
        reason !== "partial_blind" && reason !== "within_thresholds")) return false;
  return windows.every((window: unknown) => {
    if (!isRecord(window) || !isNonEmptyString(window.key)) return false;
    const { state, remainingBoundScaled: bound } = window;
    if (state === "blind" || state === "absent") return bound === undefined;
    return (state === "usable" || state === "fresh_no_reset") &&
      typeof bound === "string" && /^(0|[1-9]\d{0,8})$/.test(bound) && Number(bound) <= 100_000_000;
  });
}

/**
 * Stamp one journal record from an evaluation (§4.1 write criteria:
 * only plugin-usable, nowhere-else-persisted decision inputs — no
 * sessionID, no raw percent/resetsAt, no token counts, no text).
 */
export function gateEvaluationRecord(input: {
  readonly evaluation: GateEvaluation;
  readonly mode: GateMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly atMs: number;
  readonly thresholds: GateThresholds;
}): GateEvaluationRecord {
  const { evaluation } = input;
  // The recorded decision is the mode's actual decision: in warn
  // mode a block-threshold evaluation records "warn" (what the
  // plugin did); only observe records the hypothetical pure
  // decision. Replay recomputes from stored bounds regardless.
  const action = gateActionFor(input.mode, evaluation);
  const recordedDecision: GateDecision =
    input.mode === "observe"
      ? evaluation.decision
      : action === "block"
        ? "block"
        : action === "warn"
          ? "warn"
          : "allow";
  return {
    v: 1,
    atMs: input.atMs,
    mode: input.mode,
    providerId: input.providerId,
    modelId: input.modelId,
    decision: recordedDecision,
    reason: evaluation.reason,
    thresholds: { ...input.thresholds },
    windows: Object.entries(evaluation.windowStates).map(([key, state]) => ({
      key,
      state,
      ...(evaluation.remainingBoundsByWindow[key] !== undefined
        ? { remainingBoundScaled: evaluation.remainingBoundsByWindow[key]?.toString() }
        : {}),
    })),
    partialBlind: evaluation.partialBlind,
    ...(evaluation.staleAgeMs !== undefined && evaluation.staleAgeMs > 0
      ? { staleAgeMs: evaluation.staleAgeMs }
      : {}),
  };
}

export interface GateEvaluationSummary {
  readonly total: number;
  readonly byModeDecision: Readonly<Record<string, number>>;
  readonly byReason: Readonly<Record<string, number>>;
  readonly perModel: readonly {
    readonly providerId: string;
    readonly modelId: string;
    readonly evaluations: number;
    readonly warnDecisions: number;
    readonly blockDecisions: number;
  }[];
  readonly minRemainingBoundByWindow: Readonly<Record<string, string>>;
  readonly blindShare: number;
  readonly staleShare: number;
  readonly unknownShare: number;
  readonly firstAtMs?: number;
  readonly lastAtMs?: number;
}

export function summarizeGateEvaluations(
  records: readonly GateEvaluationRecord[],
): GateEvaluationSummary {
  const byModeDecision: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const perModelMap = new Map<
    string,
    { providerId: string; modelId: string; evaluations: number; warnDecisions: number; blockDecisions: number }
  >();
  const minBound = new Map<string, bigint>();
  let total = 0;
  let blind = 0;
  let stale = 0;
  let unknown = 0;
  let firstAtMs: number | undefined;
  let lastAtMs: number | undefined;
  for (const r of records) {
    if (!isGateEvaluationRecord(r)) continue;
    total += 1;
    const md = `${r.mode}:${r.decision}`;
    byModeDecision[md] = (byModeDecision[md] ?? 0) + 1;
    byReason[r.reason] = (byReason[r.reason] ?? 0) + 1;
    const mk = `${r.providerId}\u0000${r.modelId}`;
    const prev = perModelMap.get(mk) ?? {
      providerId: r.providerId,
      modelId: r.modelId,
      evaluations: 0,
      warnDecisions: 0,
      blockDecisions: 0,
    };
    prev.evaluations += 1;
    if (r.decision === "warn") prev.warnDecisions += 1;
    if (r.decision === "block") prev.blockDecisions += 1;
    perModelMap.set(mk, prev);
    if (r.partialBlind) blind += 1;
    if (r.staleAgeMs !== undefined && r.staleAgeMs > 0) stale += 1;
    if (r.reason === "quota_unknown") unknown += 1;
    for (const w of r.windows) {
      if (w.remainingBoundScaled !== undefined) {
        const bound = BigInt(w.remainingBoundScaled);
        const cur = minBound.get(w.key);
        if (cur === undefined || bound < cur) minBound.set(w.key, bound);
      }
    }
    firstAtMs = firstAtMs === undefined ? r.atMs : Math.min(firstAtMs, r.atMs);
    lastAtMs = lastAtMs === undefined ? r.atMs : Math.max(lastAtMs, r.atMs);
  }
  const share = (n: number) => (total === 0 ? 0 : n / total);
  return {
    total,
    byModeDecision,
    byReason,
    perModel: [...perModelMap.values()].sort(
      (a, b) => b.evaluations - a.evaluations || (a.providerId + a.modelId).localeCompare(b.providerId + b.modelId),
    ),
    minRemainingBoundByWindow: Object.fromEntries(
      [...minBound.entries()].map(([k, v]) => [k, v.toString()]),
    ),
    blindShare: share(blind),
    staleShare: share(stale),
    unknownShare: share(unknown),
    ...(firstAtMs !== undefined ? { firstAtMs } : {}),
    ...(lastAtMs !== undefined ? { lastAtMs } : {}),
  };
}

/** Reapply alternative thresholds to journalled records (thresholds only). */
export function replayWouldDecisions(
  records: readonly GateEvaluationRecord[],
  thresholds: GateThresholds,
): { readonly allow: number; readonly warn: number; readonly block: number } {
  const warnScaled = percentFloorScaled(thresholds.warnRemainingPercent);
  const blockScaled = percentFloorScaled(thresholds.blockRemainingPercent);
  let allow = 0;
  let warn = 0;
  let block = 0;
  for (const r of records) {
    if (!isGateEvaluationRecord(r)) continue;
    let decision: GateDecision = "allow";
    for (const w of r.windows) {
      if (w.state !== "usable" && w.state !== "fresh_no_reset") continue;
      if (w.remainingBoundScaled === undefined) continue;
      const bound = BigInt(w.remainingBoundScaled);
      if (bound <= blockScaled) decision = "block";
      else if (bound <= warnScaled && decision === "allow") decision = "warn";
    }
    if (decision === "block") block += 1;
    else if (decision === "warn") warn += 1;
    else allow += 1;
  }
  return { allow, warn, block };
}
