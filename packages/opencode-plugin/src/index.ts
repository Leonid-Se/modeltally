// ModelTally OpenCode plugin (server part): quota-aware gate over
// provider /usage (docs/research/plugin-enforce.md). The plugin is
// the ONLY component that imports the OpenCode Plugin API; the core
// stays free of it, the plugin calls core use-cases through ports,
// and nothing here writes the sidecar (status reads are read-only).
//
// Modes: warn (default) / block (opt-in) / observe (no session
// actions, journal only) / off. Every armed mode appends one
// evaluation-journal record per primary model call.

import { Plugin } from "@opencode/plugin";
import { assertSafeGoUsageUrl } from "../../../src/adapters/usage/go-usage.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  GO_QUOTA_POLICY,
  evaluateUsageGate,
  gateActionFor,
  gateEvaluationRecord,
  getGateSnapshot,
  snapshotFromCacheEntry,
  summarizeGateEvaluations,
  type GateEvaluation,
  type GateMode,
  type GateSnapshotResult,
  type UsageFetcherPort,
} from "../../../src/core/quota-gate.js";
import { computeRecommendations } from "../../../src/core/recommend.js";
import { fetchGoUsage, GoUsageError } from "../../../src/adapters/usage/go-usage.js";
import { resolveGoUsageApiKey, type GoUsageKeyResolution } from "../../../src/adapters/usage/key.js";
import { resolvePaths, resolveStateDir } from "../../../src/adapters/fs/path.js";
import { openSidecar } from "../../../src/adapters/sidecar/sidecar.js";
import { FileUsageCache, GateJournal } from "./file-cache.js";

export const SUPPORTED_HOST_VERSION = "2.5.1";
const ENTRY_KEY = "modeltally-quota";
const NEGATIVE_CACHE_MS = 60_000;
const KEY_MEMO_MS = 60_000;

interface ResolvedConfig {
  readonly mode: GateMode;
  readonly warnRemainingPercent: number;
  readonly blockRemainingPercent: number;
  readonly ttlMs: number;
  readonly hardStaleMs: number;
  readonly hookBudgetMs: number;
  readonly goUrl?: string;
  readonly apiKeyEnv?: string;
  readonly dbPath?: string;
  readonly stateDir?: string;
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
  "stateDir",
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
  const raw = isRecord(rawUnknown) ? rawUnknown : {};
  for (const key of Object.keys(raw)) {
    if (!KNOWN_OPTIONS.has(key)) return { error: `unknown option: ${key}` };
  }
  const modeRaw = raw["mode"] ?? "warn";
  if (modeRaw !== "warn" && modeRaw !== "block" && modeRaw !== "observe" && modeRaw !== "off") {
    return { error: "mode must be warn|block|observe|off" };
  }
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
  const stateDir = optString(raw, "stateDir");
  if (typeof stateDir === "string" && raw["stateDir"] !== undefined && stateDir === "stateDir must be a non-empty string") {
    return { error: stateDir };
  }
  return {
    mode: modeRaw,
    warnRemainingPercent: warn,
    blockRemainingPercent: block,
    ttlMs: ttl * 1000,
    hardStaleMs: hard * 1000,
    hookBudgetMs: budget,
    ...(typeof goUrl === "string" && raw["goUrl"] !== undefined ? { goUrl } : {}),
    ...(typeof apiKeyEnv === "string" && raw["apiKeyEnv"] !== undefined ? { apiKeyEnv } : {}),
    ...(typeof dbPath === "string" && raw["dbPath"] !== undefined ? { dbPath } : {}),
    ...(typeof stateDir === "string" && raw["stateDir"] !== undefined ? { stateDir } : {}),
  };
}

function safeIso(ts: number): string {
  try {
    return new Date(ts).toISOString();
  } catch {
    return String(ts);
  }
}

function validityText(ev: GateEvaluation, hardStaleMs: number): string {
  return ev.observedAtMs !== undefined
    ? ` Observed ${safeIso(ev.observedAtMs)}; entry valid until ${safeIso(ev.observedAtMs + hardStaleMs)}.`
    : "";
}

