// Opt-in release observer (writer B, issue #20 Phase iv): a narrow,
// append-only typed contract between the plugin collector and the core.
// The plugin never gets SQL, meta, HMAC or the sidecar adapter; the
// core owns validation, redaction, limits, lease TTL, fencing and
// attempt states. Collection errors never change a gate decision or
// action. §4.4 stays closed: this writes observations only.

import type { StorageTransaction } from "../storage/port.js";
import { validateObservationProvenanceValue } from "./observations.js";

export type ObserverAttemptState =
  | "pending"
  | "in_progress"
  | "committed"
  | "interrupted"
  | "failed";

export interface ObserverLeasePort {
  /** Acquires or renews the per-sidecar lease. Returns the monotonic
   * fencing token, or undefined when another live owner holds it. */
  acquireOrRenew(
    tx: StorageTransaction,
    input: { readonly owner: string; readonly nowMs: number; readonly ttlMs: number },
  ): { readonly fence: number } | undefined;
  /** Publishes an attempt state; rejects a stale fence or expired lease. */
  commitAttempt(
    tx: StorageTransaction,
    input: {
      readonly attemptId: string;
      readonly fence: number;
      readonly nowMs: number;
      readonly state: ObserverAttemptState;
    },
  ): void;
  /** Attempt ids still marked in_progress with no commit. */
  interruptedAttempts(tx: StorageTransaction, olderThanMs: number): readonly string[];
}

export interface ObserverLaunch {
  readonly launchId: string;
  readonly runId: string;
  /** Launch authority: only a client-part setup or explicit launcher. */
  readonly source: "client" | "server";
  /** Where launch time came from; server setup is never a client launch. */
  readonly anchor: "window" | "launcher" | "server";
  readonly atMs: number;
}

export interface ObserverObservation {
  readonly observationId: string;
  readonly kind: string;
  readonly sourceKind: string;
  readonly sourceUrl: string;
  readonly observedAtMs: number;
  readonly httpStatus?: number;
  /** Durable provenance of stored bytes; never an authority. */
  readonly contentHash?: string;
  readonly status: "success" | "failed" | "partial" | "unavailable";
  readonly provenance?: Readonly<Record<string, string | number | boolean>>;
}

/** Structural allowlist only: exactly these event fields, nothing raw. */
export interface ObserverSessionEvent {
  readonly kind: "assistant" | "idle" | "model-switched";
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
  readonly completedAtMs?: number;
  readonly errorType?: string;
  readonly errorStatus?: number;
  readonly modelId?: string;
  readonly previousModelId?: string;
}

export type ObserverOperation =
  | { readonly type: "launch"; readonly attemptId: string; readonly launch: ObserverLaunch }
  | { readonly type: "heartbeat"; readonly attemptId: string; readonly launchId: string; readonly atMs: number }
  | { readonly type: "observation"; readonly attemptId: string; readonly observation: ObserverObservation }
  | { readonly type: "session-event"; readonly attemptId: string; readonly event: ObserverSessionEvent }
  | {
      readonly type: "close";
      readonly attemptId: string;
      readonly launchId: string;
      readonly atMs: number;
      readonly state: "closed" | "interrupted";
    };

/**
 * Append-only writer used by the observer cycle. Implementations MUST be
 * idempotent for a replayed operation (same launch/observation/event
 * identity): the committed-attempt marker can be lost after a durable
 * write, and recovery may replay it. `tests/integration/
 * observer-lifecycle.test.ts` exercises the replay of launch, heartbeat
 * and close.
 */
export interface ObserverWritePort {
  appendLaunch(tx: StorageTransaction, launch: ObserverLaunch): string;
  heartbeat(tx: StorageTransaction, launchId: string, atMs: number): void;
  appendObservation(tx: StorageTransaction, observation: ObserverObservation): string;
  appendSessionEvent(tx: StorageTransaction, event: ObserverSessionEvent): string;
  closeLaunch(
    tx: StorageTransaction,
    launchId: string,
    atMs: number,
    state: "closed" | "interrupted",
  ): void;
}

export interface ObserverCycleResult {
  readonly status: "ok" | "skipped";
  readonly reason?: "lease_held";
  readonly fence?: number;
  readonly committed: number;
  readonly failed: number;
}

const MAX_ID_LENGTH = 200;
const MAX_URL_LENGTH = 2048;
const SESSION_EVENT_KEYS = new Set([
  "kind", "timeCreatedMs", "timeUpdatedMs", "completedAtMs",
  "errorType", "errorStatus", "modelId", "previousModelId",
]);
const PROVENANCE_KEYS = new Set([
  "method", "httpDate", "etag", "lastModified", "redirects", "bytes",
  "clockQuality", "completenessSource", "sourceVersion", "requestDurationMs",
]);

function assertId(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new Error(`observer: invalid ${label}`);
  }
}

