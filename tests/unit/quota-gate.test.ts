import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  GO_QUOTA_POLICY,
  evaluateUsageGate,
  gateActionFor,
  gateEvaluationRecord,
  getGateSnapshot,
  replayWouldDecisions,
  summarizeGateEvaluations,
  type CacheIdentity,
  type GateEvaluationRecord,
  type UsageCacheEntry,
  type UsageCachePort,
  type UsageFetcherPort,
} from "../../src/core/quota-gate.js";
import { flooredPercentOf, type ProviderUsageSnapshot } from "../../src/core/reconcile.js";
import { GoUsageError } from "../../src/adapters/usage/go-usage.js";

const NOW = 1_700_000_000_000;
const TTL = 300_000;
const thresholds = { warnRemainingPercent: 20, blockRemainingPercent: 5 };

function snap(
  windows: ProviderUsageSnapshot["windows"],
  capturedAtMs = NOW,
): ProviderUsageSnapshot {
  return { capturedAtMs, windows };
}

function win(key: string, percent: number, resetsAtMs: number = NOW + 3_600_000) {
  return { key, status: "ok", percent, resetsAtMs };
}

function evaluate(snapshot: ProviderUsageSnapshot | undefined, nowMs = NOW, staleAgeMs?: number) {
  return evaluateUsageGate({
    ...(snapshot !== undefined ? { snapshot } : {}),
    nowMs,
    thresholds,
    policy: GO_QUOTA_POLICY,
    ttlMs: TTL,
    ...(staleAgeMs !== undefined ? { staleAgeMs } : {}),
  });
}

describe("flooredPercentOf", () => {
  test("integer percent carries [lower, upper) interval and remaining bound", () => {
    const f = flooredPercentOf(30);
    assert.equal(f.lowerScaled, 30_000_000n);
    assert.equal(f.upperExclusiveScaled, 31_000_000n);
    assert.equal(f.remainingBoundScaled, 70_000_000n);
  });

  test("non-integer percent degenerates to a point interval", () => {
    const f = flooredPercentOf(30.5);
    assert.equal(f.lowerScaled, 30_500_000n);
    assert.equal(f.upperExclusiveScaled, 30_500_000n);
    assert.equal(f.remainingBoundScaled, 69_500_000n);
  });

  test("100% leaves a zero remaining bound", () => {
    assert.equal(flooredPercentOf(100).remainingBoundScaled, 0n);
    assert.equal(flooredPercentOf(0).remainingBoundScaled, 100_000_000n);
  });
});

