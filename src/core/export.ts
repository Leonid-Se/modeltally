// Versioned export envelope: schema version, device id, cursor,
// timestamp and checksum. Payloads are sanitized by the store layer
// (no raw prompts, titles or paths). Import is idempotent by entity
// id / unique key — re-importing the same envelope inserts nothing.

import type { DeviceId } from "../domain/identity.js";

/**
 * v3: payloads may contain partial pricing rows (completeness in
 * msg_cost.lines_json). Written by current code; v2 envelopes
 * (full-only payloads) remain readable. Old binaries verify only
 * their own version and fail closed on v3 (design §10).
 */
export const EXPORT_SCHEMA_VERSION = 3;
export const EXPORT_SCHEMA_VERSION_LEGACY = 2;

export interface ExportEnvelope {
  readonly schemaVersion: number;
  readonly deviceId: DeviceId;
  readonly cursor: string;
  readonly exportedAtMs: number;
  readonly payloadChecksum: string;
  readonly payload: unknown;
}

export type Hasher = (text: string) => string;

function checksumInput(envelope: {
  readonly schemaVersion: number;
  readonly deviceId: string;
  readonly cursor: string;
  readonly exportedAtMs: number;
  readonly payload: unknown;
}): string {
  // Checksum covers header + payload, so header tampering is detected.
  return JSON.stringify({
    schemaVersion: envelope.schemaVersion,
    deviceId: envelope.deviceId,
    cursor: envelope.cursor,
    exportedAtMs: envelope.exportedAtMs,
    payload: envelope.payload,
  });
}

export function buildExportEnvelope(input: {
  readonly deviceId: DeviceId;
  readonly cursor: string;
  readonly exportedAtMs: number;
  readonly payload: unknown;
  readonly hash: Hasher;
}): ExportEnvelope {
  const base = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    deviceId: input.deviceId,
    cursor: input.cursor,
    exportedAtMs: input.exportedAtMs,
    payload: input.payload,
  };
  return { ...base, payloadChecksum: input.hash(checksumInput(base)) };
}

export function verifyExportEnvelope(
  envelope: ExportEnvelope,
  hash: Hasher,
): boolean {
  return (
    (envelope.schemaVersion === EXPORT_SCHEMA_VERSION ||
      envelope.schemaVersion === EXPORT_SCHEMA_VERSION_LEGACY) &&
    envelope.payloadChecksum === hash(checksumInput(envelope))
  );
}

/** Dedupes records by string id, keeping the first occurrence. */
export function dedupeById<T extends { readonly id: string }>(
  records: readonly T[],
  existingIds: ReadonlySet<string>,
): T[] {
  const seen = new Set(existingIds);
  const out: T[] = [];
  for (const record of records) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    out.push(record);
  }
  return out;
}
