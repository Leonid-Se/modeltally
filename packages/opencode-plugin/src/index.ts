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
import {
  computeHostRecommendations,
  type DeniedRecommendGroup,
} from "../../../src/core/privacy.js";
import type { RecommendGroup } from "../../../src/core/recommend.js";
import { assertSafeGoUsageUrl, DEFAULT_GO_USAGE_URL, fetchGoUsage, GoUsageError } from "../../../src/adapters/usage/go-usage.js";
import { resolveGoUsageApiKey, type GoUsageKeyResolution } from "../../../src/adapters/usage/key.js";
import { resolvePaths, resolveStateDir } from "../../../src/adapters/fs/path.js";
import {
  openObserverRuntime,
  readRecommendationInputs,
} from "../../../src/adapters/sidecar/plugin-runtime.js";
import { FileUsageCache, GateJournal } from "./file-cache.js";
import { hasShowableIndicatorWindow, indicatorFromEvaluation, type QuotaIndicatorState } from "../../../src/core/quota-indicator.js";
import { QuotaIndicatorRpc } from "./rpc-contract.js";
import { ObserverRpc } from "./observer-rpc.js";
import { validateOptions, SUPPORTED_HOST_VERSION, isSupportedHostVersion, type ResolvedConfig } from "./options.js";
export { validateOptions, SUPPORTED_HOST_VERSION, isSupportedHostVersion } from "./options.js";
const ENTRY_KEY = "modeltally-quota";
const NEGATIVE_CACHE_MS = 60_000;
const KEY_MEMO_MS = 60_000;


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
    const hostSupported = isSupportedHostVersion(hostVersion);
    let inertReason: string | undefined =
      !hostSupported
        ? `unsupported host version ${hostVersion} (tested ${SUPPORTED_HOST_VERSION})`
        : config === undefined
          ? `invalid options: ${"error" in validated ? validated.error : "unknown"}`
          : undefined;
    let inertKind = !hostSupported ? "unsupported_host_version" : "invalid_options";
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
    type EntryState = { generation: number; value: string | undefined; pending: number; warned: boolean; notifiedKey: string | undefined; entryKey?: string };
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
      publishIndicator(indicatorFromEvaluation(evaluation, {
        mode: settings.mode,
        thresholds,
        ttlMs: settings.ttlMs,
        hardStaleMs: settings.hardStaleMs,
        publishedAtMs: nowMs,
      }));
      return { evaluation, appended };
    }

    async function writeEntry(sessionID: string, state: EntryState): Promise<boolean> {
      const { generation, value } = state;
      state.pending += 1;
      let written = false;
      try {
        const entry = ctx.session.instructions.entry;
        if (value === undefined) await entry.remove({ sessionID, key: ENTRY_KEY });
        else await entry.put({ sessionID, key: ENTRY_KEY, value });
        written = true;
      } catch {
        // Entry I/O is best-effort and does not change the gate outcome.
      } finally {
        state.pending -= 1;
        // A timeout does not cancel the host operation. Reapply the
        // latest requested state if an earlier mutation completes late.
        if (state.generation !== generation) void writeEntry(sessionID, state);
        if (state.pending === 0 && state.value === undefined) entries.delete(sessionID);
      }
      return written;
    }

    function boundedEntry(
      sessionID: string,
      value: string | undefined,
      budget: HookDeadline,
      warned = false,
      dedupeKey?: string,
    ) {
      const state = entries.get(sessionID) ?? { generation: 0, value: undefined, pending: 0, warned: false, notifiedKey: undefined };
      // Same warning state: the entry already carries it. Rewriting it
      // would only churn the model context with a new observed-at time.
      if (value !== undefined && dedupeKey !== undefined &&
          state.entryKey === dedupeKey && state.value !== undefined) {
        state.warned = warned || state.warned;
        entries.set(sessionID, state);
        return Promise.resolve();
      }
      state.generation += 1;
      state.value = value;
      state.warned = value !== undefined && (warned || state.warned);
      if (value === undefined) {
        state.notifiedKey = undefined;
        state.entryKey = undefined;
      } else if (dedupeKey !== undefined) {
        state.entryKey = dedupeKey;
      }
      entries.set(sessionID, state);
      const written = writeEntry(sessionID, state);
      // A failed put was not delivered: forget the dedupe key so the
      // next step retries instead of treating the warning as shown.
      return budget.wait(written.then((ok) => {
        if (!ok && state.entryKey === dedupeKey) state.entryKey = undefined;
      }));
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
        // Never even attempt the side-effect once the hook budget is
        // exhausted (the entry wait may have consumed it): the call
        // is retried on the next step instead of landing after the
        // hook already timed out. The re-check inside the then()
        // covers an abort between scheduling and the microtask run;
        // check-and-call are synchronous, so no abort can slip
        // between them. An abort after the call keeps the existing
        // indeterminate-timeout semantics.
        if (budget.signal.aborted) return "failed";
        // `invoked` separates suppressed-before-call (retry next
        // step) from called-but-unsettled (indeterminate timeout):
        // when the deadline expires inside wait() before the
        // microtask runs, the elapsed side wins the race and the
        // suppressed call must not be reported as a timeout, or
        // notifyOnce would mark a never-sent notice as sent.
        let invoked = false;
        const operation = Promise.resolve().then(() => {
          if (budget.signal.aborted) throw new Error("hook budget exhausted before synthetic notice");
          invoked = true;
          return (synthetic as (input: unknown) => Promise<unknown>).call(ctx.session, {
          sessionID,
          text,
          description: "ModelTally quota notice",
          delivery: "queue",
          resume: false,
          });
        });
        const admitted = await budget.wait(operation.then(() => "admitted" as const));
        return admitted ?? (invoked ? "timeout" : "failed");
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

    // Indicator publisher (tui-quota-indicator §5b/5c): one RPC
    // contract serves every UI part; the handler is cache-first
    // (the status tool's path) and runs at most one bounded
    // recovery fetch when no showable cached window exists.
    // Registration is
    // best-effort on supported hosts and happens even when
    // off/invalid (decision D2: publish an explicit off/inert
    // state); on an unsupported host nothing registers at all.
    // Failures never touch the gate and surface in status.
    let rpcRegistration: { events: { emit: (...args: never[]) => Promise<void> } } | undefined;
    function publishIndicator(state: QuotaIndicatorState): void {
      try {
        void rpcRegistration?.events.emit(...(["changed", state] as never[]))?.catch(() => {});
      } catch {
        // Best-effort: emit failures never reach the hook.
      }
    }
    function unavailableIndicator(
      inert: string | undefined,
      mode: GateMode,
      thresholds: { warnRemainingPercent: number; blockRemainingPercent: number },
      ttlMs: number,
      hardStaleMs: number,
      nowMs: number,
    ): QuotaIndicatorState {
      return {
        v: 1,
        source: "gate",
        mode,
        ...(inert !== undefined ? { inert } : {}),
        decision: "allow",
        action: "allow",
        reason: inert ?? (mode === "off" ? "mode_off" : "quota_unknown"),
        partialBlind: false,
        windows: [],
        thresholds,
        ttlMs,
        hardStaleMs,
        publishedAtMs: nowMs,
      };
    }
    // Shared cache-only quota path for the indicator RPC handler
    // and the status tool: identity resolution and cache load
    // (both bounded by the caller's signal), snapshot, evaluation.
    // Never fetches /usage. Resolution may spawn the credential
    // worker exactly as the status tool always could; the signal
    // bounds it.
    async function quotaEvaluationFromCache(
      nowMs: number,
      signal?: AbortSignal,
    ): Promise<{ evaluation: GateEvaluation; result: GateSnapshotResult | undefined }> {
      const settings = config!;
      const thresholds = {
        warnRemainingPercent: settings.warnRemainingPercent,
        blockRemainingPercent: settings.blockRemainingPercent,
      };
      try {
        const { identity } = await resolveKey(nowMs, signal);
        const entry = await cache.load(identity, nowMs, settings.ttlMs, NEGATIVE_CACHE_MS, signal);
        const result = snapshotFromCacheEntry(entry, identity, nowMs, settings.hardStaleMs, settings.ttlMs);
        const evaluation = evaluateUsageGate({
          ...(result?.snapshot !== undefined ? { snapshot: result.snapshot } : {}),
          nowMs,
          thresholds,
          policy: GO_QUOTA_POLICY,
          ttlMs: settings.ttlMs,
          ...(result?.staleAgeMs !== undefined ? { staleAgeMs: result.staleAgeMs } : {}),
        });
        return { evaluation, result };
      } catch {
        return {
          evaluation: evaluateUsageGate({ nowMs, thresholds, policy: GO_QUOTA_POLICY, ttlMs: settings.ttlMs }),
          result: undefined,
        };
      }
    }
    // Last indicator-triggered recovery fetch (rate limit only ever
    // gates recovery attempts, never the cache path itself).
    let lastIndicatorRecoveryMs = 0;
    async function buildIndicatorFromCache(nowMs: number): Promise<QuotaIndicatorState> {
      const thresholds = config !== undefined
        ? { warnRemainingPercent: config.warnRemainingPercent, blockRemainingPercent: config.blockRemainingPercent }
        : { warnRemainingPercent: 20, blockRemainingPercent: 5 };
      const ttlMs = config?.ttlMs ?? 300_000;
      const hardStaleMs = config?.hardStaleMs ?? 3_600_000;
      if (inertReason !== undefined || config === undefined) {
        return unavailableIndicator(inertKind, config?.mode ?? "off", thresholds, ttlMs, hardStaleMs, nowMs);
      }
      if (config.mode === "off") {
        return unavailableIndicator(undefined, "off", thresholds, ttlMs, hardStaleMs, nowMs);
      }
      if (disposed) {
        return unavailableIndicator("disposed", config.mode, thresholds, ttlMs, hardStaleMs, nowMs);
      }
      if (registrationError !== undefined) {
        return unavailableIndicator("registration_failed", config.mode, thresholds, ttlMs, hardStaleMs, nowMs);
      }
      try {
        const { evaluation } = await quotaEvaluationFromCache(nowMs, AbortSignal.timeout(config.hookBudgetMs));
        const cachedState = indicatorFromEvaluation(evaluation, {
          mode: config.mode,
          thresholds,
          ttlMs: config.ttlMs,
          hardStaleMs: config.hardStaleMs,
          publishedAtMs: nowMs,
        });
        if (!hasShowableIndicatorWindow(cachedState, nowMs)) {
          // No showable cached window (missing/hard-stale snapshot, or
          // every showable window dead by reset/TTL within
          // hard-staleness): an idle window would otherwise show
          // "quota ?" until the
          // next Go model call. Run one bounded recovery fetch via
          // the shared single-flight gate path (rate-limited so a
          // down provider is not hammered by GUI polls), publish
          // it, and answer from it. No journal record: this is not
          // a gate decision for a real call.
          const recoveryNow = Date.now();
          if (recoveryNow - lastIndicatorRecoveryMs >= 60_000) {
            lastIndicatorRecoveryMs = recoveryNow;
            const budget = hookDeadline(config.hookBudgetMs);
            try {
              const recovered = await getSnapshotOnce(recoveryNow, budget, config);
              if (recovered.snapshot !== undefined) {
                const recoveredEvaluation = evaluateUsageGate({
                  snapshot: recovered.snapshot,
                  nowMs: recoveryNow,
                  thresholds,
                  policy: GO_QUOTA_POLICY,
                  ttlMs: config.ttlMs,
                  ...(recovered.staleAgeMs !== undefined ? { staleAgeMs: recovered.staleAgeMs } : {}),
                });
                publishIndicator(indicatorFromEvaluation(recoveredEvaluation, {
                  mode: config.mode,
                  thresholds,
                  ttlMs: config.ttlMs,
                  hardStaleMs: config.hardStaleMs,
                  publishedAtMs: Date.now(),
                }));
                return indicatorFromEvaluation(recoveredEvaluation, {
                  mode: config.mode,
                  thresholds,
                  ttlMs: config.ttlMs,
                  hardStaleMs: config.hardStaleMs,
                  publishedAtMs: Date.now(),
                });
              }
            } catch {
              // Fall through to the cache-only evaluation below.
            } finally {
              budget.close();
            }
          }
        }
        return cachedState;
      } catch {
        return unavailableIndicator(undefined, config.mode, thresholds, ttlMs, hardStaleMs, nowMs);
      }
    }
    // Policy split (audit N2): on an unsupported host the plugin
    // is inert and registers nothing (plugin-enforce inert
    // policy); on a supported host, off/invalid configurations
    // still publish their explicit off/inert payloads (D2).
    let rpcRegistrationError: { kind: string } | undefined;
    if (hostSupported) {
      try {
        const rpc = (ctx as { rpc?: { register?: unknown } }).rpc;
        if (typeof rpc?.register !== "function") {
          rpcRegistrationError = { kind: "unavailable" };
        } else {
          rpcRegistration = await (rpc.register as (definition: unknown, handlers: unknown) => Promise<typeof rpcRegistration>)(
            QuotaIndicatorRpc,
            { getIndicator: async () => buildIndicatorFromCache(Date.now()) },
          );
          if (rpcRegistration == null) {
            rpcRegistrationError = { kind: "unresolved" };
          } else {
            registrations.push(rpcRegistration as { dispose?: () => Promise<void> | void });
          }
        }
      } catch (err) {
        rpcRegistrationError = { kind: err instanceof Error ? err.name : "Error" };
        console.error(`[modeltally] indicator rpc registration failed: ${rpcRegistrationError.kind}`);
      }
    }

    if (inertReason === undefined && config?.observationEnabled === true) {
      try {
        const observer = openObserverRuntime(sidecarPath);
        const registration = await ctx.rpc.register(ObserverRpc, {
          launch: observer.launch, heartbeat: observer.heartbeat, close: observer.close,
        });
        if (registration != null) registrations.push(registration);
      } catch {
        // Observation cannot change a quota decision or action.
      }
    }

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
                  const entryWait = boundedEntry(event.sessionID, text, budget, true, noticeKeyFor(evaluation));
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
                  const entryWait = boundedEntry(event.sessionID, text, budget, false, noticeKeyFor(evaluation));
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

    async function readRecommend(): Promise<Record<string, unknown>> {
      try {
        if (!existsSync(sidecarPath)) return { sidecarUnavailable: true };
          const { outcomes, snapshots } = readRecommendationInputs(sidecarPath);
          // The host's own catalog is the authority on what it allows;
          // when it cannot be read, eligibility stays explicitly unknown.
          let hostAllowedModels: { providerId: string; modelId: string }[] | undefined;
          try {
            const listed = await ctx.model.list({ location: { directory: ctx.location.directory } });
            hostAllowedModels = listed.data
              .filter((m) => m.enabled !== false)
              .map((m) => ({ providerId: m.providerID, modelId: m.modelID }));
          } catch {
            hostAllowedModels = undefined;
          }
          const r = computeHostRecommendations(outcomes, Date.now(), {
            snapshots,
            ...(config?.privacy !== undefined ? { privacyLayers: [config.privacy] } : {}),
            ...(hostAllowedModels !== undefined ? { hostAllowedModels } : {}),
          });
          const serialize = (g: RecommendGroup | DeniedRecommendGroup) => ({
            ...g,
            successRatePercentScaled: g.successRatePercentScaled.toString(),
          });
          return {
            // The learning surface is experimental, not a product promise.
            experimental: true,
            // successRatePercentScaled is bigint in core: stringify
            // for JSON here (the CLI print helper handles its own).
            groups: r.groups.map(serialize),
            deniedGroups: r.deniedGroups.map(serialize),
            untaggedFailures: r.untaggedFailures,
            outcomesTruncated: outcomes.length > 100_000,
          };
      } catch (err) {
        console.error(`[modeltally] recommend status failed: ${err instanceof Error ? err.name : "Error"}`);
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
        ...(config !== undefined
          ? {
              forcedObserve: config.forcedObserve,
              experimental: {
                enforcement: config.mode === "warn" || config.mode === "block",
                observation: config.observationEnabled,
                recommend: true,
              },
            }
          : {}),
        armed: inertReason === undefined && registrationError === undefined && !disposed &&
          config !== undefined && config.mode !== "off",
        ...(inertReason !== undefined ? { inertReason } : {}),
        ...(registrationError !== undefined ? { registrationError } : {}),
        ...(rpcRegistrationError !== undefined ? { rpcRegistrationError } : {}),
        ...(config !== undefined
          ? {
              thresholds: {
                warnRemainingPercent: config.warnRemainingPercent,
                blockRemainingPercent: config.blockRemainingPercent,
              },
            }
          : {}),
        journalSummary: summarizeGateEvaluations(records),
        recommend: await readRecommend(),
      };
      if (inertReason !== undefined || registrationError !== undefined || disposed || config === undefined || config.mode === "off") {
        const reason = inertReason ?? (registrationError !== undefined ? "registration_failed" : "mode_off");
        return { ...base, quota: { decision: null, reason } };
      }
      const nowMs = Date.now();
      // Status is cache-only: it never fetches and writes nothing
      // (no cache saves, no journal appends) — quota_unknown when
      // no usable cached snapshot exists.
      const { evaluation, result } = await quotaEvaluationFromCache(nowMs, AbortSignal.timeout(config.hookBudgetMs));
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
              "Report ModelTally quota status (advisory observation): current hypothetical/actual gate decision, journal summary, and experimental recommend groups. Read-only; never modifies the sidecar and never blocks a call.",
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
