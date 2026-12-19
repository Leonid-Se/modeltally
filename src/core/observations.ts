// Phase ii observation/payload foundation (pure contracts): bounded
// public-payload retention defaults owner-confirmed in issue #20,
// structural session-event evidence extraction (allowlist only), and
// the record shapes stored by the sidecar Phase ii tables. Rules
// interpretation (Phase iii) and the release observer (Phase iv)
// consume these contracts; nothing here writes or fetches.

export const PAYLOAD_BLOB_MAX_BYTES = 4 * 1024 * 1024;
export const PAYLOAD_BLOB_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const PAYLOAD_BLOB_BUDGET_BYTES = 512 * 1024 * 1024;

/** Structural allowlist for observation provenance (no free-form/private text). */
export const OBSERVATION_PROVENANCE_KEYS: ReadonlySet<string> = new Set([
  "method", "httpDate", "etag", "lastModified", "redirects", "bytes",
  "clockQuality", "completenessSource", "sourceVersion", "requestDurationMs",
]);

const IDENTIFIER_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const HTTP_DATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const ETAG_RE = /^(W\/)?"[\x20\x21\x23-\x7E]{0,198}"$/;
const MAX_EVIDENCE_JSON = 1024 * 1024;

/** Credential-shaped text that must never enter an exported provenance field. */
function looksLikeSecret(value: string): boolean {
  if (/^(?:sk|pk|ghp|gho|ghs|xox[baprs]|AKIA|ASIA)[-_ ]?[A-Za-z0-9._~+/-]{16,}/i.test(value)) {
    return true;
  }
  // One long unbroken token (base64/hex-like); dates and hashes with a
  // domain prefix ("sha256:…", "Mon, 01 Jan …") have separators/spaces.
  return /^[A-Za-z0-9+/_=-]{40,}$/.test(value);
}

function isValidHttpDate(value: string): boolean {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toUTCString() === value;
}

function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?Z$/.exec(value);
  if (match === null) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const d = new Date(parsed);
  return d.getUTCFullYear() === Number(match[1]) &&
    d.getUTCMonth() + 1 === Number(match[2]) &&
    d.getUTCDate() === Number(match[3]) &&
    d.getUTCHours() === Number(match[4]) &&
    d.getUTCMinutes() === Number(match[5]) &&
    d.getUTCSeconds() === Number(match[6]);
}

/**
 * Field-specific bounds for provenance values. The key allowlist alone
 * does not stop a collector from putting a token or private text into an
 * allowed string field, so each key has a strict shape.
 */
export function validateObservationProvenanceValue(key: string, value: unknown): void {
  if (!OBSERVATION_PROVENANCE_KEYS.has(key)) {
    throw new Error(`provenance field ${key} is not allowed`);
  }
  const isSafeInt = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const isString = (v: unknown, re: RegExp): boolean =>
    typeof v === "string" && re.test(v) && !looksLikeSecret(v);
  const ok = ((): boolean => {
    switch (key) {
      case "method":
      case "clockQuality":
      case "completenessSource":
        return isString(value, IDENTIFIER_RE);
      case "sourceVersion":
        return isString(value, VERSION_RE);
      case "etag": {
        if (isString(value, SHA256_HASH_RE)) return true;
        if (typeof value !== "string" || !ETAG_RE.test(value)) return false;
        // Check the ETag payload itself, not the surrounding quotes.
        const inner = value.replace(/^W\//, "").slice(1, -1);
        return !looksLikeSecret(inner);
      }
      case "lastModified":
        return (isString(value, HTTP_DATE_RE) && isValidHttpDate(value as string)) ||
          (isString(value, ISO_DATE_RE) && isValidIsoDate(value as string)) ||
          isString(value, SHA256_HASH_RE);
      case "httpDate":
        return isString(value, HTTP_DATE_RE) && isValidHttpDate(value as string);
      case "redirects":
        return isSafeInt(value) && value <= 10;
      case "bytes":
      case "requestDurationMs":
        return isSafeInt(value);
      default:
        return false;
    }
  })();
  if (!ok) throw new Error(`provenance field ${key} has invalid format`);
}

export interface PayloadBlobInput {
  /** SHA-256 hex of the exact bytes stored (post-sanitization). */
  readonly contentHash: string;
  readonly mediaType: string;
  readonly redacted?: boolean;
  readonly bytes: Uint8Array;
  readonly createdAtMs: number;
  readonly retentionExpiresAtMs?: number;
}

export interface PayloadBlobRecord {
  readonly id: string;
  readonly contentHash: string;
  readonly byteSize: number;
  readonly mediaType: string;
  readonly redacted: boolean;
  readonly createdAtMs: number;
  readonly retentionExpiresAtMs?: number;
}

export interface PayloadBlobMeta {
  readonly id: string;
  readonly byteSize: number;
  readonly createdAtMs: number;
  readonly retentionExpiresAtMs?: number;
}

/**
 * Retention plan: evict blobs past their retention expiry first,
 * then oldest-first until the total is within budget. Metadata of
 * observations/interpretations is never evicted by this plan —
 * only payload bytes (rows) are removed.
 */
export function planPayloadBlobEvictions(
  blobs: readonly PayloadBlobMeta[],
  nowMs: number,
  opts?: { readonly budgetBytes?: number },
): readonly string[] {
  const isSize = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const budget = opts?.budgetBytes ?? PAYLOAD_BLOB_BUDGET_BYTES;
  if (!isSize(budget)) {
    throw new RangeError("retention: budgetBytes must be a non-negative safe integer");
  }
  if (!isSize(nowMs)) throw new RangeError("retention: nowMs must be a non-negative safe integer");
  const evict: string[] = [];
  // bigint: the sum of many valid blob sizes can exceed 2^53-1.
  let total = 0n;
  const live: PayloadBlobMeta[] = [];
  for (const blob of blobs) {
    if (
      !isSize(blob.byteSize) || !isSize(blob.createdAtMs) ||
      (blob.retentionExpiresAtMs !== undefined && !isSize(blob.retentionExpiresAtMs))
    ) {
      throw new RangeError(`retention: invalid metadata for blob ${blob.id}`);
    }
    if (blob.retentionExpiresAtMs !== undefined && blob.retentionExpiresAtMs <= nowMs) {
      evict.push(blob.id);
    } else {
      live.push(blob);
      total += BigInt(blob.byteSize);
    }
  }
  live.sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const blob of live) {
    if (total <= BigInt(budget)) break;
    evict.push(blob.id);
    total -= BigInt(blob.byteSize);
  }
  return evict;
}

