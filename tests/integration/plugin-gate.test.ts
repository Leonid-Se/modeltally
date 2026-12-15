import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { createHash, randomBytes } from "node:crypto";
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
  readonly removed: string[];
  readonly tools: Map<string, FakeToolDef>;
  percent: number;
  failStatus?: number;
  hangFetch?: boolean;
  hangEntry?: boolean;
  fetchCalls: number;
  pluginCleanup?: () => void | Promise<void>;
  cleanup: () => void;
  restoreEnv: () => void;
}

async function setupFixture(
  options: Record<string, unknown>,
  appVersion = "2.5.1",
  preset?: { readonly dbPath?: string },
): Promise<FixtureState> {
  const dir = mkdtempSync(join(tmpdir(), "modeltally-plugin-"));
  const stateDir = join(dir, "state");
  const hooks: CapturedHook[] = [];
  const entries = new Map<string, string>();
  const removed: string[] = [];
  const tools = new Map<string, FakeToolDef>();
  const state: FixtureState = {
    dir,
    stateDir,
    hooks,
    entries,
    removed,
    tools,
    percent: 10,
    fetchCalls: 0,
    cleanup: () => {},
    restoreEnv: () => {},
  };
  const prevEnv = process.env["MODELTALLY_GO_API_KEY"];
  const prevDb = process.env["MODELTALLY_DB"];
  process.env["MODELTALLY_GO_API_KEY"] = "fixture-token";
  // Default: point the plugin at a nonexistent temp sidecar so
  // status-tool tests never open the live sidecar.
  process.env["MODELTALLY_DB"] = preset?.dbPath ?? join(dir, "absent-sidecar.db");
  state.restoreEnv = () => {
    if (prevEnv === undefined) delete process.env["MODELTALLY_GO_API_KEY"];
    else process.env["MODELTALLY_GO_API_KEY"] = prevEnv;
    if (prevDb === undefined) delete process.env["MODELTALLY_DB"];
    else process.env["MODELTALLY_DB"] = prevDb;
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: { signal?: AbortSignal }) => {
    state.fetchCalls += 1;
    if (state.hangFetch === true) {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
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
    options: { stateDir, ...options },
    session: {
      hook: async (name: string, cb: CapturedHook["cb"], opts?: Record<string, unknown>) => {
        hooks.push({ name, cb, ...(opts !== undefined ? { opts } : {}) });
        return { dispose: async () => {} };
      },
      instructions: {
        entry: {
          put: async ({ sessionID, value }: { sessionID: string; key: string; value: string }) => {
            if (state.hangEntry === true) {
              await new Promise<never>(() => {});
            }
            entries.set(sessionID, value);
          },
          remove: async ({ sessionID }: { sessionID: string; key: string }) => {
            entries.delete(sessionID);
            removed.push(sessionID);
          },
          list: async () => [],
        },
      },
    },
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
    rmSync(dir, { recursive: true, force: true });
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

function seedUsageCache(stateDir: string, opts: { weeklyPercent: number; resetsAtMs: number; ageMs: number }): void {
  mkdirSync(stateDir, { recursive: true });
  const fetchedAtMs = Date.now() - opts.ageMs;
  const entry = {
    identity: {
      endpointUrl: "https://opencode.ai/inference/go/v1/usage",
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

describe("plugin gate wiring (fake ctx)", () => {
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
    const drift = await setupFixture({ mode: "warn" }, "9.9.9");
    try {
      assert.equal(drift.hooks.length, 0);
      const out = await drift.tools.get("modeltally_status")?.execute({}, {});
      const parsed = JSON.parse(out?.content ?? "{}") as Record<string, unknown>;
      assert.match(String(parsed["inertReason"]), /unsupported host version/);
    } finally {
      drift.cleanup();
    }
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

  test("recovery removes the entry; provider switch exit removes it too", async () => {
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
      // Warn again, then recover quota (drop cache to force refetch).
      await scoped.cb(fakeEvent());
      assert.ok(fx.entries.has("ses_fixture"));
      fx.percent = 10;
      seedUsageCache(fx.stateDir, { weeklyPercent: 10, resetsAtMs: Date.now() + 3_600_000, ageMs: 1000 });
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
        });
      }
    });
    opened.database.close();
    const fx = await setupFixture({ mode: "observe" }, "2.5.1", { dbPath: sidecarPath });
    try {
      fx.percent = 97;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      const fetchCallsBeforeStatus = fx.fetchCalls;
      const out = await fx.tools.get("modeltally_status")?.execute({}, {});
      assert.equal(fx.fetchCalls, fetchCallsBeforeStatus, "status tool must not fetch");
      const parsed = JSON.parse(out?.content ?? "{}") as {
        quota: Record<string, unknown>;
        journalSummary: Record<string, unknown>;
        recommend: Record<string, unknown>;
      };
      assert.equal(parsed.quota["decision"], "block");
      assert.equal(parsed.quota["action"], "observe");
      assert.equal(parsed.journalSummary["total"], 1);
      const groups = parsed.recommend["groups"] as Array<Record<string, unknown>>;
      assert.equal(groups.length, 1);
      assert.equal(groups[0]?.["status"], "advise");
      // bigint rate must be serialised as a string, never throw.
      assert.equal(typeof groups[0]?.["successRatePercentScaled"], "string");
    } finally {
      fx.cleanup();
      rmSync(sidecarDir, { recursive: true, force: true });
    }
  });

  test("journal write failure never breaks the hook", async () => {
    const blockerDir = mkdtempSync(join(tmpdir(), "modeltally-plugin-block-"));
    const blocker = join(blockerDir, "blocker-file");
    writeFileSync(blocker, "x", "utf8");
    const fx = await setupFixture({ mode: "warn", stateDir: join(blocker, "state") });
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

  test("hung fetch falls back to stale cache within budget; next call retries", async () => {
    const fx = await setupFixture({ mode: "warn", hookBudgetMs: 100, usageTtlSeconds: 10 });
    try {
      seedUsageCache(fx.stateDir, { weeklyPercent: 90, resetsAtMs: Date.now() + 3_600_000, ageMs: 60_000 });
      fx.hangFetch = true;
      const scoped = fx.hooks.find((h) => h.opts?.["providerID"] === "opencode-go");
      assert.ok(scoped);
      await scoped.cb(fakeEvent());
      assert.match(fx.entries.get("ses_fixture") ?? "", /quota warning/);
      assert.ok(fx.fetchCalls >= 1);
      fx.hangFetch = false;
      fx.percent = 10;
      rmSync(join(fx.stateDir, "usage-cache.json"), { force: true });
      await scoped.cb(fakeEvent());
      assert.equal(fx.entries.has("ses_fixture"), false);
    } finally {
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
    const fx = await setupFixture({ mode: "warn" }, "2.5.1", { dbPath: sidecarPath });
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
