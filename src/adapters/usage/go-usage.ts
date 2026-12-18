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

export type GoUsageErrorKind =
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "invalid_key"
  | "invalid_url"
  | "invalid_payload"
  | "network"
  | "timeout"
  | `http_${number}`;

export class GoUsageError extends Error {
  constructor(
    message: string,
    readonly kind: GoUsageErrorKind = "http_500",
  ) {
    super(message);
    this.name = "GoUsageError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const WINDOW_KEYS: readonly GoUsageWindowKey[] = ["rolling", "weekly", "monthly"];

export function parseGoUsagePayload(
  payload: unknown,
  capturedAtMs: number,
): GoUsageSnapshot {
  if (!isRecord(payload) || !isRecord(payload["usage"])) {
    throw new GoUsageError("go usage: payload has no usage object", "invalid_payload");
  }
  const usage = payload["usage"];
  const windows: GoUsageWindow[] = [];
  for (const key of WINDOW_KEYS) {
    const raw = usage[key];
    if (raw === undefined) {
      // An absent window is honest partial data: the gate marks a
      // required missing window blind/partialBlind. A PRESENT window
      // with a malformed percent is still an error below.
      continue;
    }
    if (raw === null) {
      // `null` is present-but-not-an-object, not absence. Only the
      // optional monthly window may be explicitly null.
      if (key !== "monthly") {
        throw new GoUsageError(`go usage: window ${key} is null`, "invalid_payload");
      }
      continue;
    }
    if (!isRecord(raw)) {
      throw new GoUsageError(`go usage: window ${key} is not an object`, "invalid_payload");
    }
    const percent = raw["percent"];
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100
    ) {
      throw new GoUsageError(`go usage: window ${key} percent missing or out of range`, "invalid_payload");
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
  // Extra windows are preserved (valid percent shape only) so
  // consumers can report them as unhandled instead of the parser
  // silently dropping provider data (plugin design §4.1).
  for (const key of Object.keys(usage)) {
    if ((WINDOW_KEYS as readonly string[]).includes(key)) continue;
    const raw = usage[key];
    if (!isRecord(raw)) continue;
    const percent = raw["percent"];
    if (
      typeof percent !== "number" ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100
    ) {
      continue;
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
  if (windows.length === 0) {
    // Nothing usable was published: this is not a partial snapshot,
    // it is no snapshot at all.
    throw new GoUsageError("go usage: payload has no recognizable usage window", "invalid_payload");
  }
  return { capturedAtMs, windows };
}

export type FetchFunction = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

function usageTransportError(err: unknown, signal: AbortSignal | undefined, phase: string): GoUsageError {
  const name = err instanceof Error ? err.name : "Error";
  const kind = signal?.aborted || name === "AbortError" || name === "TimeoutError" ? "timeout" : "network";
  return new GoUsageError(`go usage: ${phase} failed (${name})`, kind);
}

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
    throw new GoUsageError("go usage: invalid url", "invalid_url");
  }
  const loopback = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname.replace(/^\[|\]$/g, ""));
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new GoUsageError(
      `go usage: url must use https (got ${parsed.protocol}//${parsed.hostname})`,
      "invalid_url",
    );
  }
}

export async function fetchGoUsage(input: {
  readonly apiKey: string;
  readonly url?: string;
  readonly capturedAtMs: number;
  readonly fetchFn?: FetchFunction;
  readonly signal?: AbortSignal;
}): Promise<GoUsageSnapshot> {
  if (input.apiKey.trim() === "") {
    throw new GoUsageError("go usage: API key is empty", "invalid_key");
  }
  const url = input.url ?? DEFAULT_GO_USAGE_URL;
  assertSafeGoUsageUrl(url);
  const fetchFn = input.fetchFn ?? (fetch as unknown as FetchFunction);
  let res: Awaited<ReturnType<FetchFunction>>;
  try {
    res = await fetchFn(url, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${input.apiKey}`,
        "user-agent": "modeltally/0.0.1",
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
  } catch (err) {
    throw usageTransportError(err, input.signal, "GET");
  }
  if (res.status === 401) {
    throw new GoUsageError("go usage: unauthorized (401) — check the API key", "unauthorized");
  }
  if (res.status === 403) {
    throw new GoUsageError("go usage: forbidden (403) — key has no active Go subscription", "forbidden");
  }
  if (res.status === 429) {
    throw new GoUsageError("go usage: rate limited (429) — retry after a short wait", "rate_limited");
  }
  if (!res.ok) {
    throw new GoUsageError(`go usage: GET failed with HTTP ${res.status}`, `http_${res.status}`);
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw usageTransportError(err, input.signal, "response body");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new GoUsageError("go usage: non-JSON payload", "invalid_payload");
  }
  return parseGoUsagePayload(payload, input.capturedAtMs);
}