describe("evaluateUsageGate decision table", () => {
  test("within thresholds allows silently with tightest window named", () => {
    const ev = evaluate(snap([win("rolling", 10), win("weekly", 20), win("monthly", 30)]));
    assert.equal(ev.decision, "allow");
    assert.equal(ev.reason, "within_thresholds");
    assert.equal(ev.tightestWindow, "monthly");
    assert.equal(ev.partialBlind, false);
    assert.equal(ev.remainingBoundsByWindow["monthly"], 70_000_000n);
  });

  test("warn band triggers at bound <= warn threshold", () => {
    const ev = evaluate(snap([win("rolling", 85), win("weekly", 10)]));
    assert.equal(ev.decision, "warn");
    assert.equal(ev.reason, "warn_threshold");
    assert.equal(ev.tightestWindow, "rolling");
  });

  test("block triggers at bound <= block threshold on any window", () => {
    const ev = evaluate(snap([win("rolling", 10), win("weekly", 96)]));
    assert.equal(ev.decision, "block");
    assert.equal(ev.reason, "block_threshold");
  });

  test("just above block bound does not block (floored semantics)", () => {
    const ev = evaluate(snap([win("rolling", 94.9), win("weekly", 10)]));
    assert.equal(ev.decision, "warn");
    assert.equal(ev.remainingBoundsByWindow["rolling"], 5_100_000n);
  });

  test("less than one scaled unit above the threshold still does not block", () => {
    const ev = evaluate(snap([win("rolling", 94.9999996), win("weekly", 10)]));
    assert.equal(ev.decision, "warn");
    assert.equal(ev.remainingBoundsByWindow["rolling"], 5_000_001n);
    assert.equal(evaluate(snap([win("rolling", 95), win("weekly", 10)])).decision, "block");
  });

  test("invalid thresholds throw a clear error even without quota data", () => {
    for (const [warnRemainingPercent, blockRemainingPercent] of [
      [0, 0], [-1, 0], [101, 5], [NaN, 5], [Infinity, 5],
      [20, -1], [20, 20], [20, 21], [20, NaN], [20, Infinity],
    ]) {
      assert.throws(() => evaluateUsageGate({
        nowMs: NOW, policy: GO_QUOTA_POLICY, ttlMs: TTL,
        thresholds: { warnRemainingPercent: warnRemainingPercent!, blockRemainingPercent: blockRemainingPercent! },
      }), /quota thresholds/);
    }
  });

  test("missing optional monthly is absent, never blind", () => {
    const ev = evaluate(snap([win("rolling", 10), win("weekly", 20)]));
    assert.equal(ev.windowStates["monthly"], "absent");
    assert.equal(ev.partialBlind, false);
    assert.equal(ev.decision, "allow");
  });

  test("missing required weekly is blind and labelled partial_blind", () => {
    const ev = evaluate(snap([win("rolling", 10), win("monthly", 20)]));
    assert.equal(ev.windowStates["weekly"], "blind");
    assert.equal(ev.partialBlind, true);
    assert.equal(ev.decision, "allow");
    assert.equal(ev.reason, "partial_blind");
  });

  test("known-low on one window blocks even when another required window is blind", () => {
    const ev = evaluate(snap([win("rolling", 97), win("monthly", 10)]));
    assert.equal(ev.decision, "block");
    assert.equal(ev.partialBlind, true);
  });

  test("expired reset makes a required window blind", () => {
    const ev = evaluate(snap([win("rolling", 10), win("weekly", 10, NOW - 1)]));
    assert.equal(ev.windowStates["weekly"], "blind");
    assert.equal(ev.partialBlind, true);
    assert.equal(ev.decision, "allow");
  });

  test("reset at or before capture is blind (inconsistent snapshot)", () => {
    const ev = evaluate(
      snap([win("rolling", 10, NOW - 5000), win("weekly", 10)], NOW),
    );
    assert.equal(ev.windowStates["rolling"], "blind");
  });

  test("window without resetsAt is usable only while fresh", () => {
    const noReset = (key: string, percent: number) => ({ key, status: "ok", percent });
    const fresh = evaluate(
      snap([noReset("rolling", 90), noReset("weekly", 10)], NOW - 1000),
      NOW,
    );
    assert.equal(fresh.windowStates["rolling"], "fresh_no_reset");
    assert.equal(fresh.decision, "warn");
    const stale = evaluate(
      snap([noReset("rolling", 90), noReset("weekly", 10)], NOW - TTL - 1),
      NOW,
    );
    assert.equal(stale.windowStates["rolling"], "blind");
    assert.equal(stale.partialBlind, true);
    assert.equal(stale.decision, "allow");
    // Both required windows blind => no usable evidence at all.
    assert.equal(stale.reason, "quota_unknown");
  });

  test("invalid percent in snapshot is blind for required windows", () => {
    const ev = evaluate(snap([win("rolling", 101), win("weekly", 10)]));
    assert.equal(ev.windowStates["rolling"], "blind");
    assert.equal(ev.partialBlind, true);
  });

  test("extra payload windows are unhandled, never gated on", () => {
    const ev = evaluate(snap([win("rolling", 10), win("weekly", 20), win("yearly", 99)]));
    assert.deepEqual(ev.unhandledWindows, ["yearly"]);
    assert.equal(ev.decision, "allow");
    assert.equal(ev.remainingBoundsByWindow["yearly"], undefined);
  });

  test("a known quota window which this spend does not consume cannot block or cause blindness", () => {
    const policy = { ...GO_QUOTA_POLICY, spendWindows: ["rolling"] };
    const reset = win("weekly", 99);
    for (const windows of [[win("rolling", 10), reset], [win("rolling", 10)]]) {
      const evaluation = evaluateUsageGate({ snapshot: snap(windows), nowMs: NOW, thresholds, policy, ttlMs: TTL });
      assert.equal(evaluation.decision, "allow");
      assert.equal(evaluation.partialBlind, false);
      assert.deepEqual(evaluation.unhandledWindows, []);
    }
  });

  test("no snapshot is quota_unknown with allow decision", () => {
    const ev = evaluate(undefined);
    assert.equal(ev.decision, "allow");
    assert.equal(ev.reason, "quota_unknown");
    assert.equal(ev.partialBlind, false);
  });

  test("all windows blind/unknown is quota_unknown, still flagged partialBlind", () => {
    const ev = evaluate(snap([win("rolling", 101)]));
    assert.equal(ev.decision, "allow");
    assert.equal(ev.reason, "quota_unknown");
    assert.equal(ev.partialBlind, true);
    assert.deepEqual(ev.remainingBoundsByWindow, {});
  });

  test("stale snapshot with valid resets stays usable and carries stale age", () => {
    const ev = evaluate(snap([win("rolling", 90), win("weekly", 10)]), NOW, 600_000);
    assert.equal(ev.windowStates["rolling"], "usable");
    assert.equal(ev.staleAgeMs, 600_000);
    assert.equal(ev.decision, "warn");
  });
});

