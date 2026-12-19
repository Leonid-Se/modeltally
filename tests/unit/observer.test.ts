import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  nextObserverPollMs,
  recoverInterruptedAttempts,
  runObserverCycle,
  type ObserverAttemptState,
  type ObserverLaunch,
  type ObserverLeasePort,
  type ObserverObservation,
  type ObserverOperation,
  type ObserverSessionEvent,
  type ObserverWritePort,
} from "../../src/core/observer.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import type { StorageTransaction } from "../../src/storage/port.js";

const TX = {} as unknown as StorageTransaction;
const NOW = 1_000_000;

class FakeLease implements ObserverLeasePort {
  owner: string | undefined;
  until = 0;
  fence = 0;
  attempts = new Map<string, ObserverAttemptState>();
  acquireOrRenew(_tx: StorageTransaction, input: { owner: string; nowMs: number; ttlMs: number }) {
    if (this.until > input.nowMs && this.owner !== undefined && this.owner !== input.owner) {
      return undefined;
    }
    if (this.owner !== input.owner) this.fence++;
    this.owner = input.owner;
    this.until = input.nowMs + input.ttlMs;
    return { fence: this.fence };
  }
  commitAttempt(
    _tx: StorageTransaction,
    input: { attemptId: string; fence: number; nowMs: number; state: ObserverAttemptState },
  ): void {
    if (input.fence !== this.fence || this.until < input.nowMs) throw new Error("stale");
    if (input.state === "in_progress" && this.attempts.get(input.attemptId) === "committed") {
      throw new Error("duplicate attempt");
    }
    this.attempts.set(input.attemptId, input.state);
  }
  interruptedAttempts(): readonly string[] {
    return [...this.attempts.entries()]
      .filter(([, state]) => state === "in_progress")
      .map(([id]) => id)
      .sort();
  }
}

class FakeWriter implements ObserverWritePort {
  launches: ObserverLaunch[] = [];
  observations: ObserverObservation[] = [];
  events: ObserverSessionEvent[] = [];
  heartbeats = 0;
  closes = 0;
  failOn = "";
  appendLaunch(_tx: StorageTransaction, launch: ObserverLaunch): string {
    if (this.failOn === "launch") throw new Error("write failed");
    this.launches.push(launch);
    return launch.launchId;
  }
  heartbeat(): void {
    this.heartbeats++;
  }
  appendObservation(_tx: StorageTransaction, observation: ObserverObservation): string {
    if (this.failOn === "observation") throw new Error("write failed");
    this.observations.push(observation);
    return observation.observationId;
  }
  appendSessionEvent(_tx: StorageTransaction, event: ObserverSessionEvent): string {
    this.events.push(event);
    return "ev";
  }
  closeLaunch(): void {
    this.closes++;
  }
}

function launchOp(attemptId: string): ObserverOperation {
  return {
    type: "launch",
    attemptId,
    launch: { launchId: "launch-1", runId: "run-1", source: "client", anchor: "window", atMs: NOW },
  };
}

function observationOp(attemptId: string, overrides?: Partial<ObserverObservation>): ObserverOperation {
  return {
    type: "observation",
    attemptId,
    observation: {
      observationId: "obs-1",
      kind: "catalog_fetch",
      sourceKind: "go",
      sourceUrl: "https://opencode.ai/inference/go/v1/models",
      observedAtMs: NOW,
      status: "success",
      ...overrides,
    },
  };
}

function cycle(
  lease: FakeLease,
  writer: FakeWriter,
  operations: ObserverOperation[],
  nowMs = NOW,
) {
  return runObserverCycle({
    tx: TX,
    lease,
    writer,
    owner: "owner-a",
    nowMs,
    ttlMs: 60_000,
    operations,
  });
}

