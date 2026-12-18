import { createHash, randomBytes } from "node:crypto";
import {
  recoverInterruptedAttempts, runObserverCycle,
  type ObserverLeasePort, type ObserverOperation, type ObserverWritePort,
} from "./observer.js";
import type { StorageTransaction } from "../storage/port.js";

export interface ObserverRuntimeTransaction {
  readonly tx: StorageTransaction;
  readonly lease: ObserverLeasePort;
  readonly writer: ObserverWritePort;
  isCommitted(attemptId: string): boolean;
  hasOpenClientLaunch(launchId: string): boolean;
}
export interface ObserverRuntimePort {
  transaction<T>(work: (context: ObserverRuntimeTransaction) => T): T;
}
export interface ObserverRuntime {
  launch(input: unknown): Promise<{ ok: boolean; reason?: string }>;
  heartbeat(input: unknown): Promise<{ ok: boolean; reason?: string }>;
  close(input: unknown): Promise<{ ok: boolean; reason?: string }>;
}
const TTL = 180_000;

/** The core owns validation, idempotency, transaction scope and fencing. */
export function createObserverRuntime(port: ObserverRuntimePort): ObserverRuntime {
  const owner = randomBytes(16).toString("hex");
  try {
    port.transaction(({ tx, lease }) => recoverInterruptedAttempts({ tx, lease, owner, nowMs: Date.now(), ttlMs: TTL }));
  } catch { /* observer is independent of gate */ }
  async function handle(type: "launch" | "heartbeat" | "close", raw: unknown): Promise<{ ok: boolean; reason?: string }> {
    try {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false };
      // Accept the RPC wire wrapper (`{input: {...}}`) and the bare payload,
      // however many wrappers the host adds: only `input` is ever unwrapped.
      let r = raw as Record<string, unknown>;
      while (Object.keys(r).length === 1 && r["input"] !== null && typeof r["input"] === "object" && !Array.isArray(r["input"])) {
        r = r["input"] as Record<string, unknown>;
      }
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
        ? { type, attemptId, launch: { launchId, runId: r["runId"] as string, source: "client", anchor: "window", atMs: at } }
        : type === "heartbeat" ? { type, attemptId, launchId, atMs: at }
          : { type, attemptId, launchId, atMs: at, state: "closed" };
      return port.transaction(({ tx, lease, writer, isCommitted, hasOpenClientLaunch }) => {
        if (isCommitted(attemptId)) return { ok: true };
        if (type !== "launch" && !hasOpenClientLaunch(launchId)) return { ok: false, reason: "uncovered" };
        const result = runObserverCycle({ tx, lease, writer, owner, nowMs: Date.now(), ttlMs: TTL, operations: [op] });
        if (result.status !== "ok" || result.failed !== 0 || result.committed !== 1) throw new Error("observer cycle failed");
        return { ok: true };
      });
    } catch { return { ok: false }; }
  }
  return { launch: (raw) => handle("launch", raw), heartbeat: (raw) => handle("heartbeat", raw), close: (raw) => handle("close", raw) };
}
