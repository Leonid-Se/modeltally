import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { Rpc } from "@opencode/plugin/rpc";
import { openSidecar } from "../../../src/adapters/sidecar/sidecar.js";
import { recoverInterruptedAttempts, runObserverCycle, type ObserverLeasePort, type ObserverOperation } from "../../../src/core/observer.js";

const input = { type: "object" } as const;
const output = { type: "object" } as const;
export const ObserverRpc = Rpc.define({
  id: "modeltally-observer",
  methods: {
    launch: { input, output },
    heartbeat: { input, output },
    close: { input, output },
  },
  events: {},
});

const TTL = 180_000;

/** IDs are opaque and narrowly formatted; arbitrary text never reaches storage. */
export function createObserverHandlers(path: string) {
  const owner = randomBytes(16).toString("hex");
  function withStore<T>(work: (opened: ReturnType<typeof openSidecar>) => T): T {
    if (!existsSync(path)) throw new Error("observer sidecar unavailable");
    const opened = openSidecar(path, { create: false });
    try { return work(opened); } finally { opened.database.close(); }
  }
  function leaseFor(opened: ReturnType<typeof openSidecar>): ObserverLeasePort {
    return {
      acquireOrRenew: (tx, args) => opened.store.observerLease(tx, args),
      commitAttempt: (tx, args) => opened.store.observerCommitAttempt(tx, args),
      interruptedAttempts: (tx, before) => opened.store.observerInterruptedAttempts(tx, before).slice(0, 100),
    };
  }
  function recover() {
    try {
      withStore((opened) => opened.database.transaction((tx) => recoverInterruptedAttempts({
        tx, lease: leaseFor(opened), owner, nowMs: Date.now(), ttlMs: TTL,
      })));
    } catch { /* observer is independent of the gate */ }
  }
  async function handle(type: "launch" | "heartbeat" | "close", raw: unknown): Promise<{ ok: boolean; reason?: string }> {
    try {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
      const r = raw as Record<string, unknown>;
      const keys = type === "launch" ? ["runId", "launchId", "anchor", "atMs"] : ["launchId", "atMs"];
      if (Object.keys(r).some((key) => !keys.includes(key))) return { ok: false };
      if (typeof r["launchId"] !== "string" || !/^[a-f0-9]{32}$/.test(r["launchId"])) return { ok: false };
      if (type === "launch" && (typeof r["runId"] !== "string" || !/^[a-f0-9]{32}$/.test(r["runId"]) || r["anchor"] !== "window")) {
        return { ok: false, reason: "uncovered" };
      }
      const at = r["atMs"];
      if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 || Math.abs(Date.now() - at) > 300_000) return { ok: false };
      const launchId = r["launchId"];
      const attemptId = createHash("sha256").update(JSON.stringify([type, launchId, at, r["runId"] ?? ""])).digest("hex");
      const op: ObserverOperation = type === "launch"
        ? {
            type, attemptId,
            launch: {
              launchId, runId: r["runId"] as string, source: "client",
              anchor: "window", atMs: at,
            },
          }
        : type === "heartbeat" ? { type, attemptId, launchId, atMs: at }
          : { type, attemptId, launchId, atMs: at, state: "closed" };
      return withStore((opened) => opened.database.transaction((tx) => {
        const previous = opened.store.getMetaValue(tx, `observer_attempt:${attemptId}`);
        if (previous !== undefined && (JSON.parse(previous) as { state?: string }).state === "committed") return { ok: true };
        if (type !== "launch") {
          const row = tx.queryOne("SELECT id FROM launch WHERE id = ? AND source = 'client' AND closed_at IS NULL", [launchId], (x) => x);
          if (row === undefined) return { ok: false, reason: "uncovered" };
        }
        const result = runObserverCycle({ tx, lease: leaseFor(opened), writer: opened.store, owner, nowMs: Date.now(), ttlMs: TTL, operations: [op] });
        if (result.status !== "ok" || result.failed !== 0 || result.committed !== 1) throw new Error("observer cycle failed");
        return { ok: true };
      }));
    } catch { return { ok: false }; }
  }
  return { recover, launch: (raw: unknown) => handle("launch", raw), heartbeat: (raw: unknown) => handle("heartbeat", raw), close: (raw: unknown) => handle("close", raw) };
}