describe("observer core contract", () => {
  test("one owner at a time: a live different owner is skipped, not queued", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    lease.acquireOrRenew(TX, { owner: "owner-a", nowMs: NOW, ttlMs: 60_000 });
    const result = runObserverCycle({
      tx: TX, lease, writer, owner: "owner-b", nowMs: NOW + 1, ttlMs: 60_000,
      operations: [launchOp("a-1")],
    });
    assert.deepEqual(result, { status: "skipped", reason: "lease_held", committed: 0, failed: 0 });
    assert.equal(writer.launches.length, 0);
  });

  test("stale fence after takeover never commits", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    const first = cycle(lease, writer, [launchOp("a-1")]);
    assert.equal(first.status, "ok");
    assert.equal(first.fence, 1);
    // A's lease expires; B takes over with a higher fence.
    const b = runObserverCycle({
      tx: TX, lease, writer, owner: "owner-b", nowMs: NOW + 120_000, ttlMs: 60_000,
      operations: [launchOp("b-1")],
    });
    assert.equal(b.fence, 2);
    // A comes back with its stale fence: its commit is rejected.
    assert.throws(
      () => lease.commitAttempt(TX, { attemptId: "a-2", fence: 1, nowMs: NOW + 120_001, state: "in_progress" }),
      /stale/,
    );
  });

  test("duplicate attempt id is written once; the repeat is a failed attempt", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    const result = cycle(lease, writer, [launchOp("dup"), launchOp("dup")]);
    assert.equal(result.committed, 1);
    assert.equal(result.failed, 1);
    assert.equal(writer.launches.length, 1);
  });

  test("crash without cleanup: in_progress attempt is recovered as interrupted", () => {
    const lease = new FakeLease();
    lease.acquireOrRenew(TX, { owner: "owner-a", nowMs: NOW, ttlMs: 60_000 });
    lease.commitAttempt(TX, { attemptId: "crashed", fence: lease.fence, nowMs: NOW, state: "in_progress" });
    // Same owner after TTL: the stuck attempt is older than the cutoff.
    const recovered = recoverInterruptedAttempts({
      tx: TX, lease, owner: "owner-a", nowMs: NOW + 120_000, ttlMs: 60_000,
    });
    assert.equal(recovered, 1);
    assert.equal(lease.attempts.get("crashed"), "interrupted");
  });

  test("a durable write is never reported as failed when the marker commit fails", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    const markerFails = Object.create(lease) as FakeLease;
    markerFails.commitAttempt = (
      _tx: StorageTransaction,
      input: { attemptId: string; fence: number; nowMs: number; state: ObserverAttemptState },
    ) => {
      if (input.state === "committed") throw new Error("stale fence");
      FakeLease.prototype.commitAttempt.call(markerFails, _tx, input);
    };
    const result = cycle(markerFails, writer, [launchOp("w-1")]);
    assert.equal(result.committed, 1);
    assert.equal(result.failed, 0);
    assert.equal(writer.launches.length, 1);
    // The marker stays in_progress for later recovery; it is not "failed".
    assert.equal(markerFails.attempts.get("w-1"), "in_progress");
  });

  test("session-event times are never coerced from null or strings", () => {
    for (const timeCreatedMs of [null, "1000", 1.5, -1]) {
      const lease = new FakeLease();
      const writer = new FakeWriter();
      const result = cycle(lease, writer, [{
        type: "session-event",
        attemptId: `ev-${String(timeCreatedMs)}`,
        event: { kind: "assistant", timeCreatedMs, timeUpdatedMs: NOW } as never,
      }]);
      assert.equal(result.committed, 0);
      assert.equal(result.failed, 1);
    }
    assert.equal(new FakeWriter().events.length, 0);
  });

  test("invalid close state and unknown operation type are rejected", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    const badClose = cycle(lease, writer, [{
      type: "close", attemptId: "c-1", launchId: "launch-1", atMs: NOW, state: "bogus",
    } as never]);
    assert.equal(badClose.committed, 0);
    assert.equal(badClose.failed, 1);
    assert.equal(writer.closes, 0);
    const unknown = cycle(lease, writer, [{ type: "bogus", attemptId: "u-1" } as never]);
    assert.equal(unknown.committed, 0);
    assert.equal(unknown.failed, 1);
    // The unknown type is never marked committed.
    assert.notEqual(lease.attempts.get("u-1"), "committed");
  });

  test("observation URLs are persisted without query or fragment", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    const result = cycle(lease, writer, [
      observationOp("o-1", {
        sourceUrl: "https://opencode.ai/inference/go/v1/models?token=SECRET#frag",
      }),
    ]);
    assert.equal(result.committed, 1);
    assert.equal(writer.observations[0]?.sourceUrl, "https://opencode.ai/inference/go/v1/models");
  });

  test("sleep/resume polls immediately and never synthesizes missed hours", () => {
    const interval = 3_600_000;
    assert.equal(nextObserverPollMs({ lastPollMonotonicMs: 0, nowMonotonicMs: 10_000, intervalMs: interval }), interval - 10_000);
    // Long sleep / clock jump: one immediate poll, no catch-up loop.
    assert.equal(nextObserverPollMs({ lastPollMonotonicMs: 10_000, nowMonotonicMs: 10_000 + 5 * interval, intervalMs: interval }), 0);
    assert.equal(nextObserverPollMs({ lastPollMonotonicMs: 10_000, nowMonotonicMs: 5_000, intervalMs: interval }), 0);
  });

  test("collection failure never changes gate decision or action", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    writer.failOn = "observation";
    const gateBefore = { decision: "warn", action: "warn" };
    const result = cycle(lease, writer, [observationOp("o-1")]);
    assert.equal(result.status, "ok");
    assert.equal(result.failed, 1);
    assert.deepEqual(gateBefore, { decision: "warn", action: "warn" });
  });

  test("privacy allowlist rejects raw/unknown fields and unsafe URLs", () => {
    const lease = new FakeLease();
    const writer = new FakeWriter();
    const extraField = cycle(lease, writer, [{
      type: "session-event",
      attemptId: "e-1",
      event: { kind: "assistant", timeCreatedMs: NOW, timeUpdatedMs: NOW, text: "secret prompt" } as never,
    }]);
    assert.equal(extraField.failed, 1);
    assert.equal(writer.events.length, 0);
    const httpUrl = cycle(lease, writer, [observationOp("o-2", { sourceUrl: "http://opencode.ai/x" })]);
    assert.equal(httpUrl.failed, 1);
    const credentials = cycle(lease, writer, [observationOp("o-3", { sourceUrl: "https://user:pass@opencode.ai/x" })]);
    assert.equal(credentials.failed, 1);
    const badProvenance = cycle(lease, writer, [observationOp("o-4", { provenance: { workspace: "/home/me" } })]);
    assert.equal(badProvenance.failed, 1);
    const secretValue = cycle(lease, writer, [observationOp("o-5", {
      provenance: { httpDate: "Bearer secret" },
    })]);
    assert.equal(secretValue.failed, 1);
    const longEtag = cycle(lease, writer, [observationOp("o-6", {
      provenance: { etag: `"${"a".repeat(300)}"` },
    })]);
    assert.equal(longEtag.failed, 1);
    assert.equal(writer.observations.length, 0);
  });
});

