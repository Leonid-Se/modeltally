// OpenCode Go usage adapter: GET /zen/go/v1/usage with the Go API key
// as Bearer token. The response carries only window percents and
// resetsAt (no dollars, no per-model split) — per-model attribution is
// derived locally from catalog denominators. Parsing is defensive:
// missing/invalid windows are an explicit error, never zeros.

export const DEFAULT_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";

import type {
  ProviderUsageSnapshot,
  ProviderWindowUsage,
} from "../../core/reconcile.js";

export type GoUsageWindowKey = "rolling" | "weekly" | "monthly";

export type GoUsageWindow = ProviderWindowUsage;
export type GoUsageSnapshot = ProviderUsageSnapshot;

export class GoUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoUsageError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const WINDOW_KEYS: readonly GoUsageWindowKey[] = ["rolling", "weekly", "monthly"];
const REQUIRED: readonly GoUsageWindowKey[] = ["rolling", "weekly"];

export function parseGoUsagePayload(
  payload: unknown,
  capturedAtMs: number,
): GoUsageSnapshot {
  if (!isRecord(payload) || !isRecord(payload["usage"])) {
    throw new GoUsageError("go usage: payload has no usage object");
  }
  const usage = payload["usage"];
  const windows: GoUsageWindow[] = [];
  for (const key of WINDOW_KEYS) {
    const raw = usage[key];
    if (raw === undefined || raw === null) {
      if (REQUIRED.includes(key)) {
        throw new GoUsageError(`go usage: required window ${key} missing`);
      }
      continue;
    }
    if (!isRecord(raw)) {
      throw new GoUsageError(`go usage: window ${key} is not an object`);
    }
    const percent = raw["percent"];
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100
    ) {
      throw new GoUsageError(`go usage: window ${key} percent missing or out of range`);
    }
    const status = typeof raw["status"] === "string" ? raw["status"] : "unknown";
    const resetsRaw = raw["resetsAt"];
    const resetsAtMs =
      typeof resetsRaw === "string" ? Date.parse(resetsRaw) : Number.NaN;
    windows.push({
      key,
      status,
      percent,
      ...(Number.isFinite(resetsAtMs) ? { resetsAtMs } : {}),
    });
  }
  return { capturedAtMs, windows };
}

export type FetchFunction = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * The Bearer key must never travel over plaintext HTTP or to an
 * arbitrary origin by config accident: require https, with a loopback
 * exception for local development/testing. Error messages carry only
 * scheme+host, never query/userinfo.
 */
export function assertSafeGoUsageUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new GoUsageError("go usage: invalid url");
  }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname.replace(/^\[|\]$/g, ""));
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new GoUsageError(
      `go usage: url must use https (got ${parsed.protocol}//${parsed.hostname})`,
    );
  }
}

export async function fetchGoUsage(input: {
  readonly apiKey: string;
  readonly url?: string;
  readonly capturedAtMs: number;
  readonly fetchFn?: FetchFunction;
}): Promise<GoUsageSnapshot> {
  if (input.apiKey.trim() === "") {
    throw new GoUsageError("go usage: API key is empty");
  }
  const url = input.url ?? DEFAULT_GO_USAGE_URL;
  assertSafeGoUsageUrl(url);
  const fetchFn = input.fetchFn ?? (fetch as unknown as FetchFunction);
  const res = await fetchFn(url, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${input.apiKey}`,
      "user-agent": "modeltally/0.0.1",
    },
  });
  if (res.status === 401) {
    throw new GoUsageError("go usage: unauthorized (401) — check the API key");
  }
  if (res.status === 403) {
    throw new GoUsageError("go usage: forbidden (403) — key has no active Go subscription");
  }
  if (res.status === 429) {
    throw new GoUsageError("go usage: rate limited (429) — retry after a short wait");
  }
  if (!res.ok) {
    throw new GoUsageError(`go usage: GET failed with HTTP ${res.status}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(await res.text());
  } catch {
    throw new GoUsageError("go usage: non-JSON payload");
  }
  return parseGoUsagePayload(payload, input.capturedAtMs);
}
