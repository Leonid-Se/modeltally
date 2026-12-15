// Plugin-owned file adapters: the /usage cache file and the gate
// evaluation journal. Both live in the XDG state dir (plugin
// design §5/§6); neither is sidecar data. IO failures are the
// caller's to swallow (the core already implements best-effort semantics).

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  GateEvaluationRecord,
  UsageCacheEntry,
  UsageCachePort,
} from "../../../src/core/quota-gate.js";

const JOURNAL_ROTATE_BYTES = 4_000_000;
const JOURNAL_READ_CAP = 20_000;

export class FileUsageCache implements UsageCachePort {
  private memory: UsageCacheEntry | undefined;

  constructor(private readonly path: string) {}

  async load(): Promise<UsageCacheEntry | undefined> {
    try {
      if (!existsSync(this.path)) return this.memory;
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as UsageCacheEntry;
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.identity === null ||
        typeof parsed.identity !== "object" ||
        typeof parsed.identity.endpointUrl !== "string" ||
        typeof parsed.identity.keySource !== "string"
      ) {
        return this.memory;
      }
      this.memory = parsed;
      return parsed;
    } catch {
      // File unavailable (broken state dir etc.): in-memory copy
      // keeps gating working within this plugin instance.
      return this.memory;
    }
  }

  async save(entry: UsageCacheEntry): Promise<void> {
    // Storage-level monotonic guard (cross-process races the core
    // re-read cannot fully close): never overwrite a newer stored
    // observation with an older one.
    try {
      if (existsSync(this.path)) {
        const current = JSON.parse(readFileSync(this.path, "utf8")) as UsageCacheEntry;
        const currentFetched = current?.fetchedAtMs ?? current?.snapshot?.capturedAtMs;
        const candidateFetched = entry.fetchedAtMs ?? entry.lastError?.atMs ?? 0;
        if (currentFetched !== undefined && currentFetched > candidateFetched) {
          this.memory = current;
          return;
        }
      }
    } catch {
      // Unreadable current file: fall through to the write attempt.
    }
    this.memory = entry;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(entry), "utf8");
    renameSync(tmp, this.path);
  }
}

/**
 * Append-only gate evaluation journal (§4.1): one JSON record per
 * evaluation in warn/block/observe, rotated at ~4 MB to `.1`
 * (auto-compact pattern). Append is best-effort by contract —
 * failures return false and are swallowed by the hook path.
 */
export class GateJournal {
  private size: number;

  constructor(
    private readonly path: string,
    private readonly rotateBytes: number = JOURNAL_ROTATE_BYTES,
  ) {
    try {
      this.size = existsSync(path) ? statSync(path).size : 0;
    } catch {
      this.size = 0;
    }
  }

  append(record: GateEvaluationRecord): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const line = JSON.stringify(record) + "\n";
      appendFileSync(this.path, line, "utf8");
      this.size += Buffer.byteLength(line, "utf8");
      if (this.size > this.rotateBytes) {
        try {
          renameSync(this.path, `${this.path}.1`);
          this.size = 0;
        } catch {
          // Rotation failure: keep appending to the same file.
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  readAll(): GateEvaluationRecord[] {
    const out: GateEvaluationRecord[] = [];
    for (const p of [`${this.path}.1`, this.path]) {
      if (!existsSync(p)) continue;
      try {
        for (const line of readFileSync(p, "utf8").split("\n")) {
          if (line.trim() === "") continue;
          try {
            const parsed = JSON.parse(line) as GateEvaluationRecord;
            if (parsed !== null && typeof parsed === "object" && parsed.v === 1) {
              out.push(parsed);
            }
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