function boundText(ev: GateEvaluation, hardStaleMs: number): string {
  const key = ev.tightestWindow ?? "?";
  const bound = key !== "?" ? ev.remainingBoundsByWindow[key] : undefined;
  const pct = bound !== undefined ? (Number(bound) / 1_000_000).toFixed(1).replace(/\.0$/, "") : "?";
  const resets = key !== "?" ? ev.resetsAtByWindow[key] : undefined;
  const resetsText = resets !== undefined ? `, resets ${safeIso(resets)}` : "";
  const staleText =
    ev.staleAgeMs !== undefined && ev.staleAgeMs > 0
      ? `, quota data ${Math.round(ev.staleAgeMs / 1000)}s old`
      : "";
  const partialText = ev.partialBlind
    ? " (partial quota data: some required windows are unknown)"
    : "";
  return `${key} remaining ≤${pct}% (provider-floored upper bound)${resetsText}${staleText}${partialText}.${validityText(ev, hardStaleMs)}`;
}

function warnText(ev: GateEvaluation, hardStaleMs: number): string {
  return `ModelTally quota warning: ${boundText(ev, hardStaleMs)} Consider wrapping up or switching model soon.`;
}

function blockText(ev: GateEvaluation, hardStaleMs: number): string {
  return `ModelTally quota block: ${boundText(ev, hardStaleMs)} Model calls to opencode-go are blocked before dispatch until quota recovers. Switch to a model outside opencode-go, wait for the reset, or disable ModelTally ("-modeltally" in plugins config).`;
}

function blindText(ev: GateEvaluation, hardStaleMs: number): string {
  const base =
    ev.reason === "partial_blind"
      ? "ModelTally quota: partial data — some required window state is unknown; enforcement uses incomplete quota data."
      : "ModelTally quota: enforcement blind — quota data unavailable (fail-open: calls allowed).";
  return `${base}${validityText(ev, hardStaleMs)}`;
}