describe("gateActionFor mode mapping", () => {
  const blockEv = evaluate(snap([win("rolling", 99), win("weekly", 10)]));
  const warnEv = evaluate(snap([win("rolling", 85), win("weekly", 10)]));
  const allowEv = evaluate(snap([win("rolling", 10), win("weekly", 10)]));

  test("warn mode downgrades block to warn, observe suppresses all", () => {
    assert.equal(gateActionFor("warn", blockEv), "warn");
    assert.equal(gateActionFor("block", blockEv), "block");
    assert.equal(gateActionFor("warn", warnEv), "warn");
    assert.equal(gateActionFor("block", allowEv), "allow");
    assert.equal(gateActionFor("observe", blockEv), "observe");
    assert.equal(gateActionFor("off", blockEv), "allow");
  });
});

const identity: CacheIdentity = {
  endpointUrl: "https://opencode.ai/inference/go/v1/usage",
  endpointFingerprint: "879160450bc0ee51",
  keySource: "env:MODELTALLY_GO_API_KEY",
};

class FakeCache implements UsageCachePort {
  entry: UsageCacheEntry | undefined;
  saves: UsageCacheEntry[] = [];
  failLoad = false;
  failSave = false;
  constructor(entry?: UsageCacheEntry) {
    this.entry = entry;
  }
  async load(): Promise<UsageCacheEntry | undefined> {
    if (this.failLoad) throw new Error("io");
    return this.entry;
  }
  async save(entry: UsageCacheEntry): Promise<void> {
    if (this.failSave) throw new Error("io");
    this.saves.push(entry);
    this.entry = entry;
  }
}

