import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import threads from "node:worker_threads";
import { createSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { createUlid } from "../../src/domain/identity.js";

interface FakeToolDef {
  readonly name: string;
  readonly execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
}

interface CapturedHook {
  readonly name: string;
  readonly cb: (event: Record<string, unknown>) => Promise<void>;
  readonly opts?: Record<string, unknown>;
}

interface FakePluginDef {
  readonly id: string;
  setup(ctx: unknown): Promise<(() => void) | undefined>;
}

async function loadPlugin(): Promise<FakePluginDef> {
  const mod = (await import("../../packages/opencode-plugin/src/index.js")) as {
    default: unknown;
  };
  return mod.default as FakePluginDef;
}

function usagePayload(weeklyPercent: number): string {
  const resets = new Date(Date.now() + 3_600_000).toISOString();
  return JSON.stringify({
    usage: {
      rolling: { percent: 10, status: "ok", resetsAt: resets },
      weekly: { percent: weeklyPercent, status: "ok", resetsAt: resets },
      monthly: { percent: 20, status: "ok", resetsAt: resets },
    },
  });
}

interface FixtureState {
  readonly dir: string;
  readonly stateDir: string;
  readonly hooks: CapturedHook[];
  readonly entries: Map<string, string>;
  entryPuts: number;
  failEntryPut?: boolean;
  readonly removed: string[];
  readonly synthetics: Array<{ sessionID: string; text: string; description?: string; delivery?: string; resume?: boolean }>;
  readonly tools: Map<string, FakeToolDef>;
  percent: number;
  failStatus?: number;
  hangEntry?: boolean;
  hangSynthetic?: boolean;
  failSynthetic?: boolean;
  syntheticAttempts: number;
  rpcDef?: { id: string };
  rpcHandlers?: Record<string, (input: unknown) => Promise<unknown>>;
  readonly rpcEmitted: Array<{ name: string; data: unknown }>;
  fetchDelay?: Promise<void>;
  putDelay?: Promise<void>;
  removeDelay?: Promise<void>;
  fetchCalls: number;
  pluginCleanup?: () => void | Promise<void>;
  cleanup: () => void;
  restoreEnv: () => void;
}

async function setupFixture(
  options: unknown,
  appVersion = "2.6.1",
  preset?: { readonly dbPath?: string; readonly stateDir?: string; readonly failHook?: "context" | "cleanup"; readonly storeKey?: boolean; readonly failRpc?: boolean; readonly noRpc?: boolean; readonly rpcUnresolved?: boolean; readonly rpcNull?: boolean; readonly hostModels?: readonly { readonly providerId: string; readonly modelId: string }[] },
): Promise<FixtureState> {
  // Enforcement tests exercise the experimental semantics, which the
  // product validator only enables with this flag.
  if (options !== null && typeof options === "object" && !Array.isArray(options)) {
    const rec = options as Record<string, unknown>;
    if (rec["mode"] === "warn" || rec["mode"] === "block") {
      options = { ...rec, experimentalEnforcement: true };
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "modeltally-plugin-"));
  const stateDir = preset?.stateDir ?? join(dir, "state");
  const hooks: CapturedHook[] = [];
  const entries = new Map<string, string>();
  const removed: string[] = [];
  const synthetics: FixtureState["synthetics"] = [];
  const rpcEmitted: FixtureState["rpcEmitted"] = [];
  const tools = new Map<string, FakeToolDef>();
  const state: FixtureState = {
    dir,
    stateDir,
    hooks,
    entries,
    entryPuts: 0,
    removed,
    synthetics,
    rpcEmitted,
    tools,
    percent: 10,
    syntheticAttempts: 0,
    fetchCalls: 0,
    cleanup: () => {},
    restoreEnv: () => {},
  };
  const prevEnv = process.env["MODELTALLY_GO_API_KEY"];
  const prevDb = process.env["MODELTALLY_DB"];
  const prevState = process.env["MODELTALLY_STATE_DIR"];
  process.env["MODELTALLY_STATE_DIR"] = stateDir;
  if (preset?.storeKey === true) delete process.env["MODELTALLY_GO_API_KEY"];
  else process.env["MODELTALLY_GO_API_KEY"] = "fixture-token";
  // Default: point the plugin at a nonexistent temp sidecar so
  // status-tool tests never open the live sidecar.
  process.env["MODELTALLY_DB"] = preset?.dbPath ?? join(dir, "absent-sidecar.db");
  state.restoreEnv = () => {
    if (prevEnv === undefined) delete process.env["MODELTALLY_GO_API_KEY"];
    else process.env["MODELTALLY_GO_API_KEY"] = prevEnv;
    if (prevDb === undefined) delete process.env["MODELTALLY_DB"];
    else process.env["MODELTALLY_DB"] = prevDb;
    if (prevState === undefined) delete process.env["MODELTALLY_STATE_DIR"];
    else process.env["MODELTALLY_STATE_DIR"] = prevState;
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    state.fetchCalls += 1;
    await state.fetchDelay;
    if (state.failStatus !== undefined) {
      return { ok: false, status: state.failStatus, text: async () => "" } as Response;
    }
    return { ok: true, status: 200, text: async () => usagePayload(state.percent) } as Response;
  }) as typeof fetch;
  const restoreFetch = () => {
    globalThis.fetch = originalFetch;
  };
  const ctx = {
    app: { version: appVersion },
    location: { directory: dir },
    options,
    rpc: {
      register: async (def: { id: string }, handlers: Record<string, (input: unknown) => Promise<unknown>>) => {
        if (preset?.failRpc === true) throw new TypeError("rpc unavailable in fixture");
        if (preset?.rpcUnresolved === true) return undefined as never;
        if (preset?.rpcNull === true) return null as never;
        state.rpcDef = def;
        state.rpcHandlers = handlers;
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              rpcEmitted.push({ name, data });
            },
          },
          dispose: async () => {},
        };
      },
    },
    session: {
      hook: async (name: string, cb: CapturedHook["cb"], opts?: Record<string, unknown>) => {
        if (preset?.failHook === (opts === undefined ? "cleanup" : "context")) {
          throw new TypeError("private host error details");
        }
        hooks.push({ name, cb, ...(opts !== undefined ? { opts } : {}) });
        return { dispose: async () => {} };
      },
      synthetic: async (input: { sessionID: string; text: string; description?: string; delivery?: string; resume?: boolean }) => {
        state.syntheticAttempts += 1;
        if (state.failSynthetic === true) throw new Error("synthetic admission refused");
        if (state.hangSynthetic === true) {
          await new Promise<never>(() => {});
        }
        synthetics.push(input);
        return {};
      },
      instructions: {
        entry: {
          put: async ({ sessionID, value }: { sessionID: string; key: string; value: string }) => {
            state.entryPuts += 1;
            if (state.failEntryPut === true) throw new Error("entry down");
            await state.putDelay;
            if (state.hangEntry === true) {
              await new Promise<never>(() => {});
            }
            entries.set(sessionID, value);
          },
          remove: async ({ sessionID }: { sessionID: string; key: string }) => {
            await state.removeDelay;
            entries.delete(sessionID);
            removed.push(sessionID);
          },
          list: async () => [],
        },
      },
    },
    ...(preset?.hostModels !== undefined
      ? {
          model: {
            list: async () => ({
              location: { directory: dir },
              data: preset.hostModels!.map((m) => ({
                providerID: m.providerId,
                modelID: m.modelId,
                enabled: true,
              })),
            }),
          },
        }
      : {}),
    tool: {
      transform: async (cb: (editor: { add: (def: FakeToolDef) => void }) => void) => {
        cb({
          add: (def) => {
            tools.set(def.name, def);
          },
        });
        return { dispose: async () => {} };
      },
    },
  };
  if (preset?.noRpc === true) (ctx as { rpc?: unknown }).rpc = undefined;
  const plugin = await loadPlugin();
  const pluginCleanup = await plugin.setup(ctx);
  state.pluginCleanup = pluginCleanup;
  state.cleanup = () => {
    restoreFetch();
    state.restoreEnv();
    try {
      pluginCleanup?.();
    } catch {
      // best-effort cleanup
    }
    // A best-effort journal write can still be releasing its Windows lock.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  };
  return state;
}