function assertTime(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`observer: invalid ${label}`);
}

/**
 * Safe recorded URL: https only, no userinfo, no query, no fragment,
 * bounded. A query can carry a token, so it is never persisted.
 */
function checkedUrl(raw: string): string {
  if (typeof raw !== "string" || raw.length > MAX_URL_LENGTH) throw new Error("observer: invalid URL");
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("observer: URL must be https");
  if (url.username !== "" || url.password !== "") throw new Error("observer: URL has credentials");
  url.search = "";
  url.hash = "";
  return url.href;
}

function validateSessionEvent(event: Record<string, unknown>): void {
  for (const key of Object.keys(event)) {
    if (!SESSION_EVENT_KEYS.has(key)) throw new Error(`observer: session-event field ${key} not allowed`);
  }
  if (event["kind"] !== "assistant" && event["kind"] !== "idle" && event["kind"] !== "model-switched") {
    throw new Error("observer: invalid session-event kind");
  }
  // No Number() coercion: null/strings must not become valid times.
  assertTime(event["timeCreatedMs"] as number, "timeCreatedMs");
  assertTime(event["timeUpdatedMs"] as number, "timeUpdatedMs");
  for (const key of ["completedAtMs", "errorStatus"] as const) {
    if (event[key] !== undefined) {
      if (typeof event[key] !== "number" || !Number.isSafeInteger(event[key])) {
        throw new Error(`observer: invalid ${key}`);
      }
    }
  }
  for (const key of ["errorType", "modelId", "previousModelId"] as const) {
    if (event[key] !== undefined && (typeof event[key] !== "string" || event[key].length > 200)) {
      throw new Error(`observer: invalid ${key}`);
    }
  }
  if (
    event["completedAtMs"] !== undefined &&
    (typeof event["completedAtMs"] !== "number" || !Number.isSafeInteger(event["completedAtMs"]) ||
      event["completedAtMs"] < 0)
  ) {
    throw new Error("observer: invalid completedAtMs");
  }
  if (
    event["errorStatus"] !== undefined &&
    (typeof event["errorStatus"] !== "number" || !Number.isInteger(event["errorStatus"]) ||
      event["errorStatus"] < 100 || event["errorStatus"] > 599)
  ) {
    throw new Error("observer: invalid errorStatus");
  }
}

function validateObservation(observation: ObserverObservation): void {
  assertId(observation.observationId, "observation id");
  assertId(observation.kind, "observation kind");
  assertId(observation.sourceKind, "source kind");
  checkedUrl(observation.sourceUrl);
  assertTime(observation.observedAtMs, "observedAtMs");
  if (observation.contentHash !== undefined && !/^[0-9a-f]{64}$/.test(observation.contentHash)) {
    throw new Error("observer: invalid content hash");
  }
  if (
    observation.httpStatus !== undefined &&
    (!Number.isInteger(observation.httpStatus) || observation.httpStatus < 100 || observation.httpStatus > 599)
  ) {
    throw new Error("observer: invalid http status");
  }
  for (const [key, value] of Object.entries(observation.provenance ?? {})) {
    if (!PROVENANCE_KEYS.has(key)) throw new Error(`observer: provenance field ${key} not allowed`);
    validateObservationProvenanceValue(key, value);
  }
}

function validateOperation(op: ObserverOperation): void {
  assertId(op.attemptId, "attempt id");
  switch (op.type) {
    case "launch":
      assertId(op.launch.launchId, "launch id");
      assertId(op.launch.runId, "run id");
      assertTime(op.launch.atMs, "launch time");
      if (op.launch.source !== "client" && op.launch.source !== "server") {
        throw new Error("observer: invalid launch source");
      }
      if (op.launch.anchor !== "window" && op.launch.anchor !== "launcher" && op.launch.anchor !== "server") {
        throw new Error("observer: invalid launch anchor");
      }
      // Server setup never declares a client launch.
      if (op.launch.source === "server" && op.launch.anchor !== "server") {
        throw new Error("observer: server launch must use the server anchor");
      }
      return;
    case "heartbeat":
      assertId(op.launchId, "launch id");
      assertTime(op.atMs, "heartbeat time");
      return;
    case "observation":
      validateObservation(op.observation);
      return;
    case "session-event":
      validateSessionEvent(op.event as unknown as Record<string, unknown>);
      return;
    case "close":
      assertId(op.launchId, "launch id");
      assertTime(op.atMs, "close time");
      if (op.state !== "closed" && op.state !== "interrupted") {
        throw new Error("observer: invalid close state");
      }
      return;
    default:
      // Runtime input is untyped: reject an unknown discriminant instead
      // of marking an attempt committed without writing anything.
      throw new Error("observer: unknown operation type");
  }
}

