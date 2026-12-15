// GUI part (tui-quota-indicator §5c): a ComposerPill above the
// session composer showing the gate's remaining quota bound as
// digits (decision D4). Data comes only from the server part's
// indicator RPC (cache-only there) — this part never fetches
// /usage, never reads keys or files. Host limits are an opt-in
// labelled fallback (`indicatorHostFallback`, default off).

import { Plugin, ComposerPill } from "@opencode/plugin/gui";
import { createSignal, onCleanup } from "solid-js";
import {
  formatBoundPercent,
  indicatorFromLimits,
  indicatorView,
  isQuotaIndicatorState,
  type HostLimitsInfo,
  type QuotaIndicatorState,
} from "../../../src/core/quota-indicator.js";
import { validateOptions } from "./options.js";
import { QuotaIndicatorRpc } from "./rpc-contract.js";

// Mirrors SUPPORTED_HOST_VERSION in the server entry (kept local
// so the bundle never imports the server entry).
const SUPPORTED_HOST_VERSION = "2.5.1";

export default Plugin.define({
  setup(ctx) {
    if (ctx.app.version !== SUPPORTED_HOST_VERSION) return;
    const validated = validateOptions(ctx.options);
    if ("error" in validated || validated.indicatorStyle === "off") return;
    const config = validated;

    const [state, setState] = createSignal<QuotaIndicatorState | undefined>(undefined);
    const [answered, setAnswered] = createSignal(false);
    let answeredByGate = false;
    let inFlight = false;
    let stopped = false;

    const applyState = (next: QuotaIndicatorState, byGate: boolean) => {
      if (stopped) return;
      if (byGate) answeredByGate = true;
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
            const limits = (await ctx.client.experimental.usage.limits()) as HostLimitsInfo | null;
            applyState(
              indicatorFromLimits(limits ?? undefined, {
                nowMs: Date.now(),
                thresholds: {
                  warnRemainingPercent: config.warnRemainingPercent,
                  blockRemainingPercent: config.blockRemainingPercent,
                },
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
    const timer = setInterval(() => void refresh(), config.indicatorPollSeconds * 1000);
    (timer as { unref?: () => void }).unref?.();
    onCleanup(() => {
      stopped = true;
      clearInterval(timer);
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
        const view = indicatorView(current, Date.now());
        const tone =
          view.tone === "block" ? "danger" : view.tone === "warn" ? "warning" : view.tone === "ok" ? "success" : undefined;
        const rows = (current?.windows ?? []).map((w) => ({
          id: w.key,
          label: w.key,
          detail:
            w.remainingBoundScaled !== undefined
              ? `≤${formatBoundPercent(BigInt(w.remainingBoundScaled))}` +
                (w.resetsAtMs !== undefined ? ` · resets ${new Date(w.resetsAtMs).toISOString().slice(0, 10)}` : "")
              : w.state,
        }));
        return {
          label: view.textLabel,
          title: view.textLabel,
          ...(tone !== undefined ? { tone } : {}),
          ...(rows.length > 0 ? { rows } : {}),
        };
      },
    });
  },
});
