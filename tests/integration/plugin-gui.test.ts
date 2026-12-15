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
  show: (input: unknown) => { label: string; tone?: string; rows?: Array<{ id: string; label: string; detail?: string }> } | undefined;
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
        getIndicator: async () => initial,
        events: {
          on: (_name: string, handler: (e: { data: unknown }) => void) => {
            changedHandler = handler;
            return () => {};
          },
        },
      }),
      experimental: { usage: { limits: async () => null } },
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
    assert.equal(shown.label, "weekly ≤4.0%");
    assert.equal(shown.tone, "danger");
    assert.equal(shown.rows?.length, 2);
    assert.match(shown.rows?.[1]?.detail ?? "", /≤4\.0%/);
    emit(indicatorState("50000000"));
    const updated = pill.show({});
    assert.equal(updated?.label, "weekly ≤50%");
    assert.equal(updated?.tone, "success");
  });

  test("style off and host drift contribute nothing", async () => {
    const off = await loadGuiSetup({ indicatorStyle: "off" });
    assert.equal(off.pills.length, 0);
    const drift = await loadGuiSetup({}, "9.9.9");
    assert.equal(drift.pills.length, 0);
  });
});