function fakeEvent(sessionID = "ses_fixture", providerID = "opencode-go", modelId = "muse-ember-1.1-free") {
  return {
    sessionID,
    model: { providerID, id: modelId },
    system: [] as Array<{ type: string; text: string }>,
    messages: [],
    tools: {},
    options: {},
  };
}

function deferred() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { pending, release };
}

function seedUsageCache(stateDir: string, opts: { weeklyPercent: number; resetsAtMs: number; ageMs: number }): void {
  mkdirSync(stateDir, { recursive: true });
  const fetchedAtMs = Date.now() - opts.ageMs;
  const entry = {
    identity: {
      endpointUrl: "https://opencode.ai/inference/go/v1/usage",
      // sha256(default URL).slice(0, 16)
      endpointFingerprint: "879160450bc0ee51",
      keySource: "env:MODELTALLY_GO_API_KEY",
    },
    snapshot: {
      capturedAtMs: fetchedAtMs,
      windows: [
        { key: "rolling", status: "ok", percent: 10, resetsAtMs: Date.now() + 3_600_000 },
        { key: "weekly", status: "ok", percent: opts.weeklyPercent, resetsAtMs: opts.resetsAtMs },
      ],
    },
    fetchedAtMs,
    expiresAtMs: fetchedAtMs + 10_000,
  };
  writeFileSync(join(stateDir, "usage-cache.json"), JSON.stringify(entry), "utf8");
}

