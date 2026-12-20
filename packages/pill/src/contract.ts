// Dependency-free wire contract between the ModelTally quota provider and
// any UI surface (GUI pill, TUI slot, future standalone widget).
//
// No imports on purpose: the plugin window half, core and a standalone
// widget must all be able to consume it. Bounds stay scaled-integer
// strings (bigint-safe); the UI renders this state and never fetches,
// resolves keys or recomputes the gate.

export type IndicatorSourceKind = "gate" | "host-limits";
export type IndicatorAction = "allow" | "warn" | "block" | "observe";
export type IndicatorMode = "warn" | "block" | "observe" | "off";
export type IndicatorDecision = "allow" | "warn" | "block";
export type IndicatorWindowState = "usable" | "fresh_no_reset" | "blind" | "absent";

export interface QuotaIndicatorThresholds {
  readonly warnRemainingPercent: number;
  readonly blockRemainingPercent: number;
}

export interface QuotaIndicatorWindow {
  readonly key: string;
  readonly state: IndicatorWindowState;
  readonly remainingBoundScaled?: string;
  readonly resetsAtMs?: number;
}

export interface QuotaIndicatorState {
  readonly v: 1;
  readonly source: IndicatorSourceKind;
  readonly mode: IndicatorMode;
  readonly inert?: string;
  readonly decision: IndicatorDecision;
  readonly action: IndicatorAction;
  readonly reason: string;
  readonly partialBlind: boolean;
  readonly windows: readonly QuotaIndicatorWindow[];
  readonly tightestWindow?: string;
  readonly thresholds: QuotaIndicatorThresholds;
  readonly observedAtMs?: number;
  readonly staleAgeMs?: number;
  readonly ttlMs: number;
  readonly hardStaleMs: number;
  readonly publishedAtMs: number;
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

function validThresholds(value: unknown): value is QuotaIndicatorThresholds {
  if (!isRecord(value)) return false;
  const { warnRemainingPercent, blockRemainingPercent } = value;
  return (
    typeof warnRemainingPercent === "number" &&
    typeof blockRemainingPercent === "number" &&
    blockRemainingPercent >= 0 &&
    blockRemainingPercent < warnRemainingPercent &&
    warnRemainingPercent <= 100 &&
    Object.keys(value).every((k) => k === "warnRemainingPercent" || k === "blockRemainingPercent")
  );
}

const WINDOW_STATES: readonly IndicatorWindowState[] = [
  "usable", "fresh_no_reset", "blind", "absent",
];

/** Strict shape check: malformed or `v > 1` ⇒ false ⇒ UI renders unknown. */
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
  if (!validThresholds(thresholds)) return false;
  if (observedAtMs !== undefined && !validTime(observedAtMs)) return false;
  if (staleAgeMs !== undefined && !validTime(staleAgeMs)) return false;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  if (typeof hardStaleMs !== "number" || !Number.isFinite(hardStaleMs) || hardStaleMs < ttlMs) return false;
  if (!validTime(publishedAtMs)) return false;
  if (!Array.isArray(windows) || windows.length > 64) return false;
  // Closed shapes: unknown fields are malformed for v1, never guessed at.
  const allowedStateKeys = new Set([
    "v", "source", "mode", "inert", "decision", "action", "reason", "partialBlind",
    "windows", "tightestWindow", "thresholds", "observedAtMs", "staleAgeMs", "ttlMs",
    "hardStaleMs", "publishedAtMs",
  ]);
  if (!Object.keys(value).every((k) => allowedStateKeys.has(k))) return false;
  const keys = new Set<string>();
  return windows.every((w: unknown) => {
    if (!isRecord(w) || !isNonEmptyString(w.key) || w.key.length > 64 || keys.has(w.key)) return false;
    keys.add(w.key);
    const allowedWindowKeys = new Set(["key", "state", "remainingBoundScaled", "resetsAtMs"]);
    if (!Object.keys(w).every((k) => allowedWindowKeys.has(k))) return false;
    if (!WINDOW_STATES.includes(w.state as IndicatorWindowState)) return false;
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