/**
 * One observer cycle: lease+fence first, then each typed operation
 * inside the core-owned contract. Any per-operation error is recorded
 * as a failed attempt and swallowed - the cycle result never feeds a
 * gate decision or action. Throws only for an invalid lease contract.
 */
export function runObserverCycle(input: {
  readonly tx: StorageTransaction;
  readonly lease: ObserverLeasePort;
  readonly writer: ObserverWritePort;
  readonly owner: string;
  readonly nowMs: number;
  readonly ttlMs: number;
  readonly operations: readonly ObserverOperation[];
}): ObserverCycleResult {
  const held = input.lease.acquireOrRenew(input.tx, {
    owner: input.owner,
    nowMs: input.nowMs,
    ttlMs: input.ttlMs,
  });
  if (held === undefined) return { status: "skipped", reason: "lease_held", committed: 0, failed: 0 };
  let committed = 0;
  let failed = 0;
  for (const op of input.operations) {
    // A write that already happened is never reported as failed: the
    // attempt-state marker is bookkeeping, the written row is durable
    // in the same transaction.
    let wrote = false;
    try {
      validateOperation(op);
      input.lease.commitAttempt(input.tx, {
        attemptId: op.attemptId,
        fence: held.fence,
        nowMs: input.nowMs,
        state: "in_progress",
      });
      switch (op.type) {
        case "launch":
          input.writer.appendLaunch(input.tx, op.launch);
          break;
        case "heartbeat":
          input.writer.heartbeat(input.tx, op.launchId, op.atMs);
          break;
        case "observation":
          // Persist the checked URL (no query/fragment), never the raw one.
          input.writer.appendObservation(input.tx, {
            ...op.observation,
            sourceUrl: checkedUrl(op.observation.sourceUrl),
          });
          break;
        case "session-event":
          input.writer.appendSessionEvent(input.tx, op.event);
          break;
        case "close":
          input.writer.closeLaunch(input.tx, op.launchId, op.atMs, op.state);
          break;
      }
      wrote = true;
      committed++;
      try {
        input.lease.commitAttempt(input.tx, {
          attemptId: op.attemptId,
          fence: held.fence,
          nowMs: input.nowMs,
          state: "committed",
        });
      } catch {
        // The write is durable; the marker may be stale and is
        // recovered later. Not a failed operation.
      }
    } catch {
      if (!wrote) {
        failed++;
        try {
          input.lease.commitAttempt(input.tx, {
            attemptId: op.attemptId,
            fence: held.fence,
            nowMs: input.nowMs,
            state: "failed",
          });
        } catch {
          // A stale fence or expired lease is not an error here: the
          // next owner recovers the attempt. Never rethrow to the gate.
        }
      }
    }
  }
  return { status: "ok", fence: held.fence, committed, failed };
}

/**
 * Recovery after crash/kill without Cleanup: attempts stuck in
 * in_progress past the lease TTL are marked interrupted by the new
 * owner. Returns how many were recovered.
 */
export function recoverInterruptedAttempts(input: {
  readonly tx: StorageTransaction;
  readonly lease: ObserverLeasePort;
  readonly owner: string;
  readonly nowMs: number;
  readonly ttlMs: number;
}): number {
  const held = input.lease.acquireOrRenew(input.tx, {
    owner: input.owner,
    nowMs: input.nowMs,
    ttlMs: input.ttlMs,
  });
  if (held === undefined) return 0;
  let recovered = 0;
  for (const attemptId of input.lease.interruptedAttempts(input.tx, input.nowMs - input.ttlMs)) {
    try {
      input.lease.commitAttempt(input.tx, {
        attemptId,
        fence: held.fence,
        nowMs: input.nowMs,
        state: "interrupted",
      });
      recovered++;
    } catch {
      // Stale owner: another live writer owns it; leave it alone.
    }
  }
  return recovered;
}

/**
 * Next poll delay from a monotonic clock. After sleep/resume the first
 * poll is immediate (0) and missed intervals are never synthesized as
 * catch-up hours: the observer just polls once and resumes the normal
 * interval from the real elapsed time.
 */
export function nextObserverPollMs(input: {
  readonly lastPollMonotonicMs: number;
  readonly nowMonotonicMs: number;
  readonly intervalMs: number;
}): number {
  if (!Number.isSafeInteger(input.lastPollMonotonicMs) || !Number.isSafeInteger(input.nowMonotonicMs)) {
    throw new RangeError("observer: invalid monotonic time");
  }
  if (!Number.isSafeInteger(input.intervalMs) || input.intervalMs <= 0) {
    throw new RangeError("observer: invalid interval");
  }
  const elapsed = input.nowMonotonicMs - input.lastPollMonotonicMs;
  // Clock went backwards or resumed after a long sleep: poll now.
  if (elapsed < 0 || elapsed >= input.intervalMs) return 0;
  return input.intervalMs - elapsed;
}
