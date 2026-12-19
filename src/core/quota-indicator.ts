// Quota indicator model (docs/research/tui-quota-indicator.md §5a):
// a pure, versioned, host-agnostic snapshot of gate state for UI
// parts (GUI pill, TUI slot). The server part is the only
// fetcher/evaluator; UI parts render this state and never fetch,
// never resolve keys, and never recompute the gate. Bounds stay
// scaled-integer strings (bigint-safe, journal discipline).

import {
  gateActionFor,
  validGateThresholds,
  type GateDecision,
  type GateEvaluation,
  type GateMode,
  type GateThresholds,
  type GateWindowState,
} from "./quota-gate.js";
import { flooredPercentOf, percentFloorScaled } from "./reconcile.js";

export type IndicatorSourceKind = "gate" | "host-limits";
export type IndicatorAction = "allow" | "warn" | "block" | "observe";

export interface QuotaIndicatorWindow {
  readonly key: string;
  readonly state: GateWindowState;
  readonly remainingBoundScaled?: string;
  readonly resetsAtMs?: number;
}

export interface QuotaIndicatorState {
  readonly v: 1;
  readonly source: IndicatorSourceKind;
  readonly mode: GateMode;
  readonly inert?: string;
  readonly decision: GateDecision;
  readonly action: IndicatorAction;
  readonly reason: string;
  readonly partialBlind: boolean;
  readonly windows: readonly QuotaIndicatorWindow[];
  readonly tightestWindow?: string;
  readonly thresholds: GateThresholds;
  readonly observedAtMs?: number;
  readonly staleAgeMs?: number;
  readonly ttlMs: number;
  readonly hardStaleMs: number;
  readonly publishedAtMs: number;
}

export function indicatorFromEvaluation(
  evaluation: GateEvaluation,
  input: {
    readonly mode: GateMode;
    readonly thresholds: GateThresholds;
    readonly ttlMs: number;
    readonly hardStaleMs: number;
    readonly publishedAtMs: number;
  },
): QuotaIndicatorState {
  const windows = Object.entries(evaluation.windowStates).map(([key, state]) => {
    const bound = evaluation.remainingBoundsByWindow[key];
    const resetsAtMs = evaluation.resetsAtByWindow[key];
    return {
      key,
      state,
      ...(bound !== undefined ? { remainingBoundScaled: bound.toString() } : {}),
      ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    };
  });
  return {
    v: 1,
    source: "gate",
    mode: input.mode,
    decision: evaluation.decision,
    action: gateActionFor(input.mode, evaluation),
    reason: evaluation.reason,
    partialBlind: evaluation.partialBlind,
    windows,
    ...(evaluation.tightestWindow !== undefined ? { tightestWindow: evaluation.tightestWindow } : {}),
    thresholds: input.thresholds,
    ...(evaluation.observedAtMs !== undefined ? { observedAtMs: evaluation.observedAtMs } : {}),
    ...(evaluation.staleAgeMs !== undefined ? { staleAgeMs: evaluation.staleAgeMs } : {}),
    ttlMs: input.ttlMs,
    hardStaleMs: input.hardStaleMs,
    publishedAtMs: input.publishedAtMs,
  };
}

/** Structural minimum of the host `experimental.usage.limits` payload (§5b source C). */
export interface HostLimitsMeter {
  readonly percent: number;
  readonly limited: boolean;
  readonly resetsAt: number;
}

export interface HostLimitsInfo {
  readonly go?: {
    readonly rolling?: HostLimitsMeter;
    readonly weekly?: HostLimitsMeter;
    readonly monthly?: HostLimitsMeter;
  } | null;
}

const HOST_LIMITS_DEFAULT_THRESHOLDS: GateThresholds = {
  warnRemainingPercent: 20,
  blockRemainingPercent: 5,
};

/**
 * Source-C builder: display-only approximation of host limits.
 * Never merged with gate state: decision stays `allow` with the
 * C-confined reason `host_limits_unjudged`, and the payload keeps
 * `source: "host-limits"` end-to-end so renderers label it.
 * `limited` means the host refuses requests: bound 0 regardless
 * of the reported percent. Budgets are ignored (account windows
 * only, §7).
 */
