import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import type { QuotaIndicatorState } from "../../src/core/quota-indicator.js";

// The committed GUI bundle is loaded the way the desktop host
// loads it: as a CommonJS module whose default export is the
// GUI Plugin.define. Its "@opencode/plugin/gui" import resolves
// to the installed SDK in Node (the app provides its own
// instance at runtime).

interface FakePill {
  readonly id: string;
  show: (
    input: unknown,
  ) =>
    | {
        label: string;
        icon?: string;
        tone?: string;
        rows?: Array<{ id: string; label: string; icon?: string; tone?: string; detail?: string }>;
      }
    | undefined;
}

function indicatorState(weeklyBoundScaled: string): QuotaIndicatorState {
  return {
    v: 1,
    source: "gate",
    mode: "observe",
    decision: "block",
    action: "observe",
    reason: "block_threshold",
    partialBlind: false,
    windows: [
      { key: "rolling", state: "usable", remainingBoundScaled: "90000000", resetsAtMs: Date.now() + 60_000 },
      { key: "weekly", state: "usable", remainingBoundScaled: weeklyBoundScaled, resetsAtMs: Date.now() + 3_600_000 },
    ],
    tightestWindow: "weekly",
    thresholds: { warnRemainingPercent: 20, blockRemainingPercent: 5 },
    observedAtMs: Date.now(),
    ttlMs: 300_000,
    hardStaleMs: 3_600_000,
    publishedAtMs: Date.now(),
  };
}

async function loadGuiSetup(
  options: Record<string, unknown>,
  appVersion = "2.5.1",
  initial: QuotaIndicatorState = indicatorState("4000000"),
  behavior: {
    readonly getIndicator?: () => Promise<unknown>;
    readonly limits?: () => Promise<unknown>;
  } = {},
) {
  const bundlePath = fileURLToPath(new URL("../../../packages/opencode-plugin/dist/gui-experimental.cjs", import.meta.url));
  // The bundle requires "@opencode/plugin/gui" the way the desktop
  // host provides it; Node resolution has no CJS condition for
  // that subpath, so route it to the ESM SDK instance directly.
  const provided = new Map<string, unknown>([
    ["@opencode/plugin/gui", await import("@opencode/plugin/gui")],
    ["@opencode/plugin/rpc", await import("@opencode/plugin/rpc")],
  ]);
  const moduleRecord = Module as unknown as { _load: (...args: never[]) => unknown };
  const originalLoad = moduleRecord._load;
  let mod: { default: { setup: (ctx: unknown) => void } };
  try {
    const patched = function (this: unknown, ...args: unknown[]) {
      const request = args[0];
      if (typeof request === "string" && provided.has(request)) return provided.get(request);
      return (originalLoad as (...a: unknown[]) => unknown).apply(this, args);
    };
    moduleRecord._load = patched as typeof originalLoad;
    mod = createRequire(import.meta.url)(bundlePath) as { default: { setup: (ctx: unknown) => void } };
  } finally {
    moduleRecord._load = originalLoad;
  }
  const pills: FakePill[] = [];
  let changedHandler: ((event: { data: unknown }) => void) | undefined;
  const ctx = {
    app: { version: appVersion, name: "opencode" },
    id: "modeltally",
    options,
    signal: new AbortController().signal,
    add: (_registry: unknown, item: unknown) => {
      if (typeof item === "object" && item !== null && "show" in item) pills.push(item as FakePill);
      return () => {};
    },
    client: {
      rpc: () => ({
        getIndicator: behavior.getIndicator ?? (async () => initial),
        events: {
          on: (_name: string, handler: (e: { data: unknown }) => void) => {
            changedHandler = handler;
            return () => {};
          },
        },
      }),
      experimental: { usage: { limits: behavior.limits ?? (async () => ({ data: null })) } },
    },
  };
  mod.default.setup(ctx);
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  return {
    pills,
    emit: (s: QuotaIndicatorState) => changedHandler?.({ data: s }),
  };
}

