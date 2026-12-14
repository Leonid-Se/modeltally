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
  go: "https://opencode.ai/zen/go/v1/models",
  zen: "https://opencode.ai/zen/v1/models",
  modelsdev: "https://models.dev/api.json",
};

export const PROVIDER_IDS: Record<CatalogSourceKind, string> = {
  go: "opencode-go",
  zen: "opencode",
  modelsdev: "models.dev",
};

export type FetchFunction = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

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
  const res = await fetchFn(url, { headers: { accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`catalog: GET ${recordedUrl} failed with HTTP ${res.status}`);
  }
  const text = await res.text();
  const contentHash = createHash("sha256").update(text).digest("hex");
  let payload: unknown;
  try {
    payload = JSON.parse(text);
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