function fakeFetcher(result: ProviderUsageSnapshot | Error) {
  const state = { calls: 0 };
  const fetcher: UsageFetcherPort = {
    async fetch() {
      state.calls += 1;
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { fetcher, state };
}

const baseInput = {
  identity,
  ttlMs: TTL,
  hardStaleMs: 3_600_000,
  negativeCacheMs: 60_000,
};

describe("getGateSnapshot", () => {
  test("fresh cache hit performs no fetch", async () => {
    const cached = snap([win("rolling", 10), win("weekly", 20)], NOW - 1000);
    const cache = new FakeCache({
      identity,
      snapshot: cached,
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + TTL,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 99), win("weekly", 99)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 0);
    assert.equal(out.snapshot?.windows[0]?.percent, 10);
    assert.equal(out.staleAgeMs, 0);
  });

  test("TTL miss fetches and saves identity-bound entry", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 10), win("weekly", 20)]),
      fetchedAtMs: NOW - TTL - 1,
      expiresAtMs: NOW - 1,
    });
    const fresh = snap([win("rolling", 42), win("weekly", 20)]);
    const { fetcher, state } = fakeFetcher(fresh);
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 42);
    assert.equal(cache.saves.length, 1);
    assert.deepEqual(cache.saves[0]?.identity, identity);
    assert.equal(cache.saves[0]?.fetchedAtMs, NOW);
    assert.equal(cache.saves[0]?.expiresAtMs, NOW + TTL);
  });

  test("identity mismatch discards cache and refetches", async () => {
    const cache = new FakeCache({
      identity: { ...identity, keySource: "env:OTHER_KEY" },
      snapshot: snap([win("rolling", 10), win("weekly", 20)]),
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + TTL,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 55), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 55);
  });

  test("fetch failure serves stale within hard limit, labelled", async () => {
    const cached = snap([win("rolling", 10), win("weekly", 20)], NOW - TTL - 5000);
    const cache = new FakeCache({
      identity,
      snapshot: cached,
      fetchedAtMs: NOW - TTL - 5000,
      expiresAtMs: NOW - 5000,
    });
    const { fetcher } = fakeFetcher(new GoUsageError("go usage: rate limited (429) — retry after a short wait", "rate_limited"));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(out.snapshot?.windows[0]?.percent, 10);
    assert.equal(out.errorKind, "rate_limited");
    assert.ok((out.staleAgeMs ?? 0) > TTL);
    // Negative entry preserves snapshot + structured kind.
    assert.equal(cache.saves[0]?.lastError?.kind, "rate_limited");
    assert.equal(cache.saves[0]?.snapshot?.windows[0]?.percent, 10);
  });

  test("fetch failure past hard staleness yields errorKind only", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 10), win("weekly", 20)]),
      fetchedAtMs: NOW - 3_600_001,
      expiresAtMs: NOW - 3_000_000,
    });
    const { fetcher } = fakeFetcher(new Error("boom"));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(out.snapshot, undefined);
    assert.equal(out.errorKind, "fetch_failed");
  });

  test("negative cache suppresses refetch within its window", async () => {
    const cache = new FakeCache({
      identity,
      lastError: { kind: "unauthorized", atMs: NOW - 1000 },
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 1), win("weekly", 1)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 0);
    assert.equal(out.errorKind, "unauthorized");
    assert.equal(out.snapshot, undefined);
  });

  test("future-dated cache entry is discarded (clock guard)", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 10), win("weekly", 20)]),
      fetchedAtMs: NOW + 120_000,
      expiresAtMs: NOW + 420_000,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 33), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 33);
  });

  test("malformed cached snapshot is discarded and refetched", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: { capturedAtMs: NOW, windows: [{ key: "rolling", status: "ok", percent: 777 }] },
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + TTL,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 44), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 44);
  });

  test("invalid identity, timestamps and non-object windows are discarded before fetch", async () => {
    const snapshot = snap([win("rolling", 10)]);
    const valid = { identity, snapshot, fetchedAtMs: NOW };
    for (const invalid of [
      null,
      { ...valid, identity: null },
      { ...valid, identity: { ...identity, sourceDbPath: 123 } },
      { ...valid, fetchedAtMs: Number.NaN },
      { ...valid, expiresAtMs: Number.POSITIVE_INFINITY },
      { ...valid, fetchedAtMs: NOW - 1 },
      { ...valid, snapshot: { ...snapshot, capturedAtMs: NOW + 120_000 } },
      { ...valid, snapshot: { ...snapshot, windows: [null] } },
      { ...valid, snapshot: { ...snapshot, windows: [win("rolling", 10, 9e15)] } },
    ]) {
      const cache = new FakeCache(invalid as UsageCacheEntry);
      const { fetcher, state } = fakeFetcher(snapshot);
      assert.equal((await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW })).snapshot, snapshot);
      assert.equal(state.calls, 1, JSON.stringify(invalid));
      assert.deepEqual(cache.entry?.snapshot, snapshot);
    }
  });

  test("fresh snapshots must use the exact clock reading supplied to the fetcher", async () => {
    for (const capture of [NOW - 1, NOW + 1, NOW + 120_000]) {
      const cache = new FakeCache();
      const { fetcher } = fakeFetcher(snap([win("rolling", 99)], capture));
      const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
      assert.deepEqual(out, { errorKind: "invalid_payload" });
      assert.deepEqual(cache.entry?.lastError, { kind: "invalid_payload", atMs: NOW });
    }
  });

  test("cache save failure never discards a valid fetch", async () => {
    const cache = new FakeCache();
    cache.failSave = true;
    const { fetcher } = fakeFetcher(snap([win("rolling", 66), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(out.snapshot?.windows[0]?.percent, 66);
  });

  test("cache load failure falls through to fetch", async () => {
    const cache = new FakeCache();
    cache.failLoad = true;
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 77), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 77);
  });

  test("monotonic save: newer stored entry is not clobbered by older fetch", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 10), win("weekly", 20)], NOW + 30_000),
      fetchedAtMs: NOW + 30_000,
      expiresAtMs: NOW - 1,
    });
    const { fetcher } = fakeFetcher(snap([win("rolling", 88), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(out.snapshot?.windows[0]?.percent, 88);
    assert.equal(cache.saves.length, 0);
  });

  test("concurrent late older fetch cannot overwrite a newer stored observation", async () => {
    let stored: UsageCacheEntry | undefined;
    const cache: UsageCachePort = {
      async load() { return stored; },
      async save(e) { stored = e; },
    };
    let release: ((v: ProviderUsageSnapshot) => void) | undefined;
    const slowPromise = new Promise<ProviderUsageSnapshot>((res) => { release = res; });
    const slowFetcher: UsageFetcherPort = { fetch: () => slowPromise };
    const slowCall = getGateSnapshot({ ...baseInput, cache, fetcher: slowFetcher, nowMs: NOW });
    const fast = await getGateSnapshot({
      ...baseInput, cache, nowMs: NOW + 5000,
      fetcher: { fetch: async ({ nowMs }) => snap([win("rolling", 10), win("weekly", 10)], nowMs) },
    });
    assert.equal(fast.snapshot?.windows[0]?.percent, 10);
    release?.(snap([win("rolling", 90), win("weekly", 10)]));
    await slowCall;
    assert.equal(stored?.snapshot?.windows[0]?.percent, 10);
  });

  test("window reset during TTL forces refetch instead of serving fresh", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 50, NOW - 500), win("weekly", 10)]),
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + 299_000,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 1), win("weekly", 10)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 1);
  });

  test("future expiresAtMs cannot bypass hard staleness", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 10), win("weekly", 20)]),
      fetchedAtMs: NOW - 7_200_000,
      expiresAtMs: NOW + 3_600_000,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 2), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 2);
  });

  test("empty-window cached snapshot is discarded and refetched", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: { capturedAtMs: NOW, windows: [] },
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + TTL,
    });
    const { fetcher, state } = fakeFetcher(snap([win("rolling", 3), win("weekly", 20)]));
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW });
    assert.equal(state.calls, 1);
    assert.equal(out.snapshot?.windows[0]?.percent, 3);
  });

  test("passes the caller's signal through and falls back on abort", async () => {
    const cache = new FakeCache({
      identity,
      snapshot: snap([win("rolling", 10), win("weekly", 20)], NOW - TTL - 5000),
      fetchedAtMs: NOW - TTL - 5000,
      expiresAtMs: NOW - 5000,
    });
    const controller = new AbortController();
    const fetcher: UsageFetcherPort = {
      fetch: async ({ signal }) => {
        assert.equal(signal, controller.signal);
        controller.abort();
        signal?.throwIfAborted();
        return snap([win("rolling", 99)]);
      },
    };
    const out = await getGateSnapshot({ ...baseInput, cache, fetcher, nowMs: NOW, signal: controller.signal });
    assert.equal(out.snapshot?.windows[0]?.percent, 10);
    assert.equal(out.errorKind, "timeout");
    assert.ok((out.staleAgeMs ?? 0) > TTL);
  });

  test("identity matrix: endpoint, label and negative-entry mismatches refetch", async () => {
    const freshSnap = snap([win("rolling", 7), win("weekly", 20)]);
    const endpointCache = new FakeCache({
      identity: { ...identity, endpointUrl: "https://other.example/usage" },
      snapshot: snap([win("rolling", 99), win("weekly", 20)]),
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + TTL,
    });
    const a = fakeFetcher(freshSnap);
    const outA = await getGateSnapshot({ ...baseInput, cache: endpointCache, fetcher: a.fetcher, nowMs: NOW });
    assert.equal(a.state.calls, 1);
    assert.equal(outA.snapshot?.windows[0]?.percent, 7);

    const labelCache = new FakeCache({
      identity: { ...identity, credentialLabel: "Work" },
      snapshot: snap([win("rolling", 99), win("weekly", 20)]),
      fetchedAtMs: NOW - 1000,
      expiresAtMs: NOW + TTL,
    });
    const b = fakeFetcher(freshSnap);
    await getGateSnapshot({ ...baseInput, cache: labelCache, fetcher: b.fetcher, nowMs: NOW });
    assert.equal(b.state.calls, 1);

    const negativeCache = new FakeCache({
      identity: { ...identity, endpointUrl: "https://other.example/usage" },
      lastError: { kind: "unauthorized", atMs: NOW - 1000 },
    });
    const c = fakeFetcher(freshSnap);
    const outC = await getGateSnapshot({ ...baseInput, cache: negativeCache, fetcher: c.fetcher, nowMs: NOW });
    assert.equal(c.state.calls, 1);
    assert.equal(outC.snapshot?.windows[0]?.percent, 7);
  });
});