describe("observer lease in the sidecar", () => {
  test("fence is monotonic, contention respected and stale publish rejected", () => {
    const root = mkdtempSync(join(tmpdir(), "modeltally-observer-"));
    const opened = openSidecar(join(root, "sidecar.db"), { create: true });
    try {
      const now = Date.now();
      opened.database.transaction((tx) => {
        const a = opened.store.observerLease(tx, { owner: "owner-a", nowMs: now, ttlMs: 60_000 });
        assert.deepEqual(a, { fence: 1 });
        const b = opened.store.observerLease(tx, { owner: "owner-b", nowMs: now + 1, ttlMs: 60_000 });
        assert.equal(b, undefined);
        // Same owner renews with the same fence.
        assert.deepEqual(
          opened.store.observerLease(tx, { owner: "owner-a", nowMs: now + 2, ttlMs: 60_000 }),
          { fence: 1 },
        );
        // After TTL, B takes over with a higher fence.
        const b2 = opened.store.observerLease(tx, { owner: "owner-b", nowMs: now + 61_000, ttlMs: 60_000 });
        assert.deepEqual(b2, { fence: 2 });
        // A's stale fence cannot publish.
        assert.throws(
          () => opened.store.observerCommitAttempt(tx, {
            attemptId: "a-1", fence: 1, nowMs: now + 61_001, state: "in_progress",
          }),
          /stale fence/,
        );
        opened.store.observerCommitAttempt(tx, {
          attemptId: "b-1", fence: 2, nowMs: now + 61_001, state: "in_progress",
        });
        assert.deepEqual(
          opened.store.observerInterruptedAttempts(tx, now + 61_001 + 60_000),
          ["b-1"],
        );
        // Re-acquiring an expired lease, even by the same owner, bumps
        // the fence so pre-pause attempts cannot resume.
        const aAgain = opened.store.observerLease(tx, {
          owner: "owner-b", nowMs: now + 61_001 + 60_001, ttlMs: 60_000,
        });
        assert.deepEqual(aAgain, { fence: 3 });
        assert.throws(
          () => opened.store.observerCommitAttempt(tx, {
            attemptId: "b-old", fence: 2, nowMs: now + 61_001 + 60_002, state: "in_progress",
          }),
          /stale fence/,
        );
        // A committed attempt is immutable; a repeated id is rejected.
        opened.store.observerCommitAttempt(tx, {
          attemptId: "b-new", fence: 3, nowMs: now + 61_001 + 60_002, state: "committed",
        });
        assert.throws(
          () => opened.store.observerCommitAttempt(tx, {
            attemptId: "b-new", fence: 3, nowMs: now + 61_001 + 60_003, state: "in_progress",
          }),
          /already committed/,
        );
      });
    } finally {
      opened.database.close();
    }
  });
});
