// GUI pill harness for the Psychoscript window half (host 2.6.x):
// executes gui/init.js against a fake host context, the same way the
// old plugin-gui test loaded the CJS bundle, and checks what the pill
// actually shows. No real sidecar, no network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { describe, test } from "node:test";

import { isQuotaIndicatorState } from "../../packages/pill/src/contract.js";

interface PillView {
  readonly label?: string;
  readonly title?: string;
  readonly rows?: Array<{ id: string; label: string; detail?: string; tone?: string }>;
  readonly tone?: string;
}

interface PillSpec {
  readonly id: string;
  show: (props: unknown) => PillView | null | undefined;
  renderMenu?: (view: unknown, props: unknown) => unknown;
}

interface FakeUiNode {
  readonly kind: string;
  readonly props?: Record<string, unknown>;
  readonly content?: unknown;
  readonly children?: unknown;
  readonly name?: unknown;
}

interface HostCall {
  readonly rpcId: string;
  readonly method: string;
  readonly payload: unknown;
}

interface FakeSignal {
  Fire: () => void;
  Version: () => number;
}

function walkUi(node: unknown, out: FakeUiNode[] = []): FakeUiNode[] {
  if (node === null || typeof node !== "object") return out;
  const current = node as FakeUiNode;
  if (typeof current.kind === "string") out.push(current);
  for (const child of (current.children as unknown[] | undefined) ?? []) walkUi(child, out);
  return out;
}

function makeSignal(): FakeSignal {
  let version = 0;
  return { Fire: () => { version++; }, Version: () => version };
}

function loadGui(options: {
  readonly pluginOptions?: Record<string, unknown>;
  readonly rpc?: (rpcId: string, method: string) => Promise<unknown>;
  readonly hostVersion?: string;
  readonly modelPaid?: boolean;
  readonly composerModel?: { providerID: string; modelID: string };
  readonly requestAsync?: boolean;
}): {
  pills: PillSpec[];
  calls: HostCall[];
  requests: Array<{ method: string; path: string; body: unknown }>;
  runDelays: number[];
  dispose: () => void;
} {
  const source = readFileSync(join(process.cwd(), "packages", "pill", "gui", "init.js"), "utf8");
  const pills: PillSpec[] = [];
  const calls: HostCall[] = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const runDelays: number[] = [];
  const disposing: Array<() => void> = [];
  let setup: ((ctx: unknown) => void) | undefined;
  const pluginModule = {
    defineWindow: (fn: (ctx: unknown) => void) => {
      setup = fn;
      return { setup: fn };
    },
  };
  const ctx = {
    options: options.pluginOptions ?? {},
    GetService: (name: string) => {
      if (name === "App") return { Version: options.hostVersion ?? "2.6.4" };
      if (name === "Composer") return { Model: () => options.composerModel ?? null };
      if (name === "Models") {
        return {
          Get: () => (options.modelPaid === undefined ? undefined : { paid: options.modelPaid }),
        };
      }
      return {
        ...(options.requestAsync === true
          ? {
              RequestAsync: async (method: string, path: string, body: unknown) => {
                requests.push({ method, path, body });
                const json = options.rpc !== undefined
                  ? await options.rpc("modeltally-indicator", "getIndicator")
                  : undefined;
                return json === undefined ? { ok: false } : { ok: true, json };
              },
            }
          : {}),
        RpcAsync: async (rpcId: string, method: string, payload: unknown) => {
          calls.push({ rpcId, method, payload });
          const json = options.rpc !== undefined ? await options.rpc(rpcId, method) : undefined;
          return json === undefined ? { ok: false } : { ok: true, json };
        },
      };
    },
    CreateSignal: makeSignal,
    Disposing: { Connect: (cb: () => void) => { disposing.push(cb); } },
    AddComposerPill: (spec: PillSpec) => { pills.push(spec); },
  };
  const moduleRecord = { exports: {} as unknown };
  const container = (kind: string) => (props?: unknown, children?: unknown): FakeUiNode => ({
    kind,
    props: props as Record<string, unknown> | undefined,
    children: Array.isArray(children) ? children : children === undefined ? [] : [children],
  });
  const ui = {
    text: (content: unknown, props?: unknown): FakeUiNode => ({ kind: "text", content, props: props as Record<string, unknown> }),
    icon: (name: unknown, props?: unknown): FakeUiNode => ({ kind: "icon", name, props: props as Record<string, unknown> }),
    spacer: (props?: unknown): FakeUiNode => ({ kind: "spacer", props: props as Record<string, unknown> }),
    row: container("row"),
    col: container("col"),
    divider: (): FakeUiNode => ({ kind: "divider" }),
  };
  const sandbox = {
    require: (id: string) =>
      id === "@opencode/plugin" ? pluginModule : id === "@rune/ui" ? ui : {},
    task: { delay: (seconds: number) => { runDelays.push(seconds); } },
    module: moduleRecord,
    exports: moduleRecord.exports,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: "gui/init.js" });
  assert.ok(setup, "gui/init.js did not export a window half");
  setup(ctx);
  return { pills, calls, requests, runDelays, dispose: () => { for (const cb of disposing) cb(); } };
}

