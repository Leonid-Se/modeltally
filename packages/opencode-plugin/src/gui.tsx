// GUI part (tui-quota-indicator §5c): a ComposerPill above the
// session composer showing the gate's remaining quota bound as
// digits (decision D4). Data comes only from the server part's
// indicator RPC (cache-first there, with one bounded recovery
// fetch when no showable cached window exists) — this part never fetches
// /usage, never reads keys or files. Host limits are an opt-in
// labelled fallback (`indicatorHostFallback`, default off) and
// never overwrite a gate answer, whenever it lands.

import { Plugin, ComposerPill } from "@opencode/plugin/gui";
import { createSignal, onCleanup } from "solid-js";
import {
  formatBoundPercent,
  indicatorFromLimits,
  indicatorView,
  isQuotaIndicatorState,
  shortWindowLabel,
  type HostLimitsInfo,
  type QuotaIndicatorState,
} from "../../../src/core/quota-indicator.js";
import { percentFloorScaled } from "../../../src/core/reconcile.js";
import { SUPPORTED_HOST_VERSION } from "./options.js";
import { QuotaIndicatorRpc } from "./rpc-contract.js";

export default Plugin.define({
  setup(ctx) {
    if (ctx.app.version !== SUPPORTED_HOST_VERSION) return;
    // Per-part option parsing: only display keys gate this part.
    // Invalid *gate* options must not hide the pill — the server
    // publishes its inert payload and this part renders it.
    const raw = ctx.options;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
    const styleRaw = raw["indicatorStyle"] === undefined ? "digits" : raw["indicatorStyle"];
    if (styleRaw !== "digits" && styleRaw !== "off") return;
    if (styleRaw === "off") return;
    const pollRaw = raw["indicatorPollSeconds"] === undefined ? 30 : raw["indicatorPollSeconds"];
    if (typeof pollRaw !== "number" || !Number.isInteger(pollRaw) || pollRaw < 10 || pollRaw > 600) return;
    const fallbackRaw = raw["indicatorHostFallback"] === undefined ? false : raw["indicatorHostFallback"];
    if (typeof fallbackRaw !== "boolean") return;
    const numOr = (key: string, fallback: number) => {
      const v = raw[key];
      return typeof v === "number" && Number.isFinite(v) ? v : fallback;
    };
    const warnRaw = numOr("warnRemainingPercent", 20);
    const blockRaw = numOr("blockRemainingPercent", 5);
    const fallbackThresholds =
      warnRaw > 0 && warnRaw <= 100 && blockRaw >= 0 && blockRaw < warnRaw
        ? { warnRemainingPercent: warnRaw, blockRemainingPercent: blockRaw }
        : { warnRemainingPercent: 20, blockRemainingPercent: 5 };
    const ttlRaw = numOr("usageTtlSeconds", 300);
    const hardRaw = numOr("usageHardStaleSeconds", 3600);
    const fallbackTtlMs = Number.isInteger(ttlRaw) && ttlRaw >= 10 && ttlRaw <= 86400 ? ttlRaw * 1000 : 300_000;
    // Keep the pair internally consistent (hard >= ttl) even when
    // only one of the two gate options is valid.
    const fallbackHardStaleMs =
      Number.isInteger(hardRaw) && hardRaw >= 11 && hardRaw <= 604800 && hardRaw * 1000 > fallbackTtlMs
        ? hardRaw * 1000
        : Math.max(3_600_000, fallbackTtlMs);
    const config = {
      indicatorPollSeconds: pollRaw,
      indicatorHostFallback: fallbackRaw,
      fallbackThresholds,
      fallbackTtlMs,
      fallbackHardStaleMs,
    };

    const [state, setState] = createSignal<QuotaIndicatorState | undefined>(undefined);
    const [answered, setAnswered] = createSignal(false);
    const [nowTick, setNowTick] = createSignal(Date.now());
    let answeredByGate = false;
    let lastGatePublishedAtMs = -1;
    let inFlight = false;
    let stopped = false;

    const applyState = (next: QuotaIndicatorState, byGate: boolean) => {
      if (stopped) return;
      if (byGate) {
        // Older RPC answers must not overwrite newer events.
        if (next.publishedAtMs < lastGatePublishedAtMs) return;
        lastGatePublishedAtMs = next.publishedAtMs;
        answeredByGate = true;
      } else if (answeredByGate) {
        // A late fallback answer never replaces gate state.
        return;
      }
      setState(next);
      setAnswered(true);
    };

    const refresh = async () => {
      if (inFlight || stopped) return;
      inFlight = true;
      try {
        const raw: unknown = await ctx.client.rpc(QuotaIndicatorRpc).getIndicator({});
        if (isQuotaIndicatorState(raw)) {
          applyState(raw, true);
          return;
        }
        throw new Error("invalid indicator payload");
      } catch {
        if (!answeredByGate && config.indicatorHostFallback && !stopped) {
          try {
            const out = (await ctx.client.experimental.usage.limits()) as { data?: HostLimitsInfo | null } | null;
            applyState(
              indicatorFromLimits(out?.data ?? undefined, {
                nowMs: Date.now(),
                thresholds: config.fallbackThresholds,
                ttlMs: config.fallbackTtlMs,
                hardStaleMs: config.fallbackHardStaleMs,
              }),
              false,
            );
          } catch {
            // Fallback unavailable: stay pending/hidden (D3).
          }
        }
      } finally {
        inFlight = false;
      }
    };

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = ctx.client.rpc(QuotaIndicatorRpc).events.on("changed", (event) => {
        const next: unknown = event.data;
        if (isQuotaIndicatorState(next)) applyState(next, true);
      });
    } catch {
      // Poll backstop below still refreshes.
    }

    void refresh();
    const pollTimer = setInterval(() => void refresh(), config.indicatorPollSeconds * 1000);
    (pollTimer as { unref?: () => void }).unref?.();
    // Reactive clock: window death (reset/TTL/hard-stale) must be
    // re-rendered even when every poll keeps failing.
    const clockTimer = setInterval(() => setNowTick(Date.now()), 1000);
    (clockTimer as { unref?: () => void }).unref?.();
    onCleanup(() => {
      stopped = true;
      clearInterval(pollTimer);
      clearInterval(clockTimer);
      try {
        unsubscribe?.();
      } catch {
        // Already gone host-side.
      }
    });

    ctx.add(ComposerPill, {
      id: "quota",
      show: () => {
        if (!answered()) return undefined; // D3: no source ever answered -> hidden
        const current = state();
        const now = nowTick();
        const view = indicatorView(current, now);
        const tone: "success" | "warning" | "danger" | undefined =
          view.tone === "block" ? "danger" : view.tone === "warn" ? "warning" : view.tone === "ok" ? "success" : undefined;
        const ageMs = current?.observedAtMs !== undefined ? now - current.observedAtMs : undefined;
        const hardDead = ageMs !== undefined && current !== undefined && ageMs > current.hardStaleMs;
        const rows = (current?.windows ?? []).map((w) => {
          const dead =
            hardDead ||
            (w.resetsAtMs !== undefined && w.resetsAtMs <= now) ||
            (w.state === "fresh_no_reset" && ageMs !== undefined && current !== undefined && ageMs >= current.ttlMs);
          const bound = w.remainingBoundScaled !== undefined && !dead ? BigInt(w.remainingBoundScaled) : undefined;
          const rowTone: "success" | "warning" | "danger" | undefined =
            bound === undefined || current === undefined || current.source === "host-limits"
              ? undefined
              : bound <= percentFloorScaled(current.thresholds.blockRemainingPercent)
                ? current.action === "block"
                  ? "danger"
                  : "warning"
                : bound <= percentFloorScaled(current.thresholds.warnRemainingPercent)
                  ? "warning"
                  : "success";
          return {
            id: w.key,
            label: shortWindowLabel(w.key),
            icon: "clock" as const,
            ...(rowTone !== undefined ? { tone: rowTone } : {}),
            detail:
              bound !== undefined
                ? `≤${formatBoundPercent(bound)}` +
                  (w.resetsAtMs !== undefined ? ` · resets ${new Date(w.resetsAtMs).toISOString().slice(0, 10)}` : "")
                : dead && (w.state === "usable" || w.state === "fresh_no_reset")
                  ? "expired"
                  : w.state,
          };
        });
        // Label shows the headline windows (5h rolling, weekly,
        // monthly) when present; tone still follows the tightest.
        const headline = hardDead
          ? ""
          : (current?.windows ?? [])
          .filter(
            (w) =>
              (w.key === "rolling" || w.key === "weekly" || w.key === "monthly") &&
              w.remainingBoundScaled !== undefined &&
              (w.state === "usable" || w.state === "fresh_no_reset") &&
              (w.resetsAtMs === undefined || w.resetsAtMs > now) &&
              !(w.state === "fresh_no_reset" && ageMs !== undefined && current !== undefined && ageMs >= current.ttlMs),
          )
          .sort((a, b) => {
            const order = (k: string) => (k === "rolling" ? 0 : k === "weekly" ? 1 : k === "monthly" ? 2 : 3);
            return order(a.key) - order(b.key);
          })
          .map((w) => `${shortWindowLabel(w.key)} ≤${formatBoundPercent(BigInt(w.remainingBoundScaled!))}`)
          .join(" · ");
        const suffix =
          (view.kind === "partial" ? " · partial" : view.kind === "stale" ? " · stale" : "") +
          (current?.source === "gate" && current?.action === "observe" ? " · observe" : "");
        const label = headline !== "" ? `${current?.source === "host-limits" ? "host " : ""}${headline}${suffix}` : view.textLabel;
        return {
          label,
          title: view.textLabel,
          // Tone colours the icon; without one it is invisible.
          icon: "clock" as const,
          ...(tone !== undefined ? { tone } : {}),
          ...(rows.length > 0 ? { rows } : {}),
        };
      },
    });
  },
});