export type ObservationStatus = "success" | "failed" | "partial" | "unavailable";

export interface ObservationInput {
  readonly id: string;
  readonly kind: string;
  readonly sourceKind: string;
  readonly sourceUrl: string;
  readonly scope?: string;
  readonly observedAtMs: number;
  readonly acceptedAtMs: number;
  readonly requestStartedAtMs?: number;
  readonly requestEndedAtMs?: number;
  readonly httpStatus?: number;
  readonly payloadBlobId?: string;
  readonly contentHash?: string;
  readonly status: ObservationStatus;
  readonly completeness?: string;
  readonly provenanceJson?: string;
}

export interface InterpretationInput {
  readonly id: string;
  readonly observationId: string;
  readonly interpreter: string;
  readonly interpretedAtMs: number;
  readonly inventoryStatus?: string;
  readonly pricesStatus?: string;
  readonly attributesStatus?: string;
  readonly resultJson?: string;
}

export interface RuleAssertionInput {
  readonly id: string;
  readonly category: string;
  readonly scopeJson?: string;
  readonly valueJson?: string;
  readonly effectiveFromMs?: number;
  readonly effectiveToMs?: number;
  readonly recordedAtMs: number;
  readonly acceptedAtMs: number;
  readonly corrects?: string;
  readonly supersedes?: string;
  readonly ruleFormat: string;
  readonly interpreterStamp: string;
  readonly evidenceJson?: string;
  readonly status?: string;
}

export interface BoundaryEvidenceInput {
  readonly id: string;
  readonly category: string;
  readonly scopeJson?: string;
  readonly observedBeforeMs?: number;
  readonly observedAfterMs?: number;
  readonly claimedEffectiveAtMs?: number;
  /** Date-only official claim; no instant or timezone is inferred. */
  readonly claimedEffectiveDate?: string;
  readonly estimatedEffectiveAtMs?: number;
  readonly method: string;
  readonly evidenceJson?: string;
  readonly recordedAtMs: number;
}

export interface LaunchInput {
  readonly id: string;
  readonly deviceId?: string;
  readonly runId: string;
  readonly anchor: string;
  readonly source: string;
  readonly launchedAtMs: number;
  readonly refreshStatus?: string;
  readonly heartbeatAtMs?: number;
  readonly closedAtMs?: number;
  readonly provenanceJson?: string;
}

/**
 * Structural session-event evidence (Phase i contract): extracts
 * only allowlisted fields from a source message row — error type,
 * integer HTTP-like status, kind, model/previous model, and the
 * created/updated/completed times that actually exist. Message
 * content, raw payloads and personal IDs are never copied; a
 * free-text mention of 429 or a quota error name is NOT evidence.
 */
export interface SessionEvidence {
  readonly kind: string;
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
  readonly completedAtMs?: number;
  readonly errorType?: string;
  readonly errorStatus?: number;
  readonly modelId?: string;
  readonly previousModelId?: string;
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function shortString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 && v.length <= 200 ? v : undefined;
}

export function extractSessionEvidence(row: {
  readonly type: string;
  readonly dataJson: string;
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
}): SessionEvidence | undefined {
  if (row.type !== "assistant" && row.type !== "idle" && row.type !== "model-switched") {
    return undefined;
  }
  // Bound before parsing: a huge source payload must not be materialized
  // just to read a few structural fields.
  if (typeof row.dataJson !== "string" || row.dataJson.length > MAX_EVIDENCE_JSON) {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(row.dataJson);
  } catch {
    return undefined;
  }
  if (!isRecordValue(data)) return undefined;
  const error = isRecordValue(data["error"]) ? data["error"] : undefined;
  const time = isRecordValue(data["time"]) ? data["time"] : undefined;
  const modelRef = (v: unknown): string | undefined =>
    shortString(v) ?? (isRecordValue(v) ? shortString(v["id"]) : undefined);
  const statusRaw = error?.["status"];
  const completedRaw = time?.["completed"];
  return {
    kind: row.type,
    timeCreatedMs: row.timeCreatedMs,
    timeUpdatedMs: row.timeUpdatedMs,
    ...(typeof completedRaw === "number" && Number.isSafeInteger(completedRaw) && completedRaw >= 0
      ? { completedAtMs: completedRaw }
      : {}),
    ...(shortString(error?.["type"]) !== undefined ? { errorType: shortString(error?.["type"]) } : {}),
    ...(typeof statusRaw === "number" && Number.isInteger(statusRaw) && statusRaw >= 100 && statusRaw <= 599
      ? { errorStatus: statusRaw }
      : {}),
    ...(modelRef(data["model"]) !== undefined
      ? { modelId: modelRef(data["model"]) }
      : modelRef(data["modelID"]) !== undefined
        ? { modelId: modelRef(data["modelID"]) }
        : {}),
    ...(modelRef(data["previous"]) !== undefined
      ? { previousModelId: modelRef(data["previous"]) }
      : {}),
  };
}
