// Pill diagnostics: executes the Psychoscript GUI window half
// (packages/opencode-plugin/gui/init.js) against a fake host context
// and reports what the composer pill would show. No real sidecar, no
// network, no database access. Run with `npm run diagnose:pill`.
//
// This is the reusable diagnostic element for "the pill does not
// show": it separates (1) manifest/source presence, (2) GUI half
// evaluation, (3) hiding until a source answers (D3), (4) label/rows
// formatting, (5) observer opt-in.
//
// To see what the pill shows for the LIVE host state, without the
// owner's eyes: POST /api/rpc/modeltally-indicator/getIndicator with
// {"input":{}} (Basic auth opencode:<password from
// ~/.config/opencode/service.json>), save the {"output":…} answer, then
//   node scripts/diagnose-pill.mjs --state <file>
// It renders the real GUI half against that state and prints the view.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const packageDir = join(process.cwd(), "packages", "opencode-plugin");
const manifestPath = join(packageDir, "gui", "plugin.toml");
const initPath = join(packageDir, "gui", "init.js");

function makeSignal() {
  let version = 0;
  return { Fire: () => { version++; }, Version: () => version };
}

function loadGui(options) {
  const source = readFileSync(initPath, "utf8");
  const pills = [];
  const calls = [];
  const delays = [];
  let setup;
  const pluginModule = {
    defineWindow: (fn) => {
      setup = fn;
      return { setup: fn };
    },
  };
  const ctx = {
    options: options.pluginOptions ?? {},
    GetService: () => ({
      RpcAsync: async (rpcId, method, payload) => {
        calls.push({ rpcId, method, payload });
        const json = options.rpc !== undefined ? await options.rpc(rpcId, method) : undefined;
        return json === undefined ? { ok: false } : { ok: true, json };
      },
    }),
    CreateSignal: makeSignal,
    Disposing: { Connect: () => {} },
    AddComposerPill: (spec) => { pills.push(spec); },
  };
  const moduleRecord = { exports: {} };
  const sandbox = {
    require: (id) => (id === "@opencode/plugin" ? pluginModule : {}),
    task: { delay: (seconds) => { delays.push(seconds); } },
    module: moduleRecord,
    exports: moduleRecord.exports,
    console,
  };
  vm.runInNewContext(source, sandbox, { filename: "gui/init.js" });
  assert.ok(setup, "gui/init.js did not export a window half");
  setup(ctx);
  return { pills, calls, delays };
}

const indicatorState = (windows) => ({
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
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// --state <file>: render the live indicator answer instead of fixtures.
const stateIndex = process.argv.indexOf("--state");
if (stateIndex >= 0) {
  const statePath = process.argv[stateIndex + 1];
  if (!statePath) throw new Error("--state needs a JSON file path");
  const raw = JSON.parse(readFileSync(statePath, "utf8"));
  const state = raw !== null && typeof raw === "object" && "output" in raw ? raw.output : raw;
  const gui = loadGui({ rpc: async () => state });
  await flush();
  process.stdout.write(`${JSON.stringify(gui.pills[0]?.show({}) ?? null, null, 2)}\n`);
  process.exit(0);
}

const report = { manifest: {}, gui: {}, failures: [] };
const check = (name, fn) => {
  try {
    fn();
  } catch (err) {
    report.failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

report.manifest.exists = existsSync(manifestPath) && existsSync(initPath);
if (!report.manifest.exists) {
  report.failures.push("manifest: gui/plugin.toml or gui/init.js is missing");
} else {
  const manifest = readFileSync(manifestPath, "utf8");
  report.manifest.id = /^id = "([^"]+)"/m.exec(manifest)?.[1];
  report.manifest.contract = /^contract = "([^"]+)"/m.exec(manifest)?.[1];
  report.manifest.capabilities = /^capabilities = \[(.*)\]/m.exec(manifest)?.[1];
  check("manifest id", () => assert.equal(report.manifest.id, "modeltally"));
  check("manifest declares server-write", () =>
    assert.match(String(report.manifest.capabilities), /server-write/));
}

const withData = loadGui({
  rpc: async () =>
    indicatorState([
      { key: "rolling", bound: "42300000" },
      { key: "weekly", bound: "9990000" },
      { key: "monthly", bound: "4000000" },
    ]),
});
const pill = withData.pills[0];
report.gui.pillRegistered = pill !== undefined;
report.gui.hiddenBeforeAnswer = pill?.show({}) ?? null;
await flush();
const shown = pill?.show({});
report.gui.label = shown?.label;
report.gui.rows = shown?.rows?.map((r) => ({ id: r.id, label: r.label, detail: r.detail }));
check("pill registered", () => assert.ok(pill));
check("visible with explicit unknown before a source answers", () =>
  assert.equal(report.gui.hiddenBeforeAnswer?.label, "quota ?"));
check("label shows 5h/w/m with monthly", () =>
  assert.equal(shown?.label, "5h ≤43% · w ≤10% · m ≤4% · observe"));
check("rows are 5h/w/m with reset date and time in the label", () => {
  const windowRows = (report.gui.rows ?? []).filter((r) => r.id !== "hint");
  assert.deepEqual(windowRows.map((r) => r.id), ["rolling", "weekly", "monthly"]);
  for (const row of windowRows) {
    assert.match(String(row.label), /^(5h|w |m ) · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.match(String(row.detail), /^≤\d+%$/);
  }
  assert.ok((report.gui.rows ?? []).some((r) => r.id === "hint"));
});

const failing = loadGui({ rpc: async () => { throw new Error("rpc down"); } });
await flush();
report.gui.hiddenOnRpcFailure = failing.pills[0]?.show({}) ?? null;
check("failed RPC shows explicit unknown", () =>
  assert.match(String(report.gui.hiddenOnRpcFailure?.label), /^quota (error|\?|http-\d+)$/));

const optIn = loadGui({
  pluginOptions: { observationEnabled: true },
  rpc: async (rpcId) => (rpcId === "modeltally-observer" ? { ok: true } : indicatorState([])),
});
await flush();
report.gui.observerCalls = optIn.calls.filter((c) => c.rpcId === "modeltally-observer").map((c) => c.method);
check("observer RPC runs only when opt-in", () =>
  assert.deepEqual(report.gui.observerCalls, ["launch"]));

const defaultOff = loadGui({ rpc: async () => indicatorState([]) });
await flush();
report.gui.observerCallsDefault = defaultOff.calls.filter((c) => c.rpcId === "modeltally-observer").length;
check("observer default off", () => assert.equal(report.gui.observerCallsDefault, 0));

report.ok = report.failures.length === 0;
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exitCode = 1;
