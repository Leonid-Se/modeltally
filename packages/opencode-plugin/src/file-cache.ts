// Plugin-owned file adapters: the /usage cache file and the gate
// evaluation journal. Both live in the XDG state dir (plugin
// design §5/§6); neither is sidecar data. IO failures are the
// caller's to swallow (the core already implements best-effort semantics).

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  compareUsageCacheEntries,
  isFreshUsageCacheEntry,
  isFreshUsageError,
  isGateEvaluationRecord,
  validatedUsageCacheEntry,
  type CacheIdentity,
  type GateEvaluationRecord,
  type UsageCacheEntry,
  type UsageCachePort,
} from "../../../src/core/quota-gate.js";
import { writeStateOffThread } from "../../../src/adapters/fs/state-writer.js";

const JOURNAL_ROTATE_BYTES = 4_000_000;
const JOURNAL_READ_CAP = 20_000;

/** Bound a promise by an AbortSignal even if it ignores the signal itself. */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    void promise.catch(() => {}); // already-started read must not surface later
    return Promise.reject(signal.reason ?? new Error("AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

export class FileUsageCache implements UsageCachePort {
  private memory: UsageCacheEntry | undefined;

  constructor(
    private readonly path: string,
    private readonly writeState = writeStateOffThread,
  ) {}

  peek(identity: CacheIdentity, nowMs: number): UsageCacheEntry | undefined {
    return validatedUsageCacheEntry(this.memory, nowMs, identity);
  }

  private async readDisk(nowMs: number, identity?: CacheIdentity, signal?: AbortSignal): Promise<UsageCacheEntry | undefined> {
    try {
      const text = await readFile(this.path, {
        encoding: "utf8",
        ...(signal !== undefined ? { signal } : {}),
      });
      return validatedUsageCacheEntry(JSON.parse(text), nowMs, identity);
    } catch {
      return undefined;
    }
  }

  async load(
    identity = this.memory?.identity, nowMs = Date.now(), ttlMs = 0, negativeCacheMs = 0, signal?: AbortSignal,
  ): Promise<UsageCacheEntry | undefined> {
    const memory = validatedUsageCacheEntry(this.memory, nowMs, identity);
    if (isFreshUsageCacheEntry(memory, nowMs, ttlMs) || isFreshUsageError(memory, nowMs, negativeCacheMs)) return memory;
    let disk: UsageCacheEntry | undefined;
    try {
      disk = await raceAbort(this.readDisk(nowMs, identity, signal), signal);
    } catch {
      disk = undefined; // Aborted/hung read: fall back to validated memory below.
    }
    if (disk === undefined) return validatedUsageCacheEntry(this.memory, nowMs, identity);
    return this.remember(disk, nowMs);
  }

  private remember(entry: UsageCacheEntry, nowMs: number): UsageCacheEntry {
    const current = this.peek(entry.identity, nowMs);
    if (current !== undefined && compareUsageCacheEntries(current, entry) > 0) return current;
    this.memory = entry;
    return entry;
  }

  async save(entry: UsageCacheEntry): Promise<void> {
    const nowMs = Date.now();
    if (validatedUsageCacheEntry(entry, nowMs) === undefined) return;
    if (this.remember(entry, nowMs) !== entry) return;
    const current = await this.writeState({ kind: "cache", path: this.path, entry });
    if (current !== undefined && this.memory === entry) this.remember(current, Date.now());
  }
}

/**
 * Append-only gate evaluation journal (§4.1): one JSON record per
 * evaluation in warn/block/observe, rotated at ~4 MB to `.1`
 * (auto-compact pattern). Append is best-effort by contract —
 * failures return false and are swallowed by the hook path.
 */
export class GateJournal {
  constructor(
    private readonly path: string,
    private readonly rotateBytes: number = JOURNAL_ROTATE_BYTES,
  ) {}

  async append(record: GateEvaluationRecord): Promise<boolean> {
    try {
      await writeStateOffThread({ kind: "journal", path: this.path, record, rotateBytes: this.rotateBytes });
      return true;
    } catch {
      return false;
    }
  }

  readAll(): GateEvaluationRecord[] {
    const out: GateEvaluationRecord[] = [];
    for (const p of [`${this.path}.1`, this.path]) {
      try {
        for (const line of readFileSync(p, "utf8").split("\n")) {
          if (line.trim() === "") continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (isGateEvaluationRecord(parsed)) out.push(parsed);
          } catch {
            // Skip malformed lines (torn last write, manual edits).
          }
        }
      } catch {
        // Unreadable journal reads as empty; status reports counts.
      }
    }
    return out.slice(-JOURNAL_READ_CAP);
  }
}