function indicatorState(windows: Array<{ key: string; bound: string }>): Record<string, unknown> {
  return {
    v: 1,
    source: "gate",
    mode: "observe",
    decision: "allow",
    action: "observe",
    reason: "ok",
    partialBlind: false,
    windows: windows.map((w) => ({
      key: w.key,
      state: "usable",
      remainingBoundScaled: w.bound,
      resetsAtMs: Date.now() + 3_600_000,
    })),
    thresholds: { warnRemainingPercent: 20, blockRemainingPercent: 5 },
    observedAtMs: Date.now(),
    ttlMs: 300_000,
    hardStaleMs: 3_600_000,
    publishedAtMs: Date.now(),
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("Psychoscript GUI pill", () => {
  test("visible with explicit unknown before an answer, then shows 5h/w in the capsule and all windows in the menu", async () => {
    const { pills } = loadGui({
      rpc: async () => indicatorState([
        { key: "rolling", bound: "42300000" },
        { key: "weekly", bound: "9990000" },
        { key: "monthly", bound: "4000000" },
      ]),
    });
    const pill = pills[0];
    assert.ok(pill);
    // First synchronous call: the RPC has not answered yet, but the
    // pill is visible with explicit unknown text (never hidden).
    assert.match(String(pill.show({})?.label), /^quota (error|\?|http-\d+|no-rpc)$/);
    await flush();
    const shown = pill.show({});
    assert.ok(shown);
    // Whole percents never show a fake ".0"; tenths only with real precision.
    assert.equal(shown.label, "obs · 5h≤43% · w≤10%");
    const windowRows = (shown.rows ?? []).filter((r) => r.id !== "hint");
    assert.deepEqual(windowRows.map((r) => r.id), ["rolling", "weekly", "monthly"]);
    // Clicking the pill shows each limit's reset date AND time in the
    // wide label column (the detail column truncates it).
    for (const row of windowRows) {
      assert.match(String(row.label), /^(5h|w |m ) · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
      assert.match(String(row.detail), /^≤\d+%$/);
    }
    // Icon colour follows the bound against the thresholds.
    assert.deepEqual(windowRows.map((r) => r.tone), ["success", "warning", "danger"]);
    // Advisory hint: monthly is the tightest window at 4% (<= 5% block).
    const hint = (shown.rows ?? []).find((r) => r.id === "hint");
    // No host model price in this harness: never promise a cheaper switch.
    assert.equal(hint?.label, "Hint · m: wrap up or wait reset");
    // Mode observe never promises an enforcement-level danger.
    assert.equal(hint?.tone, "warning");
  });

  test("severity colour is not weakened by warn mode", async () => {
    const state = indicatorState([{ key: "weekly", bound: "4000000" }]) as {
      action: string; decision: string; mode: string;
    };
    state.action = "warn";
    state.decision = "block";
    state.mode = "warn";
    const gui = loadGui({ rpc: async () => state });
    await flush();
    const view = gui.pills[0]?.show({});
    assert.equal(view?.tone, "warning");
    // 4% is at the block threshold: red is severity, the token is the mode.
    assert.equal(view?.rows?.find((r) => r.id === "weekly")?.tone, "danger");
    // The mode word lives in the accessible title, not as a second
    // coloured glyph next to the icon.
    assert.match(String(view?.title), /^warn · /);
  });

  test("the hint knows a free model has nothing cheaper to switch to", async () => {
    const state = indicatorState([{ key: "weekly", bound: "1000000" }]);
    const hintFor = async (modelPaid?: boolean) => {
      const gui = loadGui({
        rpc: async () => state,
        composerModel: { providerID: "opencode", modelID: "m1" },
        ...(modelPaid !== undefined ? { modelPaid } : {}),
      });
      await flush();
      return gui.pills[0]?.show({})?.rows?.find((r) => r.id === "hint")?.label;
    };
    assert.equal(await hintFor(true), "Hint · w: switch or wrap up");
    assert.equal(await hintFor(false), "Hint · w: free - wrap up or wait");
    assert.equal(await hintFor(undefined), "Hint · w: wrap up or wait reset");
  });

  test("mode off registers no pill at all", async () => {
    const off = loadGui({ pluginOptions: { mode: "off" } });
    await flush();
    assert.equal(off.pills.length, 0);
  });

  test("the window half stays inert on an unsupported host", async () => {
    const old = loadGui({ hostVersion: "2.5.9" });
    await flush();
    assert.equal(old.pills.length, 0);
    assert.equal(old.calls.length, 0);
    const nextMajor = loadGui({ hostVersion: "3.0.0" });
    await flush();
    assert.equal(nextMajor.pills.length, 1);
  });

  test("the 2.6.4 menu keeps text grey and colours only severity icons", async () => {
    const gui = loadGui({
      rpc: async () => indicatorState([
        { key: "rolling", bound: "42300000" },
        { key: "weekly", bound: "9990000" },
        { key: "monthly", bound: "4000000" },
      ]),
    });
    await flush();
    const tree = gui.pills[0]?.renderMenu?.({}, {});
    assert.ok(tree);
    const nodes = walkUi(tree);
    const texts = nodes.filter((n) => n.kind === "text");
    assert.ok(texts.length > 0);
    for (const text of texts) {
      assert.ok(
        ["text-base", "text-weak"].includes(String(text.props?.["color"])),
        JSON.stringify(text.props),
      );
    }
    const icons = nodes.filter((n) => n.kind === "icon");
    assert.ok(icons.some((i) => i.props?.["color"] === "status-danger"));
  });

  test("the advisory hint follows the scarce window, the reset and data quality", async () => {
    const healthy = loadGui({ rpc: async () => indicatorState([{ key: "weekly", bound: "80000000" }]) });
    await flush();
    assert.equal(healthy.pills[0]?.show({})?.rows?.some((r) => r.id === "hint"), false);

    const soon = indicatorState([{ key: "weekly", bound: "1000000" }]) as {
      windows: Array<{ resetsAtMs?: number }>;
    };
    soon.windows[0]!.resetsAtMs = Date.now() + 5 * 60_000;
    const waiting = loadGui({ rpc: async () => soon });
    await flush();
    assert.equal(waiting.pills[0]?.show({})?.rows?.find((r) => r.id === "hint")?.label,
      "Hint · w: resets soon, wait");

    const partial = indicatorState([{ key: "weekly", bound: "40000000" }]) as {
      partialBlind: boolean;
    };
    partial.partialBlind = true;
    const labelled = loadGui({ rpc: async () => partial });
    await flush();
    assert.equal(labelled.pills[0]?.show({})?.rows?.find((r) => r.id === "hint")?.label,
      "Hint · Some quota windows missing");
  });

  test("a failed RPC shows explicit unknown with a status row, never a wrong value", async () => {
    const { pills } = loadGui({ rpc: async () => { throw new Error("down"); } });
    await flush();
    const view = pills[0]?.show({});
    assert.equal(view?.label, "quota error");
    // Clicking must never open an empty menu.
    assert.equal(view?.rows?.[0]?.id, "status");
    assert.equal(view?.rows?.[0]?.detail, "error");
  });

  test("observer RPC only runs when observationEnabled is true", async () => {
    const off = loadGui({ rpc: async () => indicatorState([{ key: "rolling", bound: "50000000" }]) });
    await flush();
    assert.equal(off.calls.some((c) => c.rpcId === "modeltally-observer"), false);
    const on = loadGui({
      pluginOptions: { observationEnabled: true },
      rpc: async (rpcId) => (rpcId === "modeltally-observer" ? { ok: true } : indicatorState([])),
    });
    await flush();
    const launches = on.calls.filter((c) => c.rpcId === "modeltally-observer" && c.method === "launch");
    assert.equal(launches.length, 1);
  });

  test("menu marks expired and hard-stale windows instead of showing stale values", async () => {
    const expiredState = indicatorState([{ key: "rolling", bound: "50000000" }]) as {
      windows: Array<{ resetsAtMs?: number }>;
    };
    expiredState.windows[0]!.resetsAtMs = Date.now() - 1000;
    const expired = loadGui({ rpc: async () => expiredState });
    await flush();
    const expiredRow = expired.pills[0]?.show({})?.rows?.find((r) => r.id === "rolling");
    assert.match(String(expiredRow?.label), /^5h · /);
    assert.equal(expiredRow?.detail, "expired");
    assert.equal(expiredRow?.tone, "warning");

    const staleState = indicatorState([{ key: "rolling", bound: "50000000" }]) as {
      observedAtMs: number;
      hardStaleMs: number;
    };
    // Past hardStaleMs but with the real ttl/hard ordering.
    staleState.observedAtMs = Date.now() - 4_000_000;
    const stale = loadGui({ rpc: async () => staleState });
    await flush();
    const staleView = stale.pills[0]?.show({});
    assert.equal(staleView?.rows?.find((r) => r.id === "hint")?.label, "Hint · Quota data is stale");
    // Staleness is a data notice, not a repaint of every window.
    assert.equal(staleView?.rows?.find((r) => r.id === "rolling")?.tone, "success");

    // A usable window older than the TTL is stale too, not only at hard-stale.
    const agedState = indicatorState([{ key: "rolling", bound: "50000000" }]) as {
      observedAtMs: number;
      ttlMs: number;
      hardStaleMs: number;
    };
    agedState.observedAtMs = Date.now() - 400_000;
    agedState.ttlMs = 300_000;
    agedState.hardStaleMs = 3_600_000;
    const aged = loadGui({ rpc: async () => agedState });
    await flush();
    assert.equal(aged.pills[0]?.show({})?.rows?.find((r) => r.id === "hint")?.label,
      "Hint · Quota data may be stale");
  });

  test("a rejected close never surfaces as an unhandled rejection", async () => {
    const gui = loadGui({
      pluginOptions: { observationEnabled: true },
      rpc: async () => { throw new Error("down"); },
    });
    await flush();
    gui.dispose();
    await flush();
  });

  test("the GUI accepts exactly the contract-valid answers", async () => {
    const good = indicatorState([{ key: "rolling", bound: "50000000" }]);
    const window = (good.windows as Array<Record<string, unknown>>)[0]!;
    const variants: Array<[string, unknown]> = [
      ["valid", good],
      ["extra key", { ...good, extra: 1 }],
      ["bad threshold", { ...good, thresholds: { warnRemainingPercent: 5, blockRemainingPercent: 20 } }],
      ["huge bound", { ...good, windows: [{ ...window, remainingBoundScaled: "999999999" }] }],
      ["huge time", { ...good, publishedAtMs: Number.MAX_SAFE_INTEGER }],
      ["duplicate window", { ...good, windows: [window, window] }],
      ["unknown window key", { ...good, windows: [{ ...window, extra: 1 }] }],
    ];
    for (const [name, payload] of variants) {
      const contractOk = isQuotaIndicatorState(payload);
      const gui = loadGui({ rpc: async () => payload });
      await flush();
      const guiOk = (gui.pills[0]?.show({})?.rows ?? []).some((r) => r.id === "rolling");
      assert.equal(guiOk, contractOk, name);
    }
  });

  test("a malformed indicator answer never throws or replaces the unknown view", async () => {
    const gui = loadGui({
      rpc: async () => ({ v: 1, windows: [{ resetsAtMs: Date.now() }] }),
    });
    await flush();
    assert.match(String(gui.pills[0]?.show({})?.label), /^quota /);
    assert.doesNotThrow(() => gui.pills[0]?.renderMenu?.({}, {}));
  });

  test("a server off answer hides the pill", async () => {
    const off = indicatorState([]) as { mode: string };
    off.mode = "off";
    const gui = loadGui({ rpc: async () => off });
    await flush();
    assert.equal(gui.pills[0]?.show({}), undefined);
  });

  test("the documented RequestAsync path posts the input wrapper", async () => {
    const gui = loadGui({
      requestAsync: true,
      rpc: async () => indicatorState([{ key: "rolling", bound: "50000000" }]),
    });
    await flush();
    assert.ok(gui.requests.length >= 1);
    // The body object comes from the vm realm, so compare it structurally.
    assert.equal(gui.requests[0]?.method, "POST");
    assert.equal(gui.requests[0]?.path, "/api/rpc/modeltally-indicator/getIndicator");
    assert.deepEqual(JSON.parse(JSON.stringify(gui.requests[0]?.body)), { input: {} });
    assert.equal(gui.calls.some((c) => c.rpcId === "modeltally-indicator"), false);
  });

  test("close is sent after an in-flight launch commits on dispose", async () => {
    let releaseLaunch!: (value: unknown) => void;
    const launchPending = new Promise((resolve) => { releaseLaunch = resolve; });
    const gui = loadGui({
      pluginOptions: { observationEnabled: true },
      rpc: async (rpcId, method) => {
        if (rpcId === "modeltally-observer" && method === "launch") return launchPending;
        return { ok: true };
      },
    });
    await flush();
    gui.dispose();
    const early = gui.calls.filter((c) => c.method === "close").length;
    // The early close may be rejected as uncovered; the one after the
    // committed launch must still be sent.
    releaseLaunch({ ok: true });
    await flush();
    assert.ok(gui.calls.filter((c) => c.method === "close").length > early);
  });

  test("observer close is sent directly on dispose, not queued", async () => {
    const gui = loadGui({
      pluginOptions: { observationEnabled: true },
      rpc: async (rpcId) => (rpcId === "modeltally-observer" ? { ok: true } : indicatorState([])),
    });
    await flush();
    assert.equal(gui.calls.filter((c) => c.method === "launch").length, 1);
    gui.dispose();
    // The close call exists synchronously: it does not wait for the
    // heartbeat queue to drain before the window disappears.
    const closes = gui.calls.filter((c) => c.rpcId === "modeltally-observer" && c.method === "close");
    assert.equal(closes.length, 1);
    const payload = closes[0]?.payload as { input?: { launchId?: unknown; atMs?: unknown } };
    assert.equal(typeof payload.input?.launchId, "string");
    assert.equal(typeof payload.input?.atMs, "number");
  });
});
