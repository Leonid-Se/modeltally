// Phase ii observation/payload foundation (pure contracts): bounded
// public-payload retention defaults owner-confirmed in issue #20,
// structural session-event evidence extraction (allowlist only), and
// the record shapes stored by the sidecar Phase ii tables. Rules
// interpretation (Phase iii) and the release observer (Phase iv)
// consume these contracts; nothing here writes or fetches.

export const PAYLOAD_BLOB_MAX_BYTES = 4 * 1024 * 1024;
export const PAYLOAD_BLOB_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const PAYLOAD_BLOB_BUDGET_BYTES = 512 * 1024 * 1024;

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
  const budget = opts?.budgetBytes ?? PAYLOAD_BLOB_BUDGET_BYTES;
  const evict: string[] = [];
  let total = 0;
  const live: PayloadBlobMeta[] = [];
  for (const blob of blobs) {
    if (blob.retentionExpiresAtMs !== undefined && blob.retentionExpiresAtMs <= nowMs) {
      evict.push(blob.id);
    } else {
      live.push(blob);
      total += blob.byteSize;
    }
  }
  live.sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const blob of live) {
    if (total <= budget) break;
    evict.push(blob.id);
    total -= blob.byteSize;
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
    ...(typeof completedRaw === "number" && Number.isSafeInteger(completedRaw)
      ? { completedAtMs: completedRaw }
      : {}),
    ...(shortString(error?.["type"]) !== undefined ? { errorType: shortString(error?.["type"]) } : {}),
    ...(typeof statusRaw === "number" && Number.isSafeInteger(statusRaw)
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