describe("gate evaluation journal", () => {
  const ev = evaluate(snap([win("rolling", 96), win("weekly", 90)]));
  const record = gateEvaluationRecord({
    evaluation: ev,
    mode: "observe",
    providerId: "opencode-go",
    modelId: "muse-ember-1.1-free",
    atMs: NOW,
    thresholds,
  });

  test("record shape is exactly the design field set (no duplicating fields)", () => {
    assert.deepEqual(
      Object.keys(record).sort(),
      ["atMs", "decision", "mode", "modelId", "partialBlind", "providerId", "reason", "thresholds", "v", "windows"].sort(),
    );
    assert.equal(record.v, 1);
    assert.equal(record.decision, "block");
    assert.deepEqual(record.windows.map((w) => w.key).sort(), ["monthly", "rolling", "weekly"]);
    for (const w of record.windows) {
      assert.deepEqual(Object.keys(w).sort(), w.remainingBoundScaled !== undefined ? ["key", "remainingBoundScaled", "state"] : ["key", "state"]);
    }
    const serialized = JSON.stringify(record);
    assert.equal(serialized.includes("session"), false);
    assert.equal(serialized.includes("resetsAt"), false);
    assert.equal(serialized.includes("percent\""), false);
  });

  test("journal records the mode's actual decision (warn downgrades hypothetical block)", () => {
    const base = {
      evaluation: ev,
      providerId: "opencode-go",
      modelId: "muse-ember-1.1-free",
      atMs: NOW,
      thresholds,
    };
    assert.equal(gateEvaluationRecord({ ...base, mode: "observe" }).decision, "block");
    assert.equal(gateEvaluationRecord({ ...base, mode: "warn" }).decision, "warn");
    assert.equal(gateEvaluationRecord({ ...base, mode: "block" }).decision, "block");
  });

  test("summarizer counts modes, minima, blind and stale shares", () => {
    const records: GateEvaluationRecord[] = [
      record,
      gateEvaluationRecord({
        evaluation: evaluate(undefined),
        mode: "block",
        providerId: "opencode-go",
        modelId: "muse-ember-1.1-free",
        atMs: NOW + 1000,
        thresholds,
      }),
      gateEvaluationRecord({
        evaluation: evaluate(snap([win("rolling", 10)]), NOW, 900_000),
        mode: "warn",
        providerId: "opencode-go",
        modelId: "other-model",
        atMs: NOW + 2000,
        thresholds,
      }),
    ];
    const summary = summarizeGateEvaluations(records);
    assert.equal(summary.total, 3);
    assert.equal(summary.byModeDecision["observe:block"], 1);
    assert.equal(summary.byModeDecision["block:allow"], 1);
    assert.equal(summary.byReason["quota_unknown"], 1);
    assert.equal(summary.unknownShare, 1 / 3);
    assert.equal(summary.blindShare, 1 / 3);
    assert.equal(summary.staleShare, 1 / 3);
    assert.equal(summary.firstAtMs, NOW);
    assert.equal(summary.lastAtMs, NOW + 2000);
    assert.equal(summary.perModel.find((m) => m.modelId === "muse-ember-1.1-free")?.blockDecisions, 1);
  });

  test("replay reapplies alternative thresholds to stored bounds only", () => {
    const records = [record];
    assert.deepEqual(replayWouldDecisions(records, thresholds), { allow: 0, warn: 0, block: 1 });
    assert.deepEqual(
      replayWouldDecisions(records, { warnRemainingPercent: 2, blockRemainingPercent: 1 }),
      { allow: 1, warn: 0, block: 0 },
    );
    assert.deepEqual(summarizeGateEvaluations([]).total, 0);
  });
});