export default Plugin.define({
  id: "modeltally",
  async setup(ctx) {
    const optionsUnknown: unknown = ctx.options;
    const validated = validateOptions(optionsUnknown);
    const config: ResolvedConfig | undefined = "error" in validated ? undefined : validated;
    const hostVersion = ctx.app.version;
    let inertReason: string | undefined =
      hostVersion !== SUPPORTED_HOST_VERSION
        ? `unsupported host version ${hostVersion} (tested ${SUPPORTED_HOST_VERSION})`
        : config === undefined
          ? `invalid options: ${"error" in validated ? validated.error : "unknown"}`
          : undefined;
    if (inertReason === undefined && config?.goUrl !== undefined) {
      try {
        assertSafeGoUsageUrl(config.goUrl);
      } catch {
        inertReason = "invalid goUrl option (must be https, or http on loopback)";
      }
    }

    const homeDir = homedir();
    const stateDir =
      config?.stateDir ?? resolveStateDir({ env: process.env, homeDir });
    const resolvedPaths = resolvePaths({
      ...(config?.dbPath !== undefined ? { explicitDbPath: config.dbPath } : {}),
      env: process.env,
      homeDir,
      cwd: ctx.location.directory,
      exists: existsSync,
    });
    const sidecarPath = resolvedPaths.sidecarDbPath;
    const sourceDbPath = resolvedPaths.sourceDbPath;

    const cache = new FileUsageCache(join(stateDir, "usage-cache.json"));
    const journal = new GateJournal(join(stateDir, "gate-evaluations.jsonl"));
    const markedSessions = new Set<string>();

    let keyMemo: { readonly atMs: number; readonly resolution: GoUsageKeyResolution } | undefined;
    function resolveKey(nowMs: number): GoUsageKeyResolution {
      if (keyMemo !== undefined && nowMs - keyMemo.atMs >= 0 && nowMs - keyMemo.atMs < KEY_MEMO_MS) {
        return keyMemo.resolution;
      }
      const resolution = resolveGoUsageApiKey({
        config: {
          ...(config?.goUrl !== undefined ? { goUrl: config.goUrl } : {}),
          ...(config?.apiKeyEnv !== undefined ? { apiKeyEnv: config.apiKeyEnv } : {}),
        },
        env: process.env,
        ...(sourceDbPath !== undefined ? { sourceDbPath } : {}),
      });
      keyMemo = { atMs: nowMs, resolution };
      return resolution;
    }

    const fetcher: UsageFetcherPort = {
      async fetch({ nowMs, signal }) {
        const { apiKey } = resolveKey(nowMs);
        if (apiKey === undefined || apiKey === "") {
          throw new GoUsageError("go usage: API key is empty", "invalid_key");
        }
        return fetchGoUsage({
          apiKey,
          capturedAtMs: nowMs,
          ...(config?.goUrl !== undefined ? { url: config.goUrl } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      },
    };

    let inFlight: Promise<GateSnapshotResult> | undefined;
    function getSnapshotOnce(nowMs: number): Promise<GateSnapshotResult> {
      if (inFlight !== undefined) return inFlight;
      const p = getGateSnapshot({
        fetcher,
        cache,
        identity: resolveKey(nowMs).identity,
        nowMs,
        ttlMs: config?.ttlMs ?? 300_000,
        hardStaleMs: config?.hardStaleMs ?? 3_600_000,
        negativeCacheMs: NEGATIVE_CACHE_MS,
        deadlineMs: config?.hookBudgetMs ?? 3000,
      }).finally(() => {
        if (inFlight === p) inFlight = undefined;
      });
      inFlight = p;
      return p;
    }

    async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("hook_deadline")), ms);
      });
      try {
        return await Promise.race([p, timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    async function evaluateNow(event: {
      readonly model?: { readonly providerID?: string; readonly id?: string };
    }): Promise<GateEvaluation> {
      const nowMs = Date.now();
      let result: GateSnapshotResult;
      try {
        result = await withDeadline(getSnapshotOnce(nowMs), config?.hookBudgetMs ?? 3000);
      } catch {
        // Deadline lost: drop the hung flight so the next call
        // retries instead of joining it forever, and fall back to
        // any usable stale cache snapshot (identity-bound).
        inFlight = undefined;
        result = { errorKind: "timeout" };
        try {
          const entry = await withDeadline(cache.load(), config?.hookBudgetMs ?? 3000);
          const stale = snapshotFromCacheEntry(
            entry,
            resolveKey(nowMs).identity,
            nowMs,
            config?.hardStaleMs ?? 3_600_000,
          );
          if (stale !== undefined) result = { ...stale, errorKind: "timeout" };
        } catch {
          // Keep the timeout-only result.
        }
      }
      const evaluation = evaluateUsageGate({
        ...(result.snapshot !== undefined ? { snapshot: result.snapshot } : {}),
        nowMs,
        thresholds: {
          warnRemainingPercent: config?.warnRemainingPercent ?? 20,
          blockRemainingPercent: config?.blockRemainingPercent ?? 5,
        },
        policy: GO_QUOTA_POLICY,
        ttlMs: config?.ttlMs ?? 300_000,
        ...(result.staleAgeMs !== undefined ? { staleAgeMs: result.staleAgeMs } : {}),
      });
      journal.append(
        gateEvaluationRecord({
          evaluation,
          mode: config?.mode ?? "warn",
          providerId: event.model?.providerID ?? GO_QUOTA_POLICY.providerId,
          modelId: event.model?.id ?? "unknown",
          atMs: nowMs,
          thresholds: {
            warnRemainingPercent: config?.warnRemainingPercent ?? 20,
            blockRemainingPercent: config?.blockRemainingPercent ?? 5,
          },
        }),
      );
      return evaluation;
    }

    // Entry operations are deadline-bounded: a hung entry API must
    // never delay (or prevent) the gate outcome, block included.
    async function boundedEntry(p: Promise<unknown>): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("entry_deadline")), config?.hookBudgetMs ?? 3000);
      });
      p.catch(() => {});
      try {
        await Promise.race([p, timeout]);
      } catch {
        // Entry failures/timeouts never change the gate outcome.
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    async function putEntry(sessionID: string, value: string): Promise<void> {
      await boundedEntry(
        Promise.resolve().then(() => ctx.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value })),
      );
    }

    async function removeEntry(sessionID: string): Promise<void> {
      await boundedEntry(
        Promise.resolve().then(() => ctx.session.instructions.entry.remove({ sessionID, key: ENTRY_KEY })),
      );
    }

    const registrations: Array<{ dispose?: () => Promise<void> | void }> = [];

    if (inertReason === undefined && config !== undefined && config.mode !== "off") {
      try {
        registrations.push(
          await ctx.session.hook(
            "context",
            async (event) => {
              try {
                const evaluation = await evaluateNow(event);
                if (config.mode === "observe") return;
                const action = gateActionFor(config.mode, evaluation);
                if (action === "block") {
                  await putEntry(event.sessionID, blockText(evaluation, config.hardStaleMs));
                  markedSessions.add(event.sessionID);
                  const blockError = new Error(blockText(evaluation, config.hardStaleMs)) as Error & {
                    modeltallyBlock?: boolean;
                  };
                  blockError.modeltallyBlock = true;
                  throw blockError;
                }
                if (action === "warn") {
                  await putEntry(event.sessionID, warnText(evaluation, config.hardStaleMs));
                  markedSessions.add(event.sessionID);
                  event.system.push({
                    type: "text",
                    text: `ModelTally quota warning: ${evaluation.tightestWindow ?? "?"} is at or below the warn threshold. See the modeltally-quota context entry.`,
                  });
                  return;
                }
                if (evaluation.reason === "partial_blind") {
                  await putEntry(event.sessionID, blindText(evaluation, config.hardStaleMs));
                  markedSessions.add(event.sessionID);
                  return;
                }
                if (evaluation.reason === "quota_unknown" && config.mode === "block") {
                  await putEntry(event.sessionID, blindText(evaluation, config.hardStaleMs));
                  markedSessions.add(event.sessionID);
                  return;
                }
                if (markedSessions.has(event.sessionID)) {
                  await removeEntry(event.sessionID);
                  markedSessions.delete(event.sessionID);
                }
              } catch (err) {
                // Only the deliberate quota block escapes; every
                // internal failure fails open (the call proceeds).
                if ((err as { modeltallyBlock?: boolean })?.modeltallyBlock === true) throw err;
                console.error(`[modeltally] hook failed open: ${err instanceof Error ? err.name : "Error"}`);
              }
            },
            { providerID: GO_QUOTA_POLICY.providerId },
          ),
        );
      } catch (err) {
        console.error(`[modeltally] context hook registration failed: ${err instanceof Error ? err.name : "Error"}`);
      }
      try {
        registrations.push(
          await ctx.session.hook("context", async (event) => {
            try {
              if (!markedSessions.has(event.sessionID)) return;
              if (event.model !== undefined && event.model.providerID !== GO_QUOTA_POLICY.providerId) {
                await removeEntry(event.sessionID);
                markedSessions.delete(event.sessionID);
              }
            } catch (err) {
              console.error(`[modeltally] cleanup hook failed open: ${err instanceof Error ? err.name : "Error"}`);
            }
          }),
        );
      } catch (err) {
        console.error(`[modeltally] cleanup hook registration failed: ${err instanceof Error ? err.name : "Error"}`);
      }
    }

    function readRecommend(): Record<string, unknown> {
      try {
        if (!existsSync(sidecarPath)) return { sidecarUnavailable: true };
        const opened = openSidecar(sidecarPath, { create: false, readOnly: true });
        try {
          const outcomes = opened.database.transaction((tx) => opened.store.listOutcomes(tx, 100_001));
          const r = computeRecommendations(outcomes, Date.now());
          return {
            // successRatePercentScaled is bigint in core: stringify
            // for JSON here (the CLI print helper handles its own).
            groups: r.groups.map((g) => ({
              ...g,
              successRatePercentScaled: g.successRatePercentScaled.toString(),
            })),
            untaggedFailures: r.untaggedFailures,
            outcomesTruncated: outcomes.length > 100_000,
          };
        } finally {
          opened.database.close();
        }
      } catch {
        return { sidecarUnavailable: true };
      }
    }

    async function buildStatus(): Promise<Record<string, unknown>> {
      const base: Record<string, unknown> = {
        plugin: "modeltally",
        hostVersion,
        supportedHostVersion: SUPPORTED_HOST_VERSION,
        mode: config?.mode ?? "off",
        armed: inertReason === undefined && config !== undefined && config.mode !== "off",
        ...(inertReason !== undefined ? { inertReason } : {}),
        ...(config !== undefined
          ? {
              thresholds: {
                warnRemainingPercent: config.warnRemainingPercent,
                blockRemainingPercent: config.blockRemainingPercent,
              },
            }
          : {}),
        journalSummary: summarizeGateEvaluations(journal.readAll()),
        recommend: readRecommend(),
      };
      if (inertReason !== undefined || config === undefined || config.mode === "off") {
        return { ...base, quota: { decision: null, reason: inertReason ?? "mode_off" } };
      }
      const nowMs = Date.now();
      // Status is cache-only: it never fetches and writes nothing
      // (no cache saves, no journal appends) — quota_unknown when
      // no usable cached snapshot exists.
      let result: GateSnapshotResult | undefined;
      try {
        const entry = await cache.load();
        result = snapshotFromCacheEntry(entry, resolveKey(nowMs).identity, nowMs, config.hardStaleMs);
      } catch {
        result = undefined;
      }
      const evaluation = evaluateUsageGate({
        ...(result?.snapshot !== undefined ? { snapshot: result.snapshot } : {}),
        nowMs,
        thresholds: {
          warnRemainingPercent: config.warnRemainingPercent,
          blockRemainingPercent: config.blockRemainingPercent,
        },
        policy: GO_QUOTA_POLICY,
        ttlMs: config.ttlMs,
        ...(result?.staleAgeMs !== undefined ? { staleAgeMs: result.staleAgeMs } : {}),
      });
      return {
        ...base,
        quota: {
          decision: evaluation.decision,
          action: gateActionFor(config.mode, evaluation),
          reason: evaluation.reason,
          partialBlind: evaluation.partialBlind,
          tightestWindow: evaluation.tightestWindow ?? null,
          remainingBoundsByWindow: Object.fromEntries(
            Object.entries(evaluation.remainingBoundsByWindow).map(([k, v]) => [k, v.toString()]),
          ),
          windowStates: evaluation.windowStates,
          unhandledWindows: evaluation.unhandledWindows,
          observedAtMs: evaluation.observedAtMs ?? null,
          staleAgeMs: evaluation.staleAgeMs ?? null,
          ...(result?.errorKind !== undefined ? { errorKind: result.errorKind } : {}),
        },
      };
    }

    try {
      registrations.push(
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "modeltally_status",
            description:
              "Report ModelTally quota gate status: current hypothetical/actual gate decision, journal summary, and recommend groups. Read-only; never modifies the sidecar.",
            input: {
              type: "object",
              properties: {},
              additionalProperties: false,
            },
            execute: async () => {
              try {
                return { content: JSON.stringify(await buildStatus(), null, 2) };
              } catch (err) {
                console.error(`[modeltally] status failed: ${err instanceof Error ? err.name : "Error"}`);
                return { content: JSON.stringify({ plugin: "modeltally", errorKind: "status_failed" }) };
              }
            },
          });
        }),
      );
    } catch (err) {
      console.error(`[modeltally] status tool registration failed: ${err instanceof Error ? err.name : "Error"}`);
    }

    return async () => {
      const disposals = registrations.map(async (registration) => {
        try {
          await registration.dispose?.();
        } catch {
          // Disposal is best-effort.
        }
      });
      const removals = [...markedSessions].map((sessionID) => removeEntry(sessionID));
      markedSessions.clear();
      await Promise.allSettled([...removals, ...disposals]);
    };
  },
});
