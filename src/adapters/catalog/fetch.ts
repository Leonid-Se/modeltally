// Catalog fetchers: plain HTTPS GETs with the payload hash recorded
// before normalization. Endpoints are configuration, not constants
// scattered through the code; defaults are the public OpenCode ones.

import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { createUlid } from "../../domain/identity.js";
import {
  sanitizeRecordedUrl,
  type CatalogSnapshot,
  type CatalogSourceKind,
} from "../../core/catalog.js";
import {
  parseModelsDevCatalog,
  parseOpenAiCatalog,
} from "./normalize.js";

export const DEFAULT_CATALOG_URLS: Record<CatalogSourceKind, string> = {
  // Documented V2 model-list endpoints (Phase i dated probe:
  // /inference/* and /zen/* returned identical slices that day, but
  // equivalence is not assumed permanent; the recorded sourceUrl
  // always carries the URL actually fetched).
  go: "https://opencode.ai/inference/go/v1/models",
  zen: "https://opencode.ai/inference/v1/models",
  modelsdev: "https://models.dev/api.json",
};

export const PROVIDER_IDS: Record<CatalogSourceKind, string> = {
  go: "opencode-go",
  zen: "opencode",
  modelsdev: "models.dev",
};

const NUMERIC_LITERAL_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const SENTINEL_PREFIX = "\u0000mt-num:";
const PRICE_CONTEXT_KEYS = new Set([
  "price", "read", "write", "input", "output",
  "cache_read", "cache_write", "reasoning", "input_audio",
  "monthly_usage",
]);

/**
 * Parses catalog JSON without losing the lexical form of price
 * numbers: numeric literals are masked to sentinels before
 * JSON.parse, then restored — as the exact literal string at price
 * positions (parsed exactly by the money parser downstream), and
 * as plain numbers elsewhere (factors, thresholds, sizes).
 */
export function parseCatalogJson(text: string): unknown {
  // Reject a literal NUL sentinel; escaped forms are checked when
  // each original JSON string is decoded below.
  if (text.includes(SENTINEL_PREFIX)) {
    throw new Error("catalog: payload contains reserved numeric sentinel");
  }
  const literals: string[] = [];
  const literalIndex = new Map<string, number>();
  let masked = "";
  let inString = false;
  let stringBuf = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      stringBuf += ch;
      masked += ch;
      if (ch === "\\" && i + 1 < text.length) {
        stringBuf += text[i + 1];
        masked += text[i + 1];
        i++;
      } else if (ch === '"') {
        inString = false;
        try {
          const decoded = JSON.parse(stringBuf);
          if (typeof decoded === "string" && decoded.includes(SENTINEL_PREFIX)) {
            throw new Error("catalog: payload contains reserved numeric sentinel");
          }
        } catch (e) {
          if (e instanceof Error && e.message.includes("reserved numeric sentinel")) throw e;
        }
        stringBuf = "";
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringBuf = ch;
      masked += ch;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      // Only mask numeric literals that are actual JSON number tokens
      // (not digits inside a string — those are handled by the
      // in-string branch above and left untouched).
      let j = i;
      if (text[j] === "-") j++;
      while (j < text.length && /[0-9eE+\-.]/.test(text[j] as string)) j++;
      const literal = text.slice(i, j);
      // A number token must be followed by a JSON delimiter, not by
      // more identifier characters (which would make it part of a
      // string/identifier we should not touch).
      const next = j < text.length ? (text[j] as string) : "";
      if (!NUMERIC_LITERAL_RE.test(literal)) {
        masked += ch;
        continue;
      }
      // A numeric literal is a JSON token only if followed by a JSON
      // delimiter. But the final character of the document is also a
      // valid terminator for the last value.
      if (j < text.length && !/[,\}\]\s]/.test(next)) {
        masked += ch;
        continue;
      }
      let idx = literalIndex.get(literal);
      if (idx === undefined) {
        idx = literals.length;
        literals.push(literal);
        literalIndex.set(literal, idx);
      }
      masked += JSON.stringify(`${SENTINEL_PREFIX}${idx}\u0000`);
      i = j - 1;
      continue;
    }
    masked += ch;
  }
  const parsed: unknown = JSON.parse(masked);
  const unmask = (node: unknown, priceContext: boolean): unknown => {
    if (typeof node === "string") {
      const match = /^\u0000mt-num:(\d+)\u0000$/.exec(node);
      if (match === null) return node;
      const literal = literals[Number(match[1])] as string;
      return priceContext ? literal : Number(literal);
    }
    if (Array.isArray(node)) return node.map((v) => unmask(v, false));
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node as Record<string, unknown>).map(([k, v]) => [
          k,
          unmask(v, PRICE_CONTEXT_KEYS.has(k) || priceContext),
        ]),
      );
    }
    return node;
  };
  return unmask(parsed, false);
}