function journalRecords(stateDir: string): Array<Record<string, unknown>> {
  const path = join(stateDir, "gate-evaluations.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function waitForJournal(stateDir: string): Promise<Array<Record<string, unknown>>> {
  for (let i = 0; i < 50; i++) {
    const records = journalRecords(stateDir);
    if (records.length > 0) return records;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("the handed-off journal write did not finish");
}

async function status(fx: FixtureState) {
  const tool = fx.tools.get("modeltally_status");
  assert.ok(tool);
  return JSON.parse((await tool.execute({}, {})).content) as {
    armed: boolean;
    mode: string;
    inertReason?: string;
    registrationError?: string;
    quota: Record<string, unknown>;
    journalSummary: Record<string, unknown>;
    recommend: Record<string, unknown>;
  };
}

describe("plugin gate wiring (fake ctx)", () => {
  test("warn status separates block-threshold evidence from its warn action", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      seedUsageCache(fx.stateDir, { weeklyPercent: 97, resetsAtMs: Date.now() + 60_000, ageMs: 1000 });
      const { quota } = await status(fx);
      assert.equal(quota["wouldDecision"], "block");
      assert.equal(quota["decision"], "warn");
      assert.equal(quota["action"], "warn");
      assert.equal(quota["staleAgeMs"], 0);
      assert.equal(fx.fetchCalls, 0);
    } finally {
      fx.cleanup();
    }
  });

  test("negative-only HTTP 401 is visible in cache-only status", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.failStatus = 401;
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      const { quota } = await status(fx);
      assert.equal(quota["reason"], "quota_unknown");
      assert.equal(quota["errorKind"], "unauthorized");
      assert.equal(quota["misconfiguration"], true);
      assert.equal(fx.fetchCalls, 1);
    } finally {
      fx.cleanup();
    }
  });

  test("observe with no cache or journal reports unknown without creating files", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      const parsed = await status(fx);
      assert.equal(parsed.quota["reason"], "quota_unknown");
      assert.equal(parsed.quota["wouldDecision"], "allow");
      assert.equal(parsed.quota["lastHypotheticalDecision"], null);
      assert.equal(parsed.recommend["sidecarUnavailable"], true);
      assert.equal(existsSync(fx.stateDir), false);
      assert.equal(existsSync(join(fx.dir, "absent-sidecar.db")), false);
      seedUsageCache(fx.stateDir, { weeklyPercent: 97, resetsAtMs: Date.now() + 60_000, ageMs: 1000 });
      const cached = await status(fx);
      assert.equal(cached.quota["wouldDecision"], "block");
      assert.equal(cached.quota["lastHypotheticalDecision"], null);
      assert.equal(fx.fetchCalls, 0);
    } finally {
      fx.cleanup();
    }
  });

  test("malformed cached windows refetch, repair the file, and journal the result", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      seedUsageCache(fx.stateDir, { weeklyPercent: 97, resetsAtMs: Date.now() + 60_000, ageMs: 1000 });
      const path = join(fx.stateDir, "usage-cache.json");
      const broken = JSON.parse(readFileSync(path, "utf8"));
      broken.snapshot.windows = [null];
      writeFileSync(path, JSON.stringify(broken));
      assert.equal((await status(fx)).quota["reason"], "quota_unknown");
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.equal(fx.fetchCalls, 1);
      assert.equal(journalRecords(fx.stateDir)[0]?.["reason"], "within_thresholds");
      assert.equal(JSON.parse(readFileSync(path, "utf8")).snapshot.windows[0].key, "rolling");
    } finally {
      fx.cleanup();
    }
  });

  test("registers scoped gate hook, cleanup hook and status tool", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      const contextHooks = fx.hooks.filter((h) => h.name === "context");
      assert.equal(contextHooks.length, 2);
      const scoped = contextHooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      assert.ok(fx.tools.has("modeltally_status"));
    } finally {
      fx.cleanup();
    }
  });

  test("mode off registers no gate hooks but keeps the status tool", async () => {
    const fx = await setupFixture({ mode: "off" });
    try {
      assert.equal(fx.hooks.length, 0);
      assert.ok(fx.tools.has("modeltally_status"));
      const tool = fx.tools.get("modeltally_status");
      const out = await tool?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as Record<string, unknown>;
      assert.equal(parsed["mode"], "off");
    } finally {
      fx.cleanup();
    }
  });

  test("invalid options and host drift load inert (tool reports why)", async () => {
    const bad = await setupFixture({ mode: "bogus" });
    try {
      assert.equal(bad.hooks.length, 0);
      const out = await bad.tools.get("modeltally_status")?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as Record<string, unknown>;
      assert.match(String(parsed["inertReason"]), /invalid options/);
    } finally {
      bad.cleanup();
    }
    const drift = await setupFixture({ mode: "warn" }, "2.5.9");
    try {
      assert.equal(drift.hooks.length, 0);
      const out = await drift.tools.get("modeltally_status")?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as Record<string, unknown>;
      assert.match(String(parsed["inertReason"]), /unsupported host version/);
    } finally {
      drift.cleanup();
    }
  });

  test("a patch release on the tested minor line stays supported", async () => {
    const sameMinor = await setupFixture({ mode: "warn" }, "2.6.3");
    try {
      const parsed = await status(sameMinor);
      assert.equal(parsed["inertReason"], undefined);
      assert.equal(sameMinor.hooks.length > 0, true);
    } finally {
      sameMinor.cleanup();
    }
    // Same major, later minor: still supported (additive contract).
    const nextMinor = await setupFixture({ mode: "warn" }, "2.7.0");
    try {
      const parsed = await status(nextMinor);
      assert.equal(parsed["inertReason"], undefined);
    } finally {
      nextMinor.cleanup();
    }
    const nextMajor = await setupFixture({ mode: "warn" }, "3.0.0");
    try {
      const parsed = await status(nextMajor);
      assert.equal(parsed["inertReason"], undefined);
    } finally {
      nextMajor.cleanup();
    }
    const older = await setupFixture({ mode: "warn" }, "2.5.9");
    try {
      const out = await older.tools.get("modeltally_status")?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as Record<string, unknown>;
      assert.match(String(parsed["inertReason"]), /unsupported host version/);
    } finally {
      older.cleanup();
    }
  });

  test("only undefined options select defaults; malformed containers and options are inert", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    for (const options of [null, "warn", [], { stateDir: "unknown" }, { mode: null },
      { usageTtlSeconds: 30, usageHardStaleSeconds: 30 }, { warnRemainingPercent: 101 }]) {
      const fx = await setupFixture(options);
      try {
        assert.equal((await status(fx)).armed, false);
        assert.equal(fx.hooks.length, 0);
      } finally {
        fx.cleanup();
      }
    }
    assert.ok(log.mock.calls.every(({ arguments: args }) => String(args[0]).includes("invalid_options")));
    assert.equal(log.mock.callCount(), 7);
    const defaults = await setupFixture(undefined);
    try {
      assert.equal((await status(defaults)).mode, "observe");
      assert.equal((await status(defaults)).armed, true);
    } finally {
      defaults.cleanup();
    }
  });

  test("hook registration failures disarm the gate and log only the kind", async (t) => {
    const log = t.mock.method(console, "error", () => {});
    for (const failHook of ["context", "cleanup"] as const) {
      const fx = await setupFixture({ mode: "block" }, "2.6.1", { failHook });
      try {
        fx.percent = 99;
        const parsed = await status(fx);
        assert.equal(parsed.armed, false);
        assert.deepEqual(parsed.registrationError, { hook: failHook, kind: "TypeError" });
        for (const hook of fx.hooks) await hook.cb(fakeEvent());
        assert.equal(fx.fetchCalls, 0);
      } finally {
        fx.cleanup();
      }
    }
    assert.ok(log.mock.calls.every(({ arguments: args }) => /TypeError$/.test(String(args[0]))));
    assert.equal(log.mock.callCount(), 2);
  });

  test("observe: low quota is journalled with no session action", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      fx.percent = 97;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      const event = fakeEvent();
      await scoped.cb(event);
      assert.equal(fx.entries.size, 0);
      assert.equal(event.system.length, 0);
      const records = journalRecords(fx.stateDir);
      assert.equal(records.length, 1);
      assert.equal(records[0]?.["decision"], "block");
      assert.equal(records[0]?.["mode"], "observe");
    } finally {
      fx.cleanup();
    }
  });

  test("warn: entry put + system line, journalled as warn decision", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      const event = fakeEvent();
      await scoped.cb(event);
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      assert.equal(event.system.length, 1);
      const records = journalRecords(fx.stateDir);
      assert.equal(records[0]?.["decision"], "warn");
      assert.equal(records[0]?.["mode"], "warn");
    } finally {
      fx.cleanup();
    }
  });

  test("warn at the block threshold uses strong wording and allows the call", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 97;
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      const event = fakeEvent();
      await scoped.cb(event);
      assert.match(fx.entries.get("ses_fixture") ?? "", /block threshold \(5%\).*warn mode allows/);
      assert.match(event.system[0]?.text ?? "", /block threshold \(5%\)/);
      assert.equal(journalRecords(fx.stateDir)[0]?.["decision"], "warn");
    } finally {
      fx.cleanup();
    }
  });

  test("warn transition sends one synthetic notice; repeats do not resend, bound change does, recovery re-arms", async (t) => {
    const fx = await setupFixture({ mode: "warn", usageTtlSeconds: 10, usageHardStaleSeconds: 3600 });
    try {
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      fx.percent = 90;
      await scoped.cb(fakeEvent());
      assert.equal(fx.synthetics.length, 1);
      assert.match(fx.synthetics[0]?.text ?? "", /quota warning/);
      assert.equal(fx.synthetics[0]?.delivery, "queue");
      assert.equal(fx.synthetics[0]?.resume, false);
      // Same warning state on the next step: entry updates in place, no new notice.
      await scoped.cb(fakeEvent());
      assert.equal(fx.synthetics.length, 1);
      // Bound tightens past the block threshold: a new distinct notice.
      now += 12_000;
      fx.percent = 97;
      await scoped.cb(fakeEvent());
      assert.equal(fx.synthetics.length, 2);
      assert.match(fx.synthetics[1]?.text ?? "", /block threshold \(5%\).*warn mode allows/);
      // Recovery removes the entry and re-arms the notice.
      now += 12_000;
      fx.percent = 10;
      await scoped.cb(fakeEvent());
      assert.equal(fx.entries.size, 0);
      assert.equal(fx.synthetics.length, 2);
      now += 12_000;
      fx.percent = 90;
      await scoped.cb(fakeEvent());
      assert.equal(fx.synthetics.length, 3);
    } finally {
      fx.cleanup();
    }
  });

  test("observe mode and the block action send no synthetic notice", async () => {
    const observe = await setupFixture({ mode: "observe" });
    try {
      observe.percent = 97;
      const scoped = observe.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.equal(observe.synthetics.length, 0);
      assert.equal(observe.entries.size, 0);
    } finally {
      observe.cleanup();
    }
    const block = await setupFixture({ mode: "block" });
    try {
      block.percent = 97;
      const scoped = block.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await assert.rejects(scoped.cb(fakeEvent()));
      assert.equal(block.synthetics.length, 0);
    } finally {
      block.cleanup();
    }
  });

  test("a hung synthetic notice fails open within the hook budget and is not retried (indeterminate)", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 100 });
    try {
      fx.percent = 90;
      fx.hangSynthetic = true;
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      // Timeout is indeterminate (the admission may still land), so the
      // same state is not re-notified on the next step.
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 1);
    } finally {
      fx.cleanup();
    }
  });

  test("a synthetic notice is not even attempted once the hook budget is exhausted, and is retried later", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 100 });
    try {
      fx.percent = 90;
      // The entry write hangs past the 100 ms budget, so notifyOnce
      // runs with an already-aborted budget signal. The notice must
      // not be attempted at all (no side-effect after timeout), and
      // must not be marked sent: the next step retries it.
      fx.hangEntry = true;
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 0);
      assert.equal(fx.synthetics.length, 0);
      delete fx.hangEntry;
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 1);
      assert.equal(fx.synthetics.length, 1);
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 1);
    } finally {
      fx.cleanup();
    }
  });

  test("a notice suppressed by a deadline expiring inside wait() is retried, not marked sent", { timeout: 5000 }, async () => {
    // Large REAL budget: the real timer must not fire during the
    // test; only the patched performance.now jump expires it.
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 30_000 });
    const realNow = performance.now.bind(performance);
    let fakeNow = realNow();
    const gate = deferred();
    try {
      fx.percent = 90;
      // Signal deterministically when the entry write is actually
      // in flight (putDelay is read at put() entry).
      let putEntered = false;
      Object.defineProperty(fx, "putDelay", {
        configurable: true,
        get: () => {
          putEntered = true;
          return gate.pending;
        },
      });
      // Controlled clock: the budget is created against fakeNow.
      // Jumping fakeNow past the deadline after the entry write is
      // in flight makes wait() inside boundedNotice expire
      // synchronously (abort) before the scheduled microtask runs:
      // the notice is suppressed pre-call and must come back as
      // retryable "failed", never indeterminate "timeout".
      performance.now = () => fakeNow;
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      const hookPromise = scoped.cb(fakeEvent());
      const deadline = Date.now() + 5000;
      while (!putEntered) {
        assert.ok(Date.now() < deadline, "entry put was never entered");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      fakeNow += 10_000_000;
      gate.release();
      await hookPromise;
      assert.equal(fx.syntheticAttempts, 0);
      assert.equal(fx.synthetics.length, 0);
      performance.now = realNow;
      delete fx.putDelay;
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 1);
      assert.equal(fx.synthetics.length, 1);
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 1);
    } finally {
      performance.now = realNow;
      fx.cleanup();
    }
  });

  test("a rejected synthetic notice is retried on the next identical step", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      fx.failSynthetic = true;
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 1);
      assert.equal(fx.synthetics.length, 0);
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 2);
      delete fx.failSynthetic;
      await scoped.cb(fakeEvent());
      assert.equal(fx.synthetics.length, 1);
      await scoped.cb(fakeEvent());
      assert.equal(fx.syntheticAttempts, 3);
    } finally {
      fx.cleanup();
    }
  });

  test("a stale warn hook sends no notice after provider-switch removal intervened", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "warn" });
    const latePut = deferred();
    const lateRemove = deferred();
    try {
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      const cleanup = fx.hooks.find((h) => h.opts === undefined);
      assert.ok(hook && cleanup);
      fx.percent = 90;
      fx.putDelay = latePut.pending;
      fx.removeDelay = lateRemove.pending;
      const pending = hook.cb(fakeEvent());
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      // Provider switch removes the entry, but the removal itself hangs:
      // the session state is still present (and cleared) when the stale
      // warn hook resumes from its late put.
      const cleanupPending = cleanup.cb(fakeEvent("ses_fixture", "anthropic", "claude"));
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      latePut.release();
      await pending;
      assert.equal(fx.synthetics.length, 0);
      assert.equal(fx.syntheticAttempts, 0);
      lateRemove.release();
      await cleanupPending;
      assert.equal(fx.entries.has("ses_fixture"), false);
    } finally {
      latePut.release();
      lateRemove.release();
      fx.cleanup();
    }
  });

  test("block mode notifies at the warn threshold but not on the block action", async (t) => {
    const fx = await setupFixture({ mode: "block", usageTtlSeconds: 10, usageHardStaleSeconds: 3600 });
    try {
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      fx.percent = 90;
      await scoped.cb(fakeEvent());
      assert.equal(fx.synthetics.length, 1);
      now += 12_000;
      fx.percent = 97;
      await assert.rejects(scoped.cb(fakeEvent()));
      assert.equal(fx.synthetics.length, 1);
    } finally {
      fx.cleanup();
    }
  });

  test("indicator RPC: registered, emits on evaluation, handler is cache-only", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      assert.equal(fx.rpcDef?.id, "modeltally-indicator");
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      fx.percent = 97;
      await scoped.cb(fakeEvent());
      assert.equal(fx.rpcEmitted.length, 1);
      assert.equal(fx.rpcEmitted[0]?.name, "changed");
      const emitted = fx.rpcEmitted[0]?.data as { decision?: string; action?: string; source?: string };
      assert.equal(emitted.decision, "block");
      assert.equal(emitted.action, "observe");
      assert.equal(emitted.source, "gate");
      const handler = fx.rpcHandlers?.["getIndicator"];
      assert.ok(handler);
      const fetches = fx.fetchCalls;
      const state = (await handler({})) as { decision?: string; mode?: string };
      assert.equal(fx.fetchCalls, fetches); // cache-only: no /usage fetch
      assert.equal(state.decision, "block");
      assert.equal(state.mode, "observe");
    } finally {
      fx.cleanup();
    }
  });

  test("indicator handler recovers from an empty cache with one bounded fetch, then stays cache-only", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      const handler = fx.rpcHandlers?.["getIndicator"];
      assert.ok(handler);
      fx.percent = 97;
      // No gate evaluation has run (idle window, cold cache): the
      // handler must recover via one fetch instead of answering
      // quota-unknown forever.
      const state = (await handler({})) as {
        decision?: string;
        windows?: Array<{ key: string; state: string; remainingBoundScaled?: string }>;
      };
      assert.equal(fx.fetchCalls, 1);
      assert.equal(state.decision, "block");
      assert.ok((state.windows ?? []).some((w) => w.key === "weekly" && w.state === "usable"));
      // Recovery publishes like a normal evaluation.
      assert.equal(fx.rpcEmitted.length, 1);
      // Second poll: fresh cache serves, no further fetch.
      await handler({});
      assert.equal(fx.fetchCalls, 1);
    } finally {
      fx.cleanup();
    }
  });

  test("indicator handler recovers when every cached window is dead within hard-stale", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      const now = Date.now();
      const entry = {
        identity: {
          endpointUrl: "https://opencode.ai/inference/go/v1/usage",
          endpointFingerprint: "879160450bc0ee51",
          keySource: "env:MODELTALLY_GO_API_KEY",
        },
        snapshot: {
          // Alive at capture (resets were in the future then), dead by now.
          capturedAtMs: now - 10_000,
          windows: [
            { key: "rolling", status: "ok", percent: 10, resetsAtMs: now - 1000 },
            { key: "weekly", status: "ok", percent: 50, resetsAtMs: now - 1000 },
          ],
        },
        fetchedAtMs: now - 10_000,
        expiresAtMs: now - 10_000 + 300_000,
      };
      mkdirSync(fx.stateDir, { recursive: true });
      writeFileSync(join(fx.stateDir, "usage-cache.json"), JSON.stringify(entry), "utf8");
      const handler = fx.rpcHandlers?.["getIndicator"];
      assert.ok(handler);
      fx.percent = 97;
      const state = (await handler({})) as {
        decision?: string;
        windows?: Array<{ key: string; state: string }>;
      };
      assert.equal(fx.fetchCalls, 1); // dead cached windows trigger the bounded recovery fetch
      assert.equal(state.decision, "block");
      assert.ok((state.windows ?? []).some((w) => w.key === "weekly" && w.state === "usable"));
      await handler({});
      assert.equal(fx.fetchCalls, 1); // recovered snapshot now serves from cache
    } finally {
      fx.cleanup();
    }
  });

  test("indicator recovery fetch is rate-limited while the provider is down", async () => {
    const fx = await setupFixture({ mode: "observe" });
    try {
      const handler = fx.rpcHandlers?.["getIndicator"];
      assert.ok(handler);
      fx.failStatus = 500;
      const first = (await handler({})) as { reason?: string };
      assert.equal(first.reason, "quota_unknown");
      assert.equal(fx.fetchCalls, 1);
      await handler({});
      assert.equal(fx.fetchCalls, 1); // rate-limited: no hammering
    } finally {
      fx.cleanup();
    }
  });

  test("indicator RPC registration failure is swallowed, gate works, status shows it", async () => {
    const fx = await setupFixture({ mode: "warn" }, "2.6.1", { failRpc: true });
    try {
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      fx.percent = 90;
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      assert.equal(fx.rpcEmitted.length, 0);
      const out = await fx.tools.get("modeltally_status")?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as { rpcRegistrationError?: { kind: string } };
      assert.equal(parsed.rpcRegistrationError?.kind, "TypeError");
    } finally {
      fx.cleanup();
    }
  });

  test("indicator RPC absence or unresolved registration is reported in status", async () => {
    for (const [preset, kind] of [
      [{ noRpc: true }, "unavailable"],
      [{ rpcUnresolved: true }, "unresolved"],
      [{ rpcNull: true }, "unresolved"],
    ] as const) {
      const fx = await setupFixture({ mode: "observe" }, "2.6.1", preset);
      try {
        assert.equal(fx.rpcDef, undefined);
        const out = await fx.tools.get("modeltally_status")?.execute({}, {});
        const parsed = JSON.parse(out?.content ?? "{}") as { rpcRegistrationError?: { kind: string } };
        assert.equal(parsed.rpcRegistrationError?.kind, kind);
      } finally {
        fx.cleanup();
      }
    }
  });

  test("indicator RPC publishes explicit off and inert states (D2)", async () => {
    const off = await setupFixture({ mode: "off" });
    try {
      const handler = off.rpcHandlers?.["getIndicator"];
      assert.ok(handler);
      const state = (await handler({})) as { mode?: string; reason?: string; action?: string };
      assert.equal(state.mode, "off");
      assert.equal(state.reason, "mode_off");
      assert.equal(state.action, "allow");
    } finally {
      off.cleanup();
    }
    const inert = await setupFixture({ mode: "observe" }, "2.5.9");
    try {
      // Unsupported host: plugin is inert and registers no RPC at all.
      assert.equal(inert.rpcDef, undefined);
      assert.equal(inert.rpcHandlers, undefined);
    } finally {
      inert.cleanup();
    }
  });

  test("indicator RPC reports registration_failed when hook registration failed", async () => {
    const fx = await setupFixture({ mode: "observe" }, "2.6.1", { failHook: "context" });
    try {
      const handler = fx.rpcHandlers?.["getIndicator"];
      assert.ok(handler);
      const state = (await handler({})) as { inert?: string; reason?: string };
      assert.equal(state.inert, "registration_failed");
      assert.equal(state.reason, "registration_failed");
    } finally {
      fx.cleanup();
    }
  });

  test("unknown in warn mode is initially silent but replaces a prior warn entry", async (t) => {
    const fx = await setupFixture({ mode: "warn", usageTtlSeconds: 10, usageHardStaleSeconds: 11 });
    try {
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      let now = Date.now();
      t.mock.method(Date, "now", () => now);
      fx.failStatus = 401;
      await scoped.cb(fakeEvent());
      assert.equal(fx.entries.size, 0);
      now += 61_000;
      delete fx.failStatus;
      fx.percent = 90;
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      now += 12_000;
      fx.failStatus = 401;
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /enforcement blind/);
      assert.deepEqual(fx.removed, []);
    } finally {
      fx.cleanup();
    }
  });

  test("partial quota data replaces a prior warn entry", async (t) => {
    const fx = await setupFixture({ mode: "warn", usageTtlSeconds: 10 });
    try {
      const scoped = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(scoped);
      fx.percent = 90;
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      const later = Date.now() + 11_000;
      t.mock.method(Date, "now", () => later);
      seedUsageCache(fx.stateDir, { weeklyPercent: 10, ageMs: 1000, resetsAtMs: later - 1 });
      fx.failStatus = 429;
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /partial data/);
      assert.deepEqual(fx.removed, []);
    } finally {
      fx.cleanup();
    }
  });

  test("block: throws before dispatch with blocked entry, journalled", async () => {
    const fx = await setupFixture({ mode: "block" });
    try {
      fx.percent = 97;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await assert.rejects(scoped.cb(fakeEvent()), /quota block/);
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota block/);
      const records = journalRecords(fx.stateDir);
      assert.equal(records[0]?.["decision"], "block");
      assert.equal(records[0]?.["mode"], "block");
    } finally {
      fx.cleanup();
    }
  });

  test("an unchanged warn state rewrites the entry only once", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      const afterFirst = fx.entryPuts;
      assert.ok(afterFirst >= 1);
      // Same bound and reset: the volatile observed-at time must not
      // cause another entry write.
      await scoped.cb(fakeEvent());
      assert.equal(fx.entryPuts, afterFirst);
    } finally {
      fx.cleanup();
    }
  });

  test("a failed entry put is retried instead of treated as delivered", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      fx.failEntryPut = true;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      const first = fx.entryPuts;
      assert.ok(first >= 1);
      // Same warning state, but the previous put failed: retry.
      await scoped.cb(fakeEvent());
      assert.equal(fx.entryPuts, first + 1);
      fx.failEntryPut = false;
      await scoped.cb(fakeEvent());
      const delivered = fx.entryPuts;
      await scoped.cb(fakeEvent());
      assert.equal(fx.entryPuts, delivered);
    } finally {
      fx.cleanup();
    }
  });

  test("a child/subagent session is gated identically", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent("ses_child_subagent"));
      // The gate is scoped by provider/model, not by the parent
      // session: the child gets its own entry and warning.
      assert.ok(fx.entries.has("ses_child_subagent"));
      assert.match(fx.entries.get("ses_child_subagent") ?? "", /quota warning/);
    } finally {
      fx.cleanup();
    }
  });

  test("recovery removes the entry; provider switch exit removes it too", async (t) => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      const cleanupHook = fx.hooks.find((h) => h.opts === undefined);
      assert.ok(scoped);
      assert.ok(cleanupHook);
      await scoped.cb(fakeEvent());
      assert.ok(fx.entries.has("ses_fixture"));
      // Provider switch away: unscoped hook removes the entry.
      await cleanupHook.cb(fakeEvent("ses_fixture", "anthropic", "claude"));
      assert.equal(fx.entries.has("ses_fixture"), false);
      // Warn again, then let the in-memory TTL expire before recovery.
      await scoped.cb(fakeEvent());
      assert.ok(fx.entries.has("ses_fixture"));
      fx.percent = 10;
      const recoveredAt = Date.now() + 301_000;
      t.mock.method(Date, "now", () => recoveredAt);
      await scoped.cb(fakeEvent());
      assert.equal(fx.entries.has("ses_fixture"), false);
      assert.ok(fx.removed.includes("ses_fixture"));
    } finally {
      fx.cleanup();
    }
  });

  test("unknown quota in block mode is fail-open with a blind entry", async () => {
    const fx = await setupFixture({ mode: "block" });
    try {
      fx.failStatus = 401;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /enforcement blind/);
      const records = journalRecords(fx.stateDir);
      assert.equal(records[0]?.["reason"], "quota_unknown");
    } finally {
      fx.cleanup();
    }
  });

  test("status tool reports hypothetical decision, journal summary and recommend", async () => {
    const sidecarDir = mkdtempSync(join(tmpdir(), "modeltally-plugin-db-"));
    const sidecarPath = join(sidecarDir, "sidecar.db");
    const opened = createSidecar(sidecarPath);
    opened.database.transaction((tx) => {
      opened.store.saveSnapshot(tx, {
        id: createUlid(Date.now(), randomBytes(10)),
        sourceKind: "go",
        sourceUrl: "test://privacy-seed",
        fetchedAtMs: Date.now(),
        contentHash: `privacy-seed-${randomBytes(4).toString("hex")}`,
        models: [{
          providerId: "opencode-go",
          modelId: "m1",
          aliases: [],
          rates: [],
          timeMultipliers: [],
          privacy: { training: false, zdr: true },
        }],
      });
      for (let i = 0; i < 2; i++) {
        opened.store.recordOutcome(tx, {
          id: createUlid(Date.now(), randomBytes(10)),
          recordedAtMs: Date.now(),
          providerId: "opencode-go",
          modelId: "m1",
          verdict: "success",
          source: "manual",
          signal: "manual_mark",
          taskClass: "coding",
          variant: "fast",
        });
      }
      for (const variant of ["fast", "slow"]) {
        opened.store.recordOutcome(tx, {
          id: createUlid(Date.now(), randomBytes(10)),
          recordedAtMs: Date.now(),
          providerId: "opencode-go",
          modelId: "m1",
          variant,
          verdict: "failure",
          source: "automatic",
          signal: "auto_tool_error",
        });
      }
    });
    opened.database.close();
    const configPath = join(sidecarDir, "config.json");
    writeFileSync(configPath, JSON.stringify({
      providerAliases: { custom: "opencode-go" }, privacy: { groups: { UNK: "advise" } },
    }));
    const fx = await setupFixture({ mode: "observe", privacy: { groups: { UNK: "advise" } } }, "2.6.1", { dbPath: sidecarPath });
    try {
      fx.percent = 97;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      const fetchCallsBeforeStatus = fx.fetchCalls;
      const paths = [sidecarPath, join(fx.stateDir, "usage-cache.json"), join(fx.stateDir, "gate-evaluations.jsonl")];
      const fingerprints = () => paths.map((path) => ({
        hash: createHash("sha256").update(readFileSync(path)).digest("hex"),
        mtime: statSync(path).mtimeMs,
      }));
      const before = fingerprints();
      const out = await fx.tools.get("modeltally_status")?.execute({}, {});
      assert.deepEqual(fingerprints(), before);
      assert.equal(fx.fetchCalls, fetchCallsBeforeStatus, "status tool must not fetch");
      const parsed = JSON.parse(out?.content ?? "{}") as {
        quota: Record<string, unknown>;
        journalSummary: Record<string, unknown>;
        recommend: Record<string, unknown>;
      };
      assert.equal(parsed.quota["decision"], "allow");
      assert.equal(parsed.quota["wouldDecision"], "block");
      assert.equal(parsed.quota["lastHypotheticalDecision"], "block");
      assert.equal(parsed.quota["action"], "observe");
      assert.equal(parsed.journalSummary["total"], 1);
      const groups = parsed.recommend["groups"] as Array<Record<string, unknown>>;
      assert.equal(groups[0]?.["status"], "advise");
      const aggregate = { providerId: "opencode-go", modelId: "m1", variant: "fast", failures: 1, successes: 0, total: 1 };
      assert.deepEqual(groups[0]?.["untaggedFailures"], aggregate);
      const cli = (extra: string[]) => JSON.parse(execFileSync(process.execPath, [
        join(process.cwd(), "dist", "src", "cli", "main.js"),
        "recommend", "--sidecar", sidecarPath, "--config", configPath, "--task-class", "coding", ...extra,
      ], { encoding: "utf8" }));
      const filtered = cli([]);
      // Data-driven consensus (no alias config): the Go catalog entry
      // classifies the model; CLI and plugin share the answer.
      assert.equal(filtered.groups[0].privacy.group, "ZDR+");
      assert.equal(filtered.groups[0].privacy.classificationReason, undefined);
      assert.deepEqual(filtered.groups[0], groups[0]);
      assert.equal(filtered.groups.length, 1);
      assert.deepEqual(filtered.groups[0]?.untaggedFailures, aggregate);
      assert.equal(filtered.untaggedFailures.length, 2);
      const manual = cli(["--manual-only"]);
      assert.deepEqual(manual.untaggedFailures, []);
      assert.equal(manual.groups[0]?.untaggedFailures, undefined);
      // bigint rate must be serialised as a string, never throw.
      assert.equal(typeof groups[0]?.["successRatePercentScaled"], "string");
      const aged = await setupFixture({ mode: "observe" });
      try {
        mkdirSync(aged.stateDir, { recursive: true });
        writeFileSync(join(aged.stateDir, "gate-evaluations.jsonl"), `{"v":1}\n${readFileSync(paths[2]!, "utf8")}{torn`);
        const { quota } = await status(aged);
        assert.equal(quota["lastHypotheticalDecision"], "block");
        assert.equal(quota["reason"], "quota_unknown");
      } finally {
        aged.cleanup();
      }
    } finally {
      fx.cleanup();
      rmSync(sidecarDir, { recursive: true, force: true });
    }
  });

  test("status recommend applies the privacy plugin option and reports deniedGroups", async () => {
    const sidecarDir = mkdtempSync(join(tmpdir(), "modeltally-plugin-priv-"));
    const sidecarPath = join(sidecarDir, "sidecar.db");
    const opened = createSidecar(sidecarPath);
    opened.database.transaction((tx) => {
      opened.store.saveSnapshot(tx, {
        id: createUlid(Date.now(), randomBytes(10)),
        sourceKind: "go",
        sourceUrl: "test://privacy-seed",
        fetchedAtMs: Date.now(),
        contentHash: `privacy-seed-${randomBytes(4).toString("hex")}`,
        models: [{
          providerId: "opencode-go",
          modelId: "trainy",
          aliases: [],
          rates: [],
          timeMultipliers: [],
          privacy: { training: true, zdr: false },
        }],
      });
      for (let i = 0; i < 2; i++) {
        opened.store.recordOutcome(tx, {
          id: createUlid(Date.now(), randomBytes(10)),
          recordedAtMs: Date.now(),
          providerId: "opencode-go",
          modelId: "trainy",
          verdict: "success",
          source: "manual",
          signal: "manual_mark",
          taskClass: "coding",
        });
      }
      opened.store.recordOutcome(tx, {
        id: createUlid(Date.now(), randomBytes(10)), recordedAtMs: Date.now(),
        providerId: "custom", modelId: "trainy", verdict: "success",
        source: "manual", signal: "manual_mark", taskClass: "coding",
      });
    });
    opened.database.close();
    try {
      const deniedFx = await setupFixture(
        { mode: "observe", privacy: { groups: { UNK: "deny" } } },
        "2.6.1",
        { dbPath: sidecarPath },
      );
      try {
        const out = await deniedFx.tools.get("modeltally_status")?.execute({}, {});
        const parsed = JSON.parse(out?.content ?? "{}") as {
          recommend: {
            groups: Array<Record<string, unknown>>;
            deniedGroups: Array<{ privacy?: { group?: string } }>;
          };
        };
        assert.equal(parsed.recommend.groups.length, 0);
        assert.equal(parsed.recommend.deniedGroups.length, 2, JSON.stringify(parsed.recommend.deniedGroups));
        // The catalogued provider classifies (TRN); the provider with no
        // snapshot stays an explicit UNK. No arbitrary alias pick.
        assert.deepEqual(
          parsed.recommend.deniedGroups.map((g) => g.privacy?.group).sort(),
          ["TRN", "UNK"],
        );
        const configPath = join(sidecarDir, "aliases.json");
        // Same privacy policy as the plugin options: no alias map, the
        // algorithmic catalog consensus is the only identity source.
        writeFileSync(configPath, JSON.stringify({ privacy: { groups: { UNK: "deny" } } }));
        const cli = JSON.parse(execFileSync(process.execPath, [
          join(process.cwd(), "dist", "src", "cli", "main.js"),
          "recommend", "--sidecar", sidecarPath, "--config", configPath,
        ], { encoding: "utf8" }));
        // Stable identity+classification must match; policy-layer
        // annotations may differ because the plugin carries its own
        // privacy options while the CLI config file does not.
        const brief = (groups: Array<{ providerId?: string; modelId?: string; privacy?: { group?: string } }>) =>
          groups.map((g) => [g.providerId, g.modelId, g.privacy?.group]);
        assert.deepEqual(brief(cli.deniedGroups), brief(parsed.recommend.deniedGroups));
      } finally {
        deniedFx.cleanup();
      }
      const shadowFx = await setupFixture(
        { mode: "observe", privacy: { groups: { UNK: "shadow" } } },
        "2.6.1",
        { dbPath: sidecarPath },
      );
      try {
        const out = await shadowFx.tools.get("modeltally_status")?.execute({}, {});
        const parsed = JSON.parse(out?.content ?? "{}") as {
          recommend: {
            groups: Array<{
              status?: string;
              privacy?: { group?: string; reason?: string; classificationReason?: string };
            }>;
            deniedGroups: Array<{ privacy?: { group?: string } }>;
          };
        };
        // The UNK group (providers disagree -> alias_ambiguous) is
        // shadowed by policy; the real TRN classification stays denied
        // (training policy is never relaxed by UNK shadowing).
        assert.equal(parsed.recommend.groups[0]?.status, "shadow");
        assert.equal(parsed.recommend.groups[0]?.privacy?.classificationReason, "alias_ambiguous");
        assert.equal(parsed.recommend.deniedGroups.length, 1);
        assert.equal(parsed.recommend.deniedGroups[0]?.privacy?.group, "TRN");
      } finally {
        shadowFx.cleanup();
      }
    } finally {
      rmSync(sidecarDir, { recursive: true, force: true });
    }
  });

  test("status recommend uses the host catalog and denies models it does not list", async () => {
    const sidecarDir = mkdtempSync(join(tmpdir(), "modeltally-plugin-host-"));
    const sidecarPath = join(sidecarDir, "sidecar.db");
    const opened = createSidecar(sidecarPath);
    opened.database.transaction((tx) => {
      opened.store.saveSnapshot(tx, {
        id: createUlid(Date.now(), randomBytes(10)),
        sourceKind: "go",
        sourceUrl: "test://host-catalog",
        fetchedAtMs: Date.now(),
        contentHash: `host-catalog-${randomBytes(4).toString("hex")}`,
        models: ["allowed", "blocked"].map((modelId) => ({
          providerId: "opencode-go",
          modelId,
          aliases: [],
          rates: [],
          timeMultipliers: [],
          privacy: { training: false, zdr: true },
        })),
      });
      for (const modelId of ["allowed", "blocked"]) {
        for (let i = 0; i < 2; i++) {
          opened.store.recordOutcome(tx, {
            id: createUlid(Date.now(), randomBytes(10)),
            recordedAtMs: Date.now(),
            providerId: "opencode-go",
            modelId,
            verdict: "success",
            source: "manual",
            signal: "manual_mark",
            taskClass: "coding",
          });
        }
      }
    });
    opened.database.close();
    try {
      const fx = await setupFixture({ mode: "observe" }, "2.6.1", {
        dbPath: sidecarPath,
        hostModels: [{ providerId: "opencode-go", modelId: "allowed" }],
      });
      try {
        const out = await fx.tools.get("modeltally_status")?.execute({}, {});
        const parsed = JSON.parse(out?.content ?? "{}") as {
          recommend: {
            groups: Array<{ modelId?: string; hostAllowed?: boolean }>;
            deniedGroups: Array<{ modelId?: string; hostAllowed?: boolean; hostRestriction?: string }>;
          };
        };
        assert.deepEqual(parsed.recommend.groups.map((g) => [g.modelId, g.hostAllowed]), [["allowed", true]]);
        assert.deepEqual(
          parsed.recommend.deniedGroups.map((g) => [g.modelId, g.hostAllowed, g.hostRestriction]),
          [["blocked", false, "not_in_host_catalog"]],
        );
      } finally {
        fx.cleanup();
      }
    } finally {
      rmSync(sidecarDir, { recursive: true, force: true });
    }
  });

  test("journal write failure never breaks the hook", async () => {
    const blockerDir = mkdtempSync(join(tmpdir(), "modeltally-plugin-block-"));
    const blocker = join(blockerDir, "blocker-file");
    writeFileSync(blocker, "x", "utf8");
    const fx = await setupFixture({ mode: "warn" }, "2.6.1", { stateDir: join(blocker, "state") });
    try {
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.ok(fx.entries.has("ses_fixture"));
      assert.equal(journalRecords(join(blocker, "state")).length, 0);
      // In-memory cache fallback (file I/O unavailable): the
      // second evaluation must not refetch.
      await scoped.cb(fakeEvent());
      assert.equal(fx.fetchCalls, 1);
    } finally {
      fx.cleanup();
      rmSync(blockerDir, { recursive: true, force: true });
    }
  });

  test("hung fetch falls back to stale cache and reports timeout without another budget", async (t) => {
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 100, usageTtlSeconds: 10 });
    try {
      seedUsageCache(fx.stateDir, { weeklyPercent: 90, resetsAtMs: Date.now() + 3_600_000, ageMs: 60_000 });
      const fetch = deferred();
      fx.fetchDelay = fetch.pending; // Ignores AbortSignal.
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      assert.ok(fx.fetchCalls >= 1);
      assert.equal((await status(fx)).quota["errorKind"], "timeout");
      delete fx.fetchDelay;
      fx.percent = 10;
      const later = Date.now() + 61_000;
      t.mock.method(Date, "now", () => later);
      await scoped.cb(fakeEvent());
      assert.equal(fx.entries.has("ses_fixture"), false);
      fetch.release();
    } finally {
      fx.cleanup();
    }
  });

  test("a hung cache read consumes only one hook budget", { timeout: 5000 }, async (t) => {
    const fx = await setupFixture({ mode: "observe", hookBudgetMs: 100 });
    const readFile = fs.readFile;
    const never = new Promise<never>(() => {});
    try {
      const reads = t.mock.method(fs, "readFile", (...args: Parameters<typeof fs.readFile>) =>
        String(args[0]).endsWith("usage-cache.json") ? never : Reflect.apply(readFile, fs, args));
      syncBuiltinESMExports();
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(hook);
      const start = performance.now();
      await hook.cb(fakeEvent());
      assert.ok(performance.now() - start < 180, "must not wait another full budget");
      assert.equal(reads.mock.callCount(), 1);
      assert.equal(fx.fetchCalls, 0);
      assert.equal((await waitForJournal(fx.stateDir))[0]?.["reason"], "quota_unknown");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fx.cleanup();
    }
  });

  test("credential-store fallback works through the worker on an isolated source DB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-credential-"));
    const dbPath = join(dir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE credential (integration_id TEXT, active INTEGER, label TEXT, value TEXT)");
      db.prepare("INSERT INTO credential VALUES ('opencode', 1, 'Personal', ?)").run('{"access":"fixture-only"}');
    } finally {
      db.close();
    }
    const fx = await setupFixture({ mode: "observe", dbPath }, "2.6.1", { storeKey: true });
    try {
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(hook);
      await hook.cb(fakeEvent());
      assert.equal(fx.fetchCalls, 1);
      const cache = readFileSync(join(fx.stateDir, "usage-cache.json"), "utf8");
      assert.equal(cache.includes("fixture-only"), false);
      assert.equal(JSON.parse(cache).identity.keySource, "credential-store");
    } finally {
      fx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a hung credential worker cannot postpone the hook; it is terminated", { timeout: 5000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "modeltally-credential-"));
    const dbPath = join(dir, "opencode.db");
    writeFileSync(dbPath, "");
    const Worker = threads.Worker;
    const stopped = deferred();
    let workersStarted = 0;
    class HungCredentialWorker extends Worker {
      constructor(filename: string | URL, options?: ConstructorParameters<typeof Worker>[1]) {
        const credential = String(filename).includes("credential-worker");
        super(
          credential ? "setInterval(() => {}, 1_000)" : filename,
          credential ? { eval: true } : options,
        );
        if (credential) {
          workersStarted += 1;
          this.once("exit", stopped.release);
        }
      }
    }
    t.mock.method(threads, "Worker", HungCredentialWorker);
    syncBuiltinESMExports();
    const fx = await setupFixture({ mode: "observe", dbPath, hookBudgetMs: 100 }, "2.6.1", { storeKey: true });
    try {
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(hook);
      await hook.cb(fakeEvent());
      assert.equal(workersStarted, 1);
      assert.equal(fx.fetchCalls, 0);
      await stopped.pending;
      assert.equal((await waitForJournal(fx.stateDir))[0]?.["reason"], "quota_unknown");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a journal writer blocked by another writer never holds a deliberate block past the hook budget", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "block", hookBudgetMs: 150 });
    mkdirSync(fx.stateDir, { recursive: true });
    const lock = new DatabaseSync(join(fx.stateDir, "gate-evaluations.jsonl.lock.sqlite"));
    lock.exec("BEGIN IMMEDIATE");
    try {
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(hook);
      seedUsageCache(fx.stateDir, { weeklyPercent: 97, resetsAtMs: Date.now() + 60_000, ageMs: 1000 });
      await assert.rejects(hook.cb(fakeEvent()), /quota block/);
      assert.equal(existsSync(join(fx.stateDir, "gate-evaluations.jsonl")), false);
    } finally {
      lock.close();
      // The completed hook handed the write off to the worker. Let it
      // release its lock before deleting the test directory on Windows.
      try {
        assert.equal((await waitForJournal(fx.stateDir))[0]?.["decision"], "block");
      } finally {
        fx.cleanup();
      }
    }
  });

  test("concurrent Go calls share one fetch and fresh memory avoids another disk read", async (t) => {
    const fx = await setupFixture({ mode: "observe" });
    const fetch = deferred();
    try {
      fx.fetchDelay = fetch.pending;
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      assert.ok(hook);
      const calls = [hook.cb(fakeEvent("a")), hook.cb(fakeEvent("b"))];
      fetch.release();
      await Promise.all(calls);
      assert.equal(fx.fetchCalls, 1);
      assert.equal(journalRecords(fx.stateDir).length, 2);
      const readFile = t.mock.method(fs, "readFile");
      syncBuiltinESMExports();
      await hook.cb(fakeEvent("c"));
      assert.equal(readFile.mock.callCount(), 0);
      assert.equal(fx.fetchCalls, 1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fx.cleanup();
    }
  });

  test("a late warn put is reconciled after provider-switch removal", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 100 });
    const latePut = deferred();
    try {
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      const cleanup = fx.hooks.find((h) => h.opts === undefined);
      assert.ok(hook && cleanup);
      fx.putDelay = latePut.pending;
      fx.percent = 90;
      await hook.cb(fakeEvent());
      await cleanup.cb(fakeEvent("ses_fixture", "anthropic", "claude"));
      assert.equal(fx.entries.has("ses_fixture"), false);
      latePut.release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(fx.entries.has("ses_fixture"), false);
    } finally {
      latePut.release();
      fx.cleanup();
    }
  });

  test("a late remove cannot erase a newer warn put", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 100 });
    const lateRemove = deferred();
    try {
      const hook = fx.hooks.find((h) => h.opts !== undefined);
      const cleanup = fx.hooks.find((h) => h.opts === undefined);
      assert.ok(hook && cleanup);
      fx.percent = 90;
      await hook.cb(fakeEvent());
      fx.removeDelay = lateRemove.pending;
      await cleanup.cb(fakeEvent("ses_fixture", "anthropic", "claude"));
      await hook.cb(fakeEvent());
      lateRemove.release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
    } finally {
      lateRemove.release();
      fx.cleanup();
    }
  });

  test("hung entry API cannot prevent a deliberate block", { timeout: 5000 }, async () => {
    const fx = await setupFixture({ mode: "block", hookBudgetMs: 100 });
    try {
      fx.percent = 97;
      fx.hangEntry = true;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await assert.rejects(scoped.cb(fakeEvent()), /quota block/);
    } finally {
      fx.cleanup();
    }
  });

  test("out-of-range reset in cache fails open without throwing", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      seedUsageCache(fx.stateDir, { weeklyPercent: 90, resetsAtMs: 9_000_000_000_000_000, ageMs: 1000 });
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      const text = fx.entries.get("ses_fixture") ?? "";
      assert.match(text, /quota warning/);
      assert.equal(text.includes("275760"), false);
    } finally {
      fx.cleanup();
    }
  });

  test("setup cleanup completion is awaitable and removes marked entries", async () => {
    const fx = await setupFixture({ mode: "warn" });
    try {
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.ok(fx.entries.has("ses_fixture"));
      await fx.pluginCleanup?.();
      assert.equal(fx.entries.has("ses_fixture"), false);
    } finally {
      fx.cleanup();
    }
  });

  test("invalid goUrl option loads inert", async () => {
    const fx = await setupFixture({ mode: "warn", goUrl: "http://example.com/usage" });
    try {
      assert.equal(fx.hooks.length, 0);
      const out = await fx.tools.get("modeltally_status")?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as Record<string, unknown>;
      assert.match(String(parsed["inertReason"]), /goUrl/);
    } finally {
      fx.cleanup();
    }
  });

  test("gate hook never writes the sidecar (hash and mtime unchanged)", async () => {
    const sidecarDir = mkdtempSync(join(tmpdir(), "modeltally-plugin-side-"));
    const sidecarPath = join(sidecarDir, "sidecar.db");
    const opened = createSidecar(sidecarPath);
    opened.database.close();
    const fx = await setupFixture({ mode: "warn" }, "2.6.1", { dbPath: sidecarPath });
    try {
      const hashBefore = createHash("sha256").update(readFileSync(sidecarPath)).digest("hex");
      const mtimeBefore = statSync(sidecarPath).mtimeMs;
      fx.percent = 90;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.equal(createHash("sha256").update(readFileSync(sidecarPath)).digest("hex"), hashBefore);
      assert.equal(statSync(sidecarPath).mtimeMs, mtimeBefore);
    } finally {
      fx.cleanup();
      rmSync(sidecarDir, { recursive: true, force: true });
    }
  });
});

describe("core purity invariant", () => {
  test("src/core and src/domain contain no @opencode/plugin imports", () => {
    const roots = [join(process.cwd(), "src", "core"), join(process.cwd(), "src", "domain")];
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts")) {
          if (readFileSync(p, "utf8").includes("@opencode/plugin")) offenders.push(p);
        }
      }
    };
    for (const root of roots) walk(root);
    assert.deepEqual(offenders, []);
  });
});