describe("GUI pill adapter (committed bundle, fake ctx)", () => {
  test("hidden before first answer, then digits label with tone and rows; events update it", async () => {
    const { pills, emit } = await loadGuiSetup({ indicatorPollSeconds: 10 });
    assert.equal(pills.length, 1);
    const pill = pills[0]!;
    const shown = pill.show({});
    assert.ok(shown);
    assert.equal(shown.label, "5h ≤90% · weekly ≤4.0% · observe");
    assert.equal(shown.tone, "warning"); // hypothetical block in observe never renders as applied danger
    assert.equal(shown.icon, "clock"); // tone colours the icon
    assert.equal(shown.rows?.length, 2);
    assert.equal(shown.rows?.[0]?.icon, "clock");
    assert.equal(shown.rows?.[0]?.tone, "success");
    assert.equal(shown.rows?.[1]?.tone, "warning"); // weekly beyond block threshold, capped in observe
    assert.match(shown.rows?.[1]?.detail ?? "", /≤4\.0%/);
    emit(indicatorState("50000000"));
    const updated = pill.show({});
    assert.equal(updated?.label, "5h ≤90% · weekly ≤50% · observe");
    assert.equal(updated?.tone, "warning");
  });

  test("warn mode detail rows stay warning at the hypothetical block threshold", async () => {
    const warnState: QuotaIndicatorState = {
      ...indicatorState("4000000"),
      mode: "warn",
      action: "warn",
      decision: "block",
    };
    const { pills } = await loadGuiSetup({ indicatorPollSeconds: 10 }, "2.5.1", warnState);
    const shown = pills[0]!.show({});
    assert.ok(shown);
    assert.equal(shown.tone, "warning"); // action warn, never applied block danger
    assert.equal(shown.rows?.[1]?.tone, "warning"); // weekly beyond block threshold, still warn
    assert.match(shown.rows?.[1]?.detail ?? "", /≤4\.0%/);
  });

  test("host-limits fallback unwraps the {data} envelope and labels itself", async () => {
    const { pills } = await loadGuiSetup(
      { indicatorPollSeconds: 10, indicatorHostFallback: true },
      "2.5.1",
      indicatorState("4000000"),
      {
        getIndicator: async () => {
          throw new Error("rpc unavailable");
        },
        limits: async () => ({
          location: {},
          data: { go: { weekly: { percent: 96, limited: false, resetsAt: Date.now() + 3_600_000 } } },
        }),
      },
    );
    assert.equal(pills.length, 1);
    assert.equal(pills[0]?.show({})?.label, "host weekly ≤4.0%");
  });

  test("a late host-limits answer never overwrites a gate event", async () => {
    let resolveLimits!: (v: unknown) => void;
    const limitsPromise = new Promise<unknown>((resolve) => {
      resolveLimits = resolve;
    });
    const { pills, emit } = await loadGuiSetup(
      { indicatorPollSeconds: 10, indicatorHostFallback: true },
      "2.5.1",
      indicatorState("4000000"),
      {
        getIndicator: async () => {
          throw new Error("rpc unavailable");
        },
        limits: () => limitsPromise,
      },
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    emit(indicatorState("4000000"));
    assert.equal(pills[0]?.show({})?.label, "5h ≤90% · weekly ≤4.0% · observe");
    resolveLimits({ data: { go: { weekly: { percent: 10, limited: false, resetsAt: Date.now() + 3_600_000 } } } });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(pills[0]?.show({})?.label, "5h ≤90% · weekly ≤4.0% · observe");
  });

  test("window death re-renders on the reactive clock tick without a successful poll", async (t) => {
    const intervals: Array<{ cb: () => void; ms: number }> = [];
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((cb: () => void, ms: number) => {
      intervals.push({ cb, ms });
      return realSetInterval(cb, ms);
    }) as typeof setInterval;
    try {
      const now = Date.now();
      const dying: QuotaIndicatorState = {
        ...indicatorState("4000000"),
        windows: [
          { key: "rolling", state: "usable", remainingBoundScaled: "4000000", resetsAtMs: now + 1_500 },
          { key: "weekly", state: "usable", remainingBoundScaled: "50000000", resetsAtMs: now + 3_600_000 },
        ],
        tightestWindow: "rolling",
      };
      const { pills } = await loadGuiSetup({ indicatorPollSeconds: 10 }, "2.5.1", dying, {
        getIndicator: async () => dying,
      });
      assert.equal(pills[0]?.show({})?.label, "5h ≤4.0% · weekly ≤50% · observe");
      t.mock.method(Date, "now", () => now + 2_000);
      for (const entry of intervals) if (entry.ms === 1000) entry.cb();
      assert.equal(pills[0]?.show({})?.label, "weekly ≤50% · partial · observe");
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });

  test("invalid gate option does not hide the pill: server inert payload renders", async () => {
    const inertState: QuotaIndicatorState = {
      ...indicatorState("4000000"),
      decision: "allow",
      action: "allow",
      reason: "invalid_options",
      inert: "invalid_options",
      windows: [],
    };
    const { pills } = await loadGuiSetup(
      { warnRemainingPercent: 101, indicatorPollSeconds: 10 },
      "2.5.1",
      inertState,
    );
    assert.equal(pills.length, 1);
    assert.equal(pills[0]?.show({})?.label, "quota inert");
  });

  test("hard-stale state renders quota ? headline and expired rows, no numeric headline", async () => {
    const stale: QuotaIndicatorState = {
      ...indicatorState("4000000"),
      observedAtMs: Date.now() - 7_200_000,
      publishedAtMs: Date.now() - 7_200_000,
      windows: [
        ...indicatorState("4000000").windows,
        { key: "monthly", state: "blind" },
      ],
    };
    const { pills } = await loadGuiSetup({ indicatorPollSeconds: 10 }, "2.5.1", stale);
    const shown = pills[0]?.show({});
    assert.equal(shown?.label, "quota ?");
    assert.equal(shown?.tone, undefined);
    // Usable windows that died render expired; a window that was
    // never usable keeps its blind state (nothing to expire).
    assert.deepEqual(
      (shown?.rows ?? []).map((r) => [r.id, r.detail, r.tone]),
      [
        ["rolling", "expired", undefined],
        ["weekly", "expired", undefined],
        ["monthly", "blind", undefined],
      ],
    );
  });

  test("fallback with extreme TTL still yields a consistent host-limits payload", async () => {
    const { pills } = await loadGuiSetup(
      { indicatorPollSeconds: 10, indicatorHostFallback: true, usageTtlSeconds: 86400, usageHardStaleSeconds: 20 },
      "2.5.1",
      indicatorState("4000000"),
      {
        getIndicator: async () => {
          throw new Error("rpc unavailable");
        },
        limits: async () => ({
          data: { go: { weekly: { percent: 96, limited: false, resetsAt: Date.now() + 3_600_000 } } },
        }),
      },
    );
    assert.equal(pills[0]?.show({})?.label, "host weekly ≤4.0%");
  });

  test("style off and host drift contribute nothing", async () => {
    const off = await loadGuiSetup({ indicatorStyle: "off" });
    assert.equal(off.pills.length, 0);
    const drift = await loadGuiSetup({}, "9.9.9");
    assert.equal(drift.pills.length, 0);
  });
});
