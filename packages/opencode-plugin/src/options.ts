// Shared pure plugin-options validator (tui-quota-indicator §5d):
// one options object reaches every part (server/TUI/GUI) from the
// single `{package, options}` config entry. The known-key set is
// the union of gate keys (server semantics, unchanged) and display
// keys (indicator style/poll/fallback, read by UI parts only);
// an unknown key still makes the validating part inert. This
// module imports no Plugin API so UI bundles can share it.

import type { GateMode } from "../../../src/core/quota-gate.js";
import {
  validatePrivacyPolicyConfig,
  type PrivacyPolicyConfig,
} from "../../../src/core/privacy.js";

/**
 * Minimum host version the plugin was validated from. Compatibility
 * is "this version or newer" (owner decision), so 2.6.3, 2.7.0 and
 * 3.0.0 are supported while 2.5.x is not.
 */
export const SUPPORTED_HOST_VERSION = "2.6.1";

/** True when `version` is >= the supported host version. */
export function isSupportedHostVersion(version: string): boolean {
  const parse = (v: string): number[] =>
    v.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [minMajor = 0, minMinor = 0, minPatch = 0] = parse(SUPPORTED_HOST_VERSION);
  const [major = 0, minor = 0, patch = 0] = parse(version);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/** Ring styles are rejected until a ring renderer exists (D4: digits in v1). */
export type IndicatorStyle = "digits" | "off";

export interface ResolvedConfig {
  readonly mode: GateMode;
  /** True when warn/block was requested without the experimental flag. */
  readonly forcedObserve: boolean;
  readonly warnRemainingPercent: number;
  readonly blockRemainingPercent: number;
  readonly ttlMs: number;
  readonly hardStaleMs: number;
  readonly hookBudgetMs: number;
  readonly goUrl?: string;
  readonly apiKeyEnv?: string;
  readonly dbPath?: string;
  readonly indicatorStyle: IndicatorStyle;
  readonly indicatorPollSeconds: number;
  readonly indicatorHostFallback: boolean;
  /** Privacy eligibility policy for recommend status (per-group levels). */
  readonly privacy?: PrivacyPolicyConfig;
  /**
   * Opt-in observation collector (Phase iv writer B). Default off and
   * independent of gate mode; §4.4 stays closed either way.
   */
  readonly observationEnabled: boolean;
}

const KNOWN_OPTIONS = new Set([
  "mode",
  "warnRemainingPercent",
  "blockRemainingPercent",
  "usageTtlSeconds",
  "usageHardStaleSeconds",
  "hookBudgetMs",
  "goUrl",
  "apiKeyEnv",
  "dbPath",
  "indicatorStyle",
  "indicatorPollSeconds",
  "indicatorHostFallback",
  "privacy",
  "observationEnabled",
  "experimentalEnforcement",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function optNumber(raw: Record<string, unknown>, key: string, fallback: number): number | string {
  const v = raw[key];
  if (v === undefined) return fallback;
  return typeof v === "number" && Number.isFinite(v) ? v : `${key} must be a finite number`;
}

function optInt(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number | string {
  const v = optNumber(raw, key, fallback);
  if (typeof v === "string") return v;
  if (!Number.isInteger(v) || v < min || v > max) return `${key} must be an integer in [${min}, ${max}]`;
  return v;
}

function optString(raw: Record<string, unknown>, key: string): string | undefined | string {
  const v = raw[key];
  if (v === undefined) return undefined;
  return typeof v === "string" && v !== "" ? v : `${key} must be a non-empty string`;
}

export function validateOptions(rawUnknown: unknown): ResolvedConfig | { readonly error: string } {
  const raw = rawUnknown === undefined ? {} : rawUnknown;
  if (!isRecord(raw)) return { error: "options must be an object" };
  for (const key of Object.keys(raw)) {
    if (!KNOWN_OPTIONS.has(key)) return { error: `unknown option: ${key}` };
  }
  const experimentalRaw = raw["experimentalEnforcement"];
  if (experimentalRaw !== undefined && typeof experimentalRaw !== "boolean") {
    return { error: "experimentalEnforcement must be a boolean" };
  }
  const experimentalEnforcement = experimentalRaw === true;
  const modeRaw = raw["mode"] === undefined ? "observe" : raw["mode"];
  if (modeRaw !== "warn" && modeRaw !== "block" && modeRaw !== "observe" && modeRaw !== "off") {
    return { error: "mode must be warn|block|observe|off" };
  }
  // The product surface is observation: enforcement needs an explicit
  // experimental opt-in, never just a mode string in a config file.
  const mode: GateMode =
    (modeRaw === "warn" || modeRaw === "block") && !experimentalEnforcement
      ? "observe"
      : modeRaw;
  const forcedObserve = mode !== modeRaw;
  const warn = optNumber(raw, "warnRemainingPercent", 20);
  if (typeof warn === "string") return { error: warn };
  if (!(warn > 0 && warn <= 100)) return { error: "warnRemainingPercent must be in (0, 100]" };
  const block = optNumber(raw, "blockRemainingPercent", 5);
  if (typeof block === "string") return { error: block };
  if (!(block >= 0 && block < warn)) {
    return { error: "blockRemainingPercent must be >= 0 and < warnRemainingPercent" };
  }
  const ttl = optInt(raw, "usageTtlSeconds", 300, 10, 86400);
  if (typeof ttl === "string") return { error: ttl };
  const hard = optInt(raw, "usageHardStaleSeconds", 3600, 11, 604800);
  if (typeof hard === "string") return { error: hard };
  if (hard <= ttl) return { error: "usageHardStaleSeconds must be > usageTtlSeconds" };
  const budget = optInt(raw, "hookBudgetMs", 3000, 100, 30000);
  if (typeof budget === "string") return { error: budget };
  const goUrl = optString(raw, "goUrl");
  if (typeof goUrl === "string" && raw["goUrl"] !== undefined && goUrl === "goUrl must be a non-empty string") {
    return { error: goUrl };
  }
  const apiKeyEnv = optString(raw, "apiKeyEnv");
  if (typeof apiKeyEnv === "string" && raw["apiKeyEnv"] !== undefined && apiKeyEnv === "apiKeyEnv must be a non-empty string") {
    return { error: apiKeyEnv };
  }
  const dbPath = optString(raw, "dbPath");
  if (typeof dbPath === "string" && raw["dbPath"] !== undefined && dbPath === "dbPath must be a non-empty string") {
    return { error: dbPath };
  }
  const styleRaw = raw["indicatorStyle"] === undefined ? "digits" : raw["indicatorStyle"];
  if (styleRaw !== "digits" && styleRaw !== "off") {
    return { error: "indicatorStyle must be digits|off" };
  }
  const poll = optInt(raw, "indicatorPollSeconds", 30, 10, 600);
  if (typeof poll === "string") return { error: poll };
  const hostFallbackRaw = raw["indicatorHostFallback"] === undefined ? false : raw["indicatorHostFallback"];
  if (typeof hostFallbackRaw !== "boolean") {
    return { error: "indicatorHostFallback must be a boolean" };
  }
  const observationRaw = raw["observationEnabled"] === undefined ? false : raw["observationEnabled"];
  if (typeof observationRaw !== "boolean") return { error: "observationEnabled must be a boolean" };
  let privacy: PrivacyPolicyConfig | undefined;
  if (raw["privacy"] !== undefined) {
    const validatedPrivacy = validatePrivacyPolicyConfig(raw["privacy"]);
    if ("error" in validatedPrivacy) return { error: validatedPrivacy.error };
    privacy = validatedPrivacy;
  }
  return {
    mode,
    forcedObserve,
    warnRemainingPercent: warn,
    blockRemainingPercent: block,
    ttlMs: ttl * 1000,
    hardStaleMs: hard * 1000,
    hookBudgetMs: budget,
    ...(typeof goUrl === "string" && raw["goUrl"] !== undefined ? { goUrl } : {}),
    ...(typeof apiKeyEnv === "string" && raw["apiKeyEnv"] !== undefined ? { apiKeyEnv } : {}),
    ...(typeof dbPath === "string" && raw["dbPath"] !== undefined ? { dbPath } : {}),
    indicatorStyle: styleRaw,
    indicatorPollSeconds: poll,
    indicatorHostFallback: hostFallbackRaw,
    observationEnabled: observationRaw,
    ...(privacy !== undefined ? { privacy } : {}),
  };
}
