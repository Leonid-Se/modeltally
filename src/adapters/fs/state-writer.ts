import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, Worker, workerData } from "node:worker_threads";
import {
  compareUsageCacheEntries,
  validatedUsageCacheEntry,
  type GateEvaluationRecord,
  type UsageCacheEntry,
} from "../../core/quota-gate.js";

type StateWrite =
  | { kind: "cache"; path: string; entry: UsageCacheEntry }
  | { kind: "journal"; path: string; record: GateEvaluationRecord; rotateBytes: number };

/** Owner-only mode where the platform has one (Windows keeps its ACLs). */
async function harden(path: string, mode: number): Promise<void> {
  if (process.platform === "win32") return;
  await chmod(path, mode).catch(() => {});
}

// SQLite's OS lock works across processes and is released on process death.
// The separate, empty lock file holds no data. Even SQLite's synchronous
// open/lock calls stay on the worker, away from the hook budget.
async function withStateFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await harden(dirname(path), 0o700);
  const db = new DatabaseSync(`${path}.lock.sqlite`);
  await harden(`${path}.lock.sqlite`, 0o600);
  try {
    const deadline = performance.now() + 1000;
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        const { errcode, code } = error as { errcode?: number; code?: string };
        if ((errcode !== 5 && code !== "SQLITE_BUSY") || performance.now() >= deadline) throw error;
        await sleep(10);
      }
    }
    return await operation();
  } finally {
    db.close();
  }
}

/** Recheck and replace while holding the same lock, or return the newer disk entry. */
export function writeStateFile(operation: StateWrite): Promise<UsageCacheEntry | undefined> {
  const { path } = operation;
  return withStateFileLock(path, async () => {
    if (operation.kind === "journal") {
      await appendFile(path, JSON.stringify(operation.record) + "\n", { encoding: "utf8", mode: 0o600 });
      await harden(path, 0o600);
      if ((await stat(path)).size > operation.rotateBytes) {
        await rename(path, `${path}.1`).catch(() => {}); // Appended record still exists.
      }
      return undefined;
    }
    const { entry } = operation;
    const current = await readFile(path, "utf8").then(
      (json) => validatedUsageCacheEntry(JSON.parse(json), Date.now(), entry.identity),
    ).catch(() => undefined);
    if (current !== undefined && compareUsageCacheEntries(current, entry) > 0) return current;
    const tmp = `${path}.tmp-${randomUUID()}`;
    try {
      await writeFile(tmp, JSON.stringify(entry), { encoding: "utf8", mode: 0o600 });
      await rename(tmp, path);
      await harden(path, 0o600);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return undefined;
  });
}

type WriteReply = { id: number; entry?: UsageCacheEntry; failed?: true };
const WORKER_NAME = "modeltally-state-writer";
const port = workerData === WORKER_NAME ? parentPort : null;
if (port !== null) {
  port.on("message", async ({ id, operation }: { id: number; operation: StateWrite }) => {
    try {
      const current = await writeStateFile(operation);
      port.postMessage({ id, ...(current !== undefined ? { entry: current } : {}) } satisfies WriteReply);
    } catch {
      port.postMessage({ id, failed: true } satisfies WriteReply);
    }
  });
}

let writer: Worker | undefined;
let nextId = 0;
const pending = new Map<number, {
  resolve: (entry: UsageCacheEntry | undefined) => void;
  reject: (error: Error) => void;
}>();

function stateWorker(): Worker {
  if (writer !== undefined) return writer;
  const worker = new Worker(new URL(import.meta.url), { workerData: WORKER_NAME, env: {} });
  writer = worker;
  const stopped = () => {
    if (writer !== worker) return;
    writer = undefined;
    for (const request of pending.values()) request.reject(new Error("state writer exited"));
    pending.clear();
  };
  worker.on("error", stopped);
  worker.on("exit", stopped);
  worker.on("message", ({ id, entry, failed }: WriteReply) => {
    const request = pending.get(id);
    if (request === undefined) return;
    pending.delete(id);
    if (pending.size === 0) worker.unref();
    if (failed) request.reject(new Error("state write failed"));
    else request.resolve(entry);
  });
  return worker;
}

/** The worker is reused; pending writes keep it alive, idle state does not. */
export async function writeStateOffThread(operation: StateWrite): Promise<UsageCacheEntry | undefined> {
  const worker = stateWorker();
  const id = ++nextId;
  worker.ref();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, operation });
    } catch (error) {
      pending.delete(id);
      if (pending.size === 0) worker.unref();
      reject(error);
    }
  });
}