export function indicatorFromLimits(
  info: HostLimitsInfo | undefined,
  input: {
    readonly nowMs: number;
    readonly thresholds?: GateThresholds;
    readonly publishedAtMs?: number;
    readonly ttlMs?: number;
    readonly hardStaleMs?: number;
  },
): QuotaIndicatorState {
  const thresholds = validGateThresholds(input.thresholds) ? input.thresholds : HOST_LIMITS_DEFAULT_THRESHOLDS;
  const windows: QuotaIndicatorWindow[] = [];
  let tightestWindow: string | undefined;
  let tightestBound: bigint | undefined;
  if (info?.go != null) {
    for (const key of ["rolling", "weekly", "monthly"] as const) {
      // The host payload is untrusted at runtime: validate every field
      // instead of letting NaN/undefined look like a usable window.
      const meter = info.go[key] as unknown as {
        percent?: unknown; limited?: unknown; resetsAt?: unknown;
      } | undefined;
      if (meter === undefined) continue;
      const resetsAt = meter.resetsAt;
      if (
        typeof meter.limited !== "boolean" ||
        typeof resetsAt !== "number" ||
        !Number.isSafeInteger(resetsAt) ||
        resetsAt < 0
      ) {
        windows.push({ key, state: "blind" });
        continue;
      }
      if (resetsAt <= input.nowMs) {
        windows.push({ key, state: "blind" });
        continue;
      }
      let bound: bigint;
      if (meter.limited) {
        // The host refuses requests: zero bound wins over a bad percent.
        bound = 0n;
      } else if (typeof meter.percent === "number" && Number.isFinite(meter.percent)) {
        const used = Math.min(100, Math.max(0, meter.percent));
        bound = flooredPercentOf(used).remainingBoundScaled;
      } else {
        windows.push({ key, state: "blind" });
        continue;
      }
      windows.push({ key, state: "usable", remainingBoundScaled: bound.toString(), resetsAtMs: resetsAt });
      if (tightestBound === undefined || bound < tightestBound) {
        tightestBound = bound;
        tightestWindow = key;
      }
    }
  }
  return {
    v: 1,
    source: "host-limits",
    mode: "observe",
    decision: "allow",
    action: "observe",
    reason: "host_limits_unjudged",
    partialBlind: false,
    windows,
    ...(tightestWindow !== undefined ? { tightestWindow } : {}),
    thresholds,
    // The host schema carries no observation time; the client's
    // answer instant is the only honest observedAtMs available.
    observedAtMs: input.nowMs,
    ttlMs: input.ttlMs ?? 300_000,
    hardStaleMs: input.hardStaleMs ?? 3_600_000,
    publishedAtMs: input.publishedAtMs ?? input.nowMs,
  };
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

const WINDOW_STATES: readonly GateWindowState[] = ["usable", "fresh_no_reset", "blind", "absent"];

/** Strict shape check (cf. `isGateEvaluationRecord`): malformed or `v > 1` ⇒ undefined ⇒ UI renders unknown. */
export function isQuotaIndicatorState(value: unknown): value is QuotaIndicatorState {
  if (!isRecord(value) || value.v !== 1) return false;
  const {
    source, mode, inert, decision, action, reason, partialBlind, windows,
    tightestWindow, thresholds, observedAtMs, staleAgeMs, ttlMs, hardStaleMs, publishedAtMs,
  } = value;
  if (source !== "gate" && source !== "host-limits") return false;
  if (mode !== "warn" && mode !== "block" && mode !== "observe" && mode !== "off") return false;
  if (inert !== undefined && !(typeof inert === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(inert))) return false;
  if (decision !== "allow" && decision !== "warn" && decision !== "block") return false;
  if (action !== "allow" && action !== "warn" && action !== "block" && action !== "observe") return false;
  if (typeof reason !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(reason)) return false;
  if (typeof partialBlind !== "boolean") return false;
  if (tightestWindow !== undefined && !isNonEmptyString(tightestWindow)) return false;
  if (!validGateThresholds(thresholds)) return false;
  if (observedAtMs !== undefined && !validTime(observedAtMs)) return false;
  if (staleAgeMs !== undefined && !validTime(staleAgeMs)) return false;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  if (typeof hardStaleMs !== "number" || !Number.isFinite(hardStaleMs) || hardStaleMs < ttlMs) return false;
  if (!validTime(publishedAtMs)) return false;
  if (!Array.isArray(windows)) return false;
  // Closed shapes: unknown fields are malformed for v1, never guessed at.
  const stateKeys = new Set(Object.keys(value));
  const allowedStateKeys = new Set([
    "v", "source", "mode", "inert", "decision", "action", "reason", "partialBlind",
    "windows", "tightestWindow", "thresholds", "observedAtMs", "staleAgeMs", "ttlMs",
    "hardStaleMs", "publishedAtMs",
  ]);
  if (![...stateKeys].every((k) => allowedStateKeys.has(k))) return false;
  return windows.every((w: unknown) => {
    if (!isRecord(w) || !isNonEmptyString(w.key)) return false;
    const allowedWindowKeys = new Set(["key", "state", "remainingBoundScaled", "resetsAtMs"]);
    if (!Object.keys(w).every((k) => allowedWindowKeys.has(k))) return false;
    if (!WINDOW_STATES.includes(w.state as GateWindowState)) return false;
    if (w.resetsAtMs !== undefined && !validTime(w.resetsAtMs)) return false;
    // State/reset relationship is part of the gate's semantics:
    // usable windows carry a reset instant, fresh_no_reset windows
    // by definition do not.
    if (w.state === "usable" && w.resetsAtMs === undefined) return false;
    if (w.state === "fresh_no_reset" && w.resetsAtMs !== undefined) return false;
    const bound = w.remainingBoundScaled;
    if (w.state === "usable" || w.state === "fresh_no_reset") {
      return typeof bound === "string" && /^(0|[1-9]\d{0,8})$/.test(bound) && Number(bound) <= 100_000_000;
    }
    return bound === undefined;
  });
}

export interface IndicatorView {
  readonly kind: "known" | "stale" | "unknown" | "partial";
  readonly tone: "ok" | "warn" | "block" | "unknown";
  readonly tightestKey?: string;
  /** e.g. "≤42%", "≤4.3%" only when sub-percent precision exists (owner format rule); never a bare exact remainder. */
  readonly boundPercentText?: string;
  readonly ringFraction: number | null;
  readonly textLabel: string;
  readonly ageText?: string;
}

const SCALE = 1_000_000n;
const TEN_PERCENT_SCALED = 10_000_000n;
const CLOCK_SKEW_MS = 60_000;

/**
 * Display formatting for a remaining bound (owner rule, revised):
 * tenths are shown only below 10% AND only when the bound carries
 * sub-percent precision. A whole-percent bound never renders a fake
 * ".0" (the old rule showed tenths below 10% even when the source
 * only reports whole percents, so the decimal digit never changed).
 * Rounding is UP in both cases so the "≤" claim stays true for the
 * scaled upper bound; a tenths value rounding up to 100 falls back
 * to the whole-percent form ("10%").
 */
export function formatBoundPercent(boundScaled: bigint): string {
  const wholePercent = boundScaled % SCALE === 0n;
  if (!wholePercent && boundScaled < TEN_PERCENT_SCALED) {
    const tenths = (boundScaled + 99_999n) / 100_000n;
    if (tenths < 100n) return `${tenths / 10n}.${tenths % 10n}%`;
  }
  return `${(boundScaled + SCALE - 1n) / SCALE}%`;
}

/**
 * Compact window names for every user-facing label: the rolling 5-hour
 * window is "5h", weekly is "w" and monthly is "m" (owner's format).
 */
export function shortWindowLabel(key: string): string {
  if (key === "rolling") return "5h";
  if (key === "weekly") return "w";
  if (key === "monthly") return "m";
  return key;
}

function unknownView(textLabel: string): IndicatorView {
  return { kind: "unknown", tone: "unknown", ringFraction: null, textLabel };
}

function windowShowable(
  state: QuotaIndicatorState,
  w: QuotaIndicatorWindow,
  nowMs: number,
  ageMs: number,
): boolean {
  if (w.state !== "usable" && w.state !== "fresh_no_reset") return false;
  if (w.resetsAtMs !== undefined && w.resetsAtMs <= nowMs) return false;
  if (w.state === "fresh_no_reset" && ageMs >= state.ttlMs) return false;
  return w.remainingBoundScaled !== undefined;
}

/**
 * True when at least one window survives the same render-time
 * death rules `indicatorView` applies (reset passed, or a
 * missing-reset window older than TTL). The indicator RPC
 * handler uses this to decide that a cached snapshot inside
 * hard-staleness still needs a bounded recovery fetch.
 */
export function hasShowableIndicatorWindow(state: QuotaIndicatorState, nowMs: number): boolean {
  if (!validTime(nowMs) || state.publishedAtMs > nowMs + CLOCK_SKEW_MS) return false;
  if (state.observedAtMs === undefined) return false;
  const rawAgeMs = nowMs - state.observedAtMs;
  if (rawAgeMs < -CLOCK_SKEW_MS || rawAgeMs > state.hardStaleMs) return false;
  const ageMs = Math.max(0, rawAgeMs);
  return state.windows.some((w) => windowShowable(state, w, nowMs, ageMs));
}

/**
 * Render-time projection: freshness/death rules of
 * plugin-enforce §5.2 applied to a frozen publication. The
 * frozen `decision` is not recomputed; only tightest-display
 * and freshness are. At the publication instant the tone
 * agrees with `evaluateUsageGate` for gate-sourced states
 * (pinned by tests); host-limits states never tone-judge.
 */
export function indicatorView(state: QuotaIndicatorState | undefined, nowMs: number): IndicatorView {
  if (state === undefined) return unknownView("quota ?");
  if (state.inert !== undefined) return unknownView("quota inert");
  if (state.mode === "off") return unknownView("quota off");
  if (!validTime(nowMs) || state.publishedAtMs > nowMs + CLOCK_SKEW_MS) return unknownView("quota ?");
  if (state.observedAtMs === undefined) return unknownView("quota ?");
  const rawAgeMs = nowMs - state.observedAtMs;
  if (rawAgeMs < -CLOCK_SKEW_MS || rawAgeMs > state.hardStaleMs) return unknownView("quota ?");
  const ageMs = Math.max(0, rawAgeMs);

  const survivors: Array<{ key: string; bound: bigint }> = [];
  let diedAtRender = false;
  for (const w of state.windows) {
    if (!windowShowable(state, w, nowMs, ageMs)) {
      if (
        (w.state === "usable" || w.state === "fresh_no_reset") &&
        ((w.resetsAtMs !== undefined && w.resetsAtMs <= nowMs) ||
          (w.state === "fresh_no_reset" && ageMs >= state.ttlMs))
      ) {
        diedAtRender = true;
      }
      continue;
    }
    survivors.push({ key: w.key, bound: BigInt(w.remainingBoundScaled!) });
  }
  if (survivors.length === 0) return unknownView("quota ?");

  let tightest = survivors[0]!;
  for (const s of survivors) if (s.bound < tightest.bound) tightest = s;
  const boundPercentText = `≤${formatBoundPercent(tightest.bound)}`;
  const ringFraction = Math.min(1, Math.max(0, Number(tightest.bound) / 100_000_000));
  const stale = ageMs >= state.ttlMs;
  // `absent` is an optional window the snapshot did not carry —
  // not partial blindness. `blind` is only assigned to required
  // windows by the gate, so it (and the frozen flag) counts.
  const partial = state.partialBlind || diedAtRender || state.windows.some((w) => w.state === "blind");
  const kind = stale ? "stale" : partial ? "partial" : "known";
  const isHostLimits = state.source === "host-limits";
  // Tone follows the *action*, not the hypothetical decision: an
  // observe-mode would-block must never render as an applied
  // block, and warn mode on the block threshold is a warning.
  const tone: IndicatorView["tone"] = isHostLimits
    ? "unknown"
    : state.action === "block"
      ? "block"
      : state.action === "warn"
        ? "warn"
        : state.action === "observe"
          ? state.decision === "allow"
            ? "ok"
            : "warn"
          : tightest.bound <= percentFloorScaled(state.thresholds.blockRemainingPercent)
            ? "block"
            : tightest.bound <= percentFloorScaled(state.thresholds.warnRemainingPercent)
              ? "warn"
              : "ok";
  const suffix =
    (stale ? " · stale" : partial ? " · partial" : "") +
    (!isHostLimits && state.action === "observe" ? " · observe" : "");
  return {
    kind,
    tone,
    tightestKey: tightest.key,
    boundPercentText,
    ringFraction,
    textLabel: `${isHostLimits ? "host " : ""}${shortWindowLabel(tightest.key)} ${boundPercentText}${suffix}`,
    ...(stale ? { ageText: `${Math.round(ageMs / 1000)}s old` } : {}),
  };
}