export const CATALOG_FETCH_TIMEOUT_MS = 20_000;
export const CATALOG_MAX_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export type FetchFunction = (
  url: string,
  init?: {
    headers?: Record<string, string>;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  /** Present on real fetch responses; lets the caller cap while reading. */
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}>;

/** Read at most CATALOG_MAX_BYTES, streaming when the response allows it. */
async function readBoundedText(res: Awaited<ReturnType<FetchFunction>>): Promise<string> {
  const body = res.body;
  if (body !== undefined && body !== null && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > CATALOG_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`catalog: response exceeded ${CATALOG_MAX_BYTES} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > CATALOG_MAX_BYTES) {
    throw new Error(`catalog: response exceeded ${CATALOG_MAX_BYTES} bytes`);
  }
  return text;
}

export async function fetchCatalogSnapshot(input: {
  readonly sourceKind: CatalogSourceKind;
  readonly url?: string;
  readonly fetchedAtMs: number;
  readonly fetchFn?: FetchFunction;
  readonly randomBytes?: (n: number) => Uint8Array;
}): Promise<CatalogSnapshot> {
  const url = input.url ?? DEFAULT_CATALOG_URLS[input.sourceKind];
  const recordedUrl = sanitizeRecordedUrl(url);
  const fetchFn = input.fetchFn ?? (fetch as unknown as FetchFunction);
  const origin = new URL(url).origin;
  // One deadline for the whole fetch, redirects included.
  const deadlineMs = Date.now() + CATALOG_FETCH_TIMEOUT_MS;
  let current = url;
  let res!: Awaited<ReturnType<FetchFunction>>;
  for (let redirects = 0; ; redirects++) {
    if (redirects > MAX_REDIRECTS) {
      throw new Error(`catalog: GET ${recordedUrl} exceeded ${MAX_REDIRECTS} redirects`);
    }
    res = await fetchFn(current, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(Math.max(1, deadlineMs - Date.now())),
    });
    if (res.status < 300 || res.status >= 400) break;
    const location = res.headers?.get("location");
    if (location === null || location === undefined || location === "") {
      throw new Error(`catalog: GET ${recordedUrl} redirected without a location`);
    }
    const next = new URL(location, current);
    // No secret is sent on catalog GETs, but a redirect must still not
    // move the request to another origin (or downgrade it).
    if (next.origin !== origin) {
      throw new Error(`catalog: GET ${recordedUrl} redirected to another origin`);
    }
    current = next.toString();
  }
  if (!res.ok) {
    throw new Error(`catalog: GET ${recordedUrl} failed with HTTP ${res.status}`);
  }
  const text = await readBoundedText(res);
  const contentHash = createHash("sha256").update(text).digest("hex");
  let payload: unknown;
  try {
    payload = parseCatalogJson(text);
  } catch {
    throw new Error(`catalog: ${recordedUrl} returned non-JSON payload`);
  }
  const snapshotId = createUlid(
    input.fetchedAtMs,
    (input.randomBytes ?? randomBytes)(10),
  );
  if (input.sourceKind === "modelsdev") {
    return parseModelsDevCatalog({
      payload,
      sourceUrl: recordedUrl,
      fetchedAtMs: input.fetchedAtMs,
      contentHash,
      snapshotId,
    });
  }
  return parseOpenAiCatalog({
    payload,
    sourceKind: input.sourceKind,
    providerId: PROVIDER_IDS[input.sourceKind],
    sourceUrl: recordedUrl,
    fetchedAtMs: input.fetchedAtMs,
    contentHash,
    snapshotId,
  });
}
