import { existsSync } from "node:fs";
import { createObserverRuntime, type ObserverRuntime } from "../../core/observer-runtime.js";
import type { ObserverLeasePort, ObserverWritePort } from "../../core/observer.js";
import { openSidecar } from "./sidecar.js";

/** Composition root: only this adapter sees the sidecar store and metadata. */
export function openObserverRuntime(path: string): ObserverRuntime {
  return createObserverRuntime({
    transaction(work) {
      if (!existsSync(path)) throw new Error("observer sidecar unavailable");
      const opened = openSidecar(path, { create: false });
      try {
        return opened.database.transaction((tx) => {
          const store = opened.store;
          const lease: ObserverLeasePort = {
            acquireOrRenew: (t, args) => store.observerLease(t, args),
            commitAttempt: (t, args) => store.observerCommitAttempt(t, args),
            interruptedAttempts: (t, before) => store.observerInterruptedAttempts(t, before).slice(0, 100),
          };
          const writer: ObserverWritePort = {
            appendLaunch: (t, value) => store.appendLaunch(t, value),
            heartbeat: (t, id, at) => store.heartbeat(t, id, at),
            appendObservation: (t, value) => store.appendObservation(t, value),
            appendSessionEvent: (t, value) => store.appendSessionEvent(t, value),
            closeLaunch: (t, id, at, state) => store.closeLaunch(t, id, at, state),
          };
          return work({
            tx, lease, writer,
            isCommitted(id) {
              const previous = store.getMetaValue(tx, `observer_attempt:${id}`);
              return previous !== undefined && (JSON.parse(previous) as { state?: string }).state === "committed";
            },
            hasOpenClientLaunch(id) {
              return tx.queryOne("SELECT id FROM launch WHERE id = ? AND source = 'client' AND closed_at IS NULL", [id], (row) => row) !== undefined;
            },
          });
        });
      } finally { opened.database.close(); }
    },
  });
}
