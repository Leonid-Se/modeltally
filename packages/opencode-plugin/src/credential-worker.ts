import { parentPort, workerData } from "node:worker_threads";
import { resolveGoUsageApiKey } from "../../../src/adapters/usage/key.js";

// Only the credential-store fallback runs here, with no inherited key env.
// The SQLite read is synchronous; keep it off the model hook's event loop.
parentPort?.postMessage(resolveGoUsageApiKey({ env: {}, sourceDbPath: workerData as string }));
