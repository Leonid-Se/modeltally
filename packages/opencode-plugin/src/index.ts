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
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  GO_QUOTA_POLICY,
  evaluateUsageGate,
  gateActionFor,
  gateEvaluationRecord,
  getGateSnapshot,
  snapshotFromCacheEntry,
  summarizeGateEvaluations,
  type CacheIdentity,
  type GateEvaluation,
  type GateMode,
  type GateSnapshotResult,
} from "../../../src/core/quota-gate.js";
import { computeRecommendations } from "../../../src/core/recommend.js";
import { assertSafeGoUsageUrl, DEFAULT_GO_USAGE_URL, fetchGoUsage, GoUsageError } from "../../../src/adapters/usage/go-usage.js";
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
  const modeRaw = raw["mode"] === undefined ? "warn" : raw["mode"];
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
  const pct = bound !== undefined ? Number(bound) / 1_000_000 : "?";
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

function warnThresholdText(ev: GateEvaluation, config: ResolvedConfig): string {
  return ev.decision === "block"
    ? `block threshold (${config.blockRemainingPercent}%)`
    : `warn threshold (${config.warnRemainingPercent}%)`;
}

function warnText(ev: GateEvaluation, config: ResolvedConfig): string {
  const strong = ev.decision === "block"
    ? `${warnThresholdText(ev, config)} reached; warn mode allows this call. `
    : "";
  return `ModelTally quota warning: ${strong}${boundText(ev, config.hardStaleMs)} Consider wrapping up or switching model soon.`;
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

function hookDeadline(ms: number) {
  const end = performance.now() + ms;
  const controller = new AbortController();
  let expire!: () => void;
  const elapsed = new Promise<undefined>((resolve) => {
    expire = () => {
      controller.abort();
      resolve(undefined);
    };
  });
  const timer = setTimeout(expire, Math.max(0, end - performance.now()));
  return {
    signal: controller.signal,
    wait<T>(operation: Promise<T>): Promise<T | undefined> {
      if (performance.now() >= end) expire();
      return Promise.race([elapsed, operation]);
    },
    close: () => clearTimeout(timer),
  };
}

type HookDeadline = ReturnType<typeof hookDeadline>;

function readKeyOffThread(sourceDbPath: string, signal?: AbortSignal): Promise<GoUsageKeyResolution> {
  signal?.throwIfAborted();
  const workerFile = import.meta.url.endsWith(".ts") ? "./credential-worker.ts" : "./credential-worker.js";
  const worker = new Worker(new URL(workerFile, import.meta.url), { workerData: sourceDbPath, env: {} });
  const abort = () => { void worker.terminate().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  return new Promise<GoUsageKeyResolution>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("credential reader exited")));
  }).finally(() => signal?.removeEventListener("abort", abort));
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
    let inertKind = hostVersion !== SUPPORTED_HOST_VERSION ? "unsupported_host_version" : "invalid_options";
    if (inertReason === undefined && config?.goUrl !== undefined) {
      try {
        assertSafeGoUsageUrl(config.goUrl);
      } catch {
        inertReason = "invalid goUrl option (must be https, or http on loopback)";
        inertKind = "invalid_go_url";
      }
    }
    if (inertReason !== undefined) console.error(`[modeltally] inert: ${inertKind}`);

    const homeDir = homedir();
    const stateDir = resolveStateDir({ env: process.env, homeDir });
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
    type EntryState = { generation: number; value: string | undefined; pending: number; warned: boolean; notifiedKey: string | undefined };
    const entries = new Map<string, EntryState>();
    let disposed = false;

    let keyMemo: { readonly atMs: number; readonly resolution: GoUsageKeyResolution } | undefined;
    async function resolveKey(nowMs: number, signal?: AbortSignal): Promise<GoUsageKeyResolution> {
      if (keyMemo !== undefined && nowMs - keyMemo.atMs >= 0 && nowMs - keyMemo.atMs < KEY_MEMO_MS) {
        return keyMemo.resolution;
      }
      let resolution = resolveGoUsageApiKey({
        config: {
          ...(config?.goUrl !== undefined ? { goUrl: config.goUrl } : {}),
          ...(config?.apiKeyEnv !== undefined ? { apiKeyEnv: config.apiKeyEnv } : {}),
        },
        env: process.env,
      });
      if (resolution.apiKey === undefined && sourceDbPath !== undefined &&
          (config?.goUrl === undefined || config.goUrl === DEFAULT_GO_USAGE_URL)) {
        resolution = await readKeyOffThread(sourceDbPath, signal);
      }
      if (!signal?.aborted && (keyMemo === undefined || keyMemo.atMs <= nowMs)) {
        keyMemo = { atMs: nowMs, resolution };
      }
      return resolution;
    }

    let inFlight: Promise<GateSnapshotResult> | undefined;
    function getSnapshotOnce(nowMs: number, budget: HookDeadline, settings: ResolvedConfig): Promise<GateSnapshotResult> {
      if (inFlight !== undefined) return inFlight;
      let identity: CacheIdentity | undefined;
      let fetching = false;
      const operation = Promise.resolve().then(async () => {
        const key = await resolveKey(nowMs, budget.signal);
        budget.signal.throwIfAborted();
        identity = key.identity;
        return getGateSnapshot({
          fetcher: {
            async fetch({ nowMs: capturedAtMs, signal }) {
              signal?.throwIfAborted();
              if (key.apiKey === undefined) throw new GoUsageError("go usage: API key is empty", "invalid_key");
              fetching = true;
              try {
                return await fetchGoUsage({
                  apiKey: key.apiKey,
                  capturedAtMs,
                  ...(settings.goUrl !== undefined ? { url: settings.goUrl } : {}),
                  ...(signal !== undefined ? { signal } : {}),
                });
              } finally {
                if (!signal?.aborted) fetching = false;
              }
            },
          },
          cache: {
            load: (...args) => cache.load(...args),
            save: (entry) => budget.signal.aborted ? Promise.resolve() : cache.save(entry),
          },
          identity,
          nowMs,
          ttlMs: settings.ttlMs,
          hardStaleMs: settings.hardStaleMs,
          negativeCacheMs: NEGATIVE_CACHE_MS,
          signal: budget.signal,
        });
      });
      const p = budget.wait(operation).then((result) => {
        if (result !== undefined) return result;
        if (identity === undefined) return { errorKind: "timeout" };
        // Disk has already had its chance. Use strictly identity-bound
        // memory when the budget is exhausted, without starting a second read.
        const entry = cache.peek(identity, nowMs);
        const fallback = snapshotFromCacheEntry(entry, identity, nowMs, settings.hardStaleMs, settings.ttlMs);
        if (fetching) {
          void cache.save({ ...entry, identity, lastError: { kind: "timeout", atMs: nowMs } }).catch(() => {});
        }
        return { ...fallback, errorKind: "timeout" };
      }).finally(() => {
        if (inFlight === p) inFlight = undefined;
      });
      inFlight = p;
      return p;
    }

    async function evaluateNow(event: {
      readonly model?: { readonly providerID?: string; readonly id?: string };
    }, settings: ResolvedConfig, budget: HookDeadline, nowMs: number) {
      // The flight owner's deadline is no later than any joining hook's.
      const result = await getSnapshotOnce(nowMs, budget, settings);
      const thresholds = {
        warnRemainingPercent: settings.warnRemainingPercent,
        blockRemainingPercent: settings.blockRemainingPercent,
      };
      const evaluation = evaluateUsageGate({
        ...(result.snapshot !== undefined ? { snapshot: result.snapshot } : {}),
        nowMs,
        thresholds,
        policy: GO_QUOTA_POLICY,
        ttlMs: settings.ttlMs,
        ...(result.staleAgeMs !== undefined ? { staleAgeMs: result.staleAgeMs } : {}),
      });
      const appended = journal.append(
        gateEvaluationRecord({
          evaluation,
          mode: settings.mode,
          providerId: event.model?.providerID ?? GO_QUOTA_POLICY.providerId,
          modelId: event.model?.id ?? "unknown",
          atMs: nowMs,
          thresholds,
        }),
      );
      return { evaluation, appended };
    }

    async function writeEntry(sessionID: string, state: EntryState): Promise<void> {
      const { generation, value } = state;
      state.pending += 1;
      try {
        const entry = ctx.session.instructions.entry;
        if (value === undefined) await entry.remove({ sessionID, key: ENTRY_KEY });
        else await entry.put({ sessionID, key: ENTRY_KEY, value });
      } catch {
        // Entry I/O is best-effort and does not change the gate outcome.
      } finally {
        state.pending -= 1;
        // A timeout does not cancel the host operation. Reapply the
        // latest requested state if an earlier mutation completes late.
        if (state.generation !== generation) void writeEntry(sessionID, state);
        if (state.pending === 0 && state.value === undefined) entries.delete(sessionID);
      }
    }

    function boundedEntry(sessionID: string, value: string | undefined, budget: HookDeadline, warned = false) {
      const state = entries.get(sessionID) ?? { generation: 0, value: undefined, pending: 0, warned: false, notifiedKey: undefined };
      state.generation += 1;
      state.value = value;
      state.warned = value !== undefined && (warned || state.warned);
      if (value === undefined) state.notifiedKey = undefined;
      entries.set(sessionID, state);
      return budget.wait(writeEntry(sessionID, state));
    }

    // User-facing surface (§4.4 fallback): a synthetic notice lands in
    // the transcript as a synthetic message, unlike the keyed entry
    // which the host only announces. Sent once per distinct warning
    // state per session; the admitted notice wakes one extra model
    // step in the same execution (probed 2026-12-16), and the dedup
    // key prevents a notice loop. Failures and timeouts are
    // best-effort and never change the gate outcome.
    // Distinct-state key: reset time counts (a rolled window is new
    // information); observed/validity timestamps are excluded because
    // they change on every fetch and would re-notify every step.
    function noticeKeyFor(ev: GateEvaluation): string {
      const bound = ev.tightestWindow !== undefined ? ev.remainingBoundsByWindow[ev.tightestWindow] : undefined;
      const reset = ev.tightestWindow !== undefined ? ev.resetsAtByWindow[ev.tightestWindow] : undefined;
      return [ev.decision, ev.reason, ev.tightestWindow ?? "", bound?.toString() ?? "", reset?.toString() ?? "", ev.partialBlind ? "1" : "0"].join("\u0000");
    }

    type NoticeOutcome = "admitted" | "failed" | "timeout" | "unavailable";

    async function boundedNotice(sessionID: string, text: string, budget: HookDeadline): Promise<NoticeOutcome> {
      try {
        const synthetic = (ctx.session as { synthetic?: unknown }).synthetic;
        if (typeof synthetic !== "function") return "unavailable";
        const operation = Promise.resolve().then(() => (synthetic as (input: unknown) => Promise<unknown>).call(ctx.session, {
          sessionID,
          text,
          description: "ModelTally quota notice",
          delivery: "queue",
          resume: false,
        }));
        const admitted = await budget.wait(operation.then(() => "admitted" as const));
        return admitted ?? "timeout";
      } catch {
        return "failed";
      }
    }

    async function notifyOnce(sessionID: string, ev: GateEvaluation, text: string, budget: HookDeadline, generation: number): Promise<void> {
      const state = entries.get(sessionID);
      if (state === undefined || state.generation !== generation || disposed) return;
      const key = noticeKeyFor(ev);
      if (state.notifiedKey === key) return;
      const outcome = await boundedNotice(sessionID, text, budget);
      // The entry wait may have raced a recovery, provider switch or
      // disposal; only the hook that owns the current generation may
      // mark the notice sent. Admitted and timed-out admissions count
      // as sent (a timeout may still land); failed/unavailable ones
      // are retried on the next step.
      const current = entries.get(sessionID);
      if (current === undefined || current !== state || current.generation !== generation || disposed) return;
      if (outcome === "admitted" || outcome === "timeout") current.notifiedKey = key;
    }

    const registrations: Array<{ dispose?: () => Promise<void> | void }> = [];
    let registrationError: { hook: "context" | "cleanup"; kind: string } | undefined;
    function hookRegistrationFailed(hook: "context" | "cleanup", err: unknown) {
      const kind = err instanceof Error ? err.name : "Error";
      registrationError ??= { hook, kind };
      console.error(`[modeltally] ${hook} hook registration failed: ${kind}`);
    }

    if (inertReason === undefined && config !== undefined && config.mode !== "off") {
      try {
        registrations.push(
          await ctx.session.hook(
            "context",
            async (event) => {
              const budget = hookDeadline(config.hookBudgetMs);
              let appended: Promise<boolean> | undefined;
              try {
                if (disposed || registrationError !== undefined) return;
                const evaluated = await evaluateNow(event, config, budget, Date.now());
                appended = evaluated.appended;
                const { evaluation } = evaluated;
                if (disposed || registrationError !== undefined || config.mode === "observe") return;
                const action = gateActionFor(config.mode, evaluation);
                if (action === "block") {
                  const text = blockText(evaluation, config.hardStaleMs);
                  await boundedEntry(event.sessionID, text, budget, true);
                  const blockError = new Error(text) as Error & {
                    modeltallyBlock?: boolean;
                  };
                  blockError.modeltallyBlock = true;
                  throw blockError;
                }
                if (action === "warn") {
                  const text = warnText(evaluation, config);
                  const entryWait = boundedEntry(event.sessionID, text, budget, true);
                  const generation = entries.get(event.sessionID)?.generation ?? -1;
                  await entryWait;
                  await notifyOnce(event.sessionID, evaluation, text, budget, generation);
                  event.system.push({
                    type: "text",
                    text: `ModelTally quota warning: ${evaluation.tightestWindow ?? "?"} is at or below the ${warnThresholdText(evaluation, config)}. See the modeltally-quota context entry.`,
                  });
                  return;
                }
                const marked = entries.get(event.sessionID);
                if (evaluation.reason === "partial_blind" ||
                    (evaluation.reason === "quota_unknown" && (config.mode === "block" || marked?.warned))) {
                  const text = blindText(evaluation, config.hardStaleMs);
                  const entryWait = boundedEntry(event.sessionID, text, budget);
                  const generation = entries.get(event.sessionID)?.generation ?? -1;
                  await entryWait;
                  await notifyOnce(event.sessionID, evaluation, text, budget, generation);
                  return;
                }
                if (marked?.value !== undefined) {
                  await boundedEntry(event.sessionID, undefined, budget);
                }
              } catch (err) {
                // Only the deliberate quota block escapes; every
                // internal failure fails open (the call proceeds).
                if ((err as { modeltallyBlock?: boolean })?.modeltallyBlock === true) throw err;
                console.error(`[modeltally] hook failed open: ${err instanceof Error ? err.name : "Error"}`);
              } finally {
                if (appended !== undefined) await budget.wait(appended);
                budget.close();
              }
            },
            { providerID: GO_QUOTA_POLICY.providerId },
          ),
        );
      } catch (err) {
        hookRegistrationFailed("context", err);
      }
      try {
        registrations.push(
          await ctx.session.hook("context", async (event) => {
            const budget = hookDeadline(config.hookBudgetMs);
            try {
              if (disposed || registrationError !== undefined || entries.get(event.sessionID)?.value === undefined) return;
              if (event.model !== undefined && event.model.providerID !== GO_QUOTA_POLICY.providerId) {
                await boundedEntry(event.sessionID, undefined, budget);
              }
            } catch (err) {
              console.error(`[modeltally] cleanup hook failed open: ${err instanceof Error ? err.name : "Error"}`);
            } finally {
              budget.close();
            }
          }),
        );
      } catch (err) {
        hookRegistrationFailed("cleanup", err);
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
      const records = journal.readAll();
      const base: Record<string, unknown> = {
        plugin: "modeltally",
        hostVersion,
        supportedHostVersion: SUPPORTED_HOST_VERSION,
        mode: config?.mode ?? "off",
        armed: inertReason === undefined && registrationError === undefined && !disposed &&
          config !== undefined && config.mode !== "off",
        ...(inertReason !== undefined ? { inertReason } : {}),
        ...(registrationError !== undefined ? { registrationError } : {}),
        ...(config !== undefined
          ? {
              thresholds: {
                warnRemainingPercent: config.warnRemainingPercent,
                blockRemainingPercent: config.blockRemainingPercent,
              },
            }
          : {}),
        journalSummary: summarizeGateEvaluations(records),
        recommend: readRecommend(),
      };
      if (inertReason !== undefined || registrationError !== undefined || disposed || config === undefined || config.mode === "off") {
        const reason = inertReason ?? (registrationError !== undefined ? "registration_failed" : "mode_off");
        return { ...base, quota: { decision: null, reason } };
      }
      const nowMs = Date.now();
      // Status is cache-only: it never fetches and writes nothing
      // (no cache saves, no journal appends) — quota_unknown when
      // no usable cached snapshot exists.
      let result: GateSnapshotResult | undefined;
      try {
        const { identity } = await resolveKey(nowMs);
        const entry = await cache.load(identity, nowMs, config.ttlMs, NEGATIVE_CACHE_MS);
        result = snapshotFromCacheEntry(entry, identity, nowMs, config.hardStaleMs, config.ttlMs);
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
      const action = gateActionFor(config.mode, evaluation);
      const lastObserve = config.mode === "observe" ? records.filter((r) => r.mode === "observe").at(-1) : undefined;
      return {
        ...base,
        quota: {
          decision: action === "observe" ? "allow" : action,
          wouldDecision: evaluation.decision,
          action,
          ...(config.mode === "observe" ? { lastHypotheticalDecision: lastObserve?.decision ?? null } : {}),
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
          ...(result?.errorKind === "unauthorized" || result?.errorKind === "forbidden"
            ? { misconfiguration: true }
            : {}),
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
      disposed = true;
      const budget = hookDeadline(config?.hookBudgetMs ?? 3000);
      const disposals = registrations.map(async (registration) => {
        try {
          await registration.dispose?.();
        } catch {
          // Disposal is best-effort.
        }
      });
      try {
        const removals = [...entries]
          .filter(([, state]) => state.value !== undefined)
          .map(([sessionID]) => boundedEntry(sessionID, undefined, budget));
        await Promise.allSettled([...removals, ...disposals]);
      } finally {
        budget.close();
      }
    };
  },
});
