// F6 transfer artifacts (design §3 F6): launch-selected files are
// read exactly once at startup into memory and never re-read per
// request. Paths and filenames exist only in the operator's launch
// configuration — DTOs carry validated ids, fixed generic labels
// and allowlisted parsed summaries only. A failing artifact marks
// only its own section unknown with a safe error code; it never
// stops the server. Validation order is fixed (§3 F6): existence/
// readability, JSON + integer version, supported-version priority,
// header/payload shape + safe timestamps, checksum presence/format,
// checksum verification — then, and only then, a known preview.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  countOf, isArtifactId, isOpaqueId,
  type ErrorCode, type ExportPreviewView, type ImportPreviewView,
  type ImportReportView, type Section,
} from "./contract.js";
import {
  aggregateEnvelope, knownSection, makeError, makeUnknown, partialSection,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import {
  buildExportEnvelope, verifyExportEnvelope,
  EXPORT_SCHEMA_VERSION, EXPORT_SCHEMA_VERSION_LEGACY,
  type ExportEnvelope,
} from "../../../src/core/export.js";

export const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
export const ARTIFACT_LABELS: Readonly<Record<ArtifactKind, string>> = {
  envelope: "Transfer artifact",
  report: "Import report artifact",
};

export type ArtifactKind = "envelope" | "report";

export interface ArtifactSelection {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly path: string;
}

export interface LoadedArtifact {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly label: string;
  /** Set when launch loading or validation failed (safe code only). */
  readonly errorCode?: ErrorCode;
  readonly preview?: ImportPreviewView;
  readonly report?: ImportReportView;
}

/**
 * Validate launch selections collected from repeatable
 * `--transfer <id>=<path>` / `--report <id>=<path>` argv flags.
 * Ids must match the launch pattern and be unique across both
 * flags; failures throw generic messages (no path or value echo).
 */
export function validateArtifactSelections(
  selections: readonly ArtifactSelection[],
): readonly ArtifactSelection[] {
  const seen = new Set<string>();
  for (const sel of selections) {
    if (!isArtifactId(sel.id)) {
      throw new Error("forms serve: artifact id must match ^[a-z][a-z0-9_-]{0,31}$");
    }
    if (seen.has(sel.id)) {
      throw new Error("forms serve: artifact ids must be unique across --transfer and --report");
    }
    seen.add(sel.id);
    if (sel.path === "") {
      throw new Error("forms serve: artifact selection requires <id>=<path>");
    }
  }
  return selections;
}

/** Parse one raw `<id>=<path>` flag value (path may contain "="). */
export function parseArtifactFlagValue(
  kind: ArtifactKind,
  raw: string,
): ArtifactSelection {
  const eq = raw.indexOf("=");
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error("forms serve: artifact selection requires <id>=<path>");
  }
  return validateArtifactSelections([
    { id: raw.slice(0, eq), kind, path: raw.slice(eq + 1) },
  ])[0] as ArtifactSelection;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function safeCountValue(v: unknown): string | undefined {
  if (typeof v === "number") {
    return Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
  }
  if (typeof v === "string" && /^(0|[1-9][0-9]*)$/.test(v)) return v;
  return undefined;
}

type EnvelopeValidation =
  | { readonly ok: true; readonly view: ImportPreviewView }
  | { readonly ok: false; readonly code: ErrorCode };

/**
 * Fixed-order envelope validation (§3 F6). Pure over the in-memory
 * artifact text; never touches the filesystem or the sidecar, and
 * never predicts an import result.
 */
export function validateEnvelopeText(text: string): EnvelopeValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, code: "artifact_invalid" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "artifact_invalid" };
  const version = parsed["schemaVersion"];
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    return { ok: false, code: "artifact_invalid" };
  }
  if (version !== EXPORT_SCHEMA_VERSION && version !== EXPORT_SCHEMA_VERSION_LEGACY) {
    // Unsupported versions are refused before any shape/checksum work.
    return { ok: false, code: "artifact_version_unsupported" };
  }
  const deviceId = parsed["deviceId"];
  const cursor = parsed["cursor"];
  const exportedAtMs = parsed["exportedAtMs"];
  const payload = parsed["payload"];
  if (typeof exportedAtMs !== "number" || !Number.isSafeInteger(exportedAtMs) ||
      exportedAtMs < 0) {
    return { ok: false, code: "artifact_unsafe_timestamp" };
  }
  if (typeof deviceId !== "string" || !isOpaqueId(deviceId) ||
      typeof cursor !== "string" || cursor.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(cursor) ||
      !isRecord(payload)) {
    return { ok: false, code: "artifact_invalid" };
  }
  const counts: { entity: string; count: string }[] = [];
  for (const [entity, rows] of Object.entries(payload)) {
    if (!Array.isArray(rows)) return { ok: false, code: "artifact_invalid" };
    counts.push({ entity, count: String(rows.length) });
  }
  counts.sort((a, b) => a.entity.localeCompare(b.entity));
  const checksum = parsed["payloadChecksum"];
  if (checksum === undefined) return { ok: false, code: "artifact_checksum_missing" };
  if (typeof checksum !== "string" || !/^[0-9a-f]{64}$/.test(checksum)) {
    return { ok: false, code: "artifact_checksum_malformed" };
  }
  const envelope: ExportEnvelope = {
    schemaVersion: version,
    deviceId: deviceId as ExportEnvelope["deviceId"],
    cursor,
    exportedAtMs,
    payloadChecksum: checksum,
    payload,
  };
  if (!verifyExportEnvelope(envelope, sha256Hex)) {
    return { ok: false, code: "artifact_checksum_mismatch" };
  }
  return {
    ok: true,
    view: {
      schemaVersion: version as 2 | 3,
      sourceDeviceId: deviceId,
      ...(cursor !== "" ? { cursor } : {}),
      counts,
      importCommand: "modeltally import --file <file> --sidecar <sidecar> --db <db>",
    },
  };
}

type ReportValidation =
  | { readonly ok: true; readonly view: ImportReportView }
  | { readonly ok: false; readonly code: ErrorCode };

/**
 * CLI success-report projection: source device, cursor and the
 * inserted/dropped counts exactly as reported. No preview matching
 * is inferred from cursor or device equality.
 */
export function validateReportText(text: string): ReportValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, code: "artifact_invalid" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "artifact_invalid" };
  const sourceRaw = parsed["sourceDeviceId"];
  const sourceDeviceId = typeof sourceRaw === "string" && isOpaqueId(sourceRaw)
    ? sourceRaw : undefined;
  const cursorRaw = parsed["cursor"];
  const cursor = typeof cursorRaw === "string" && cursorRaw.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(cursorRaw) && cursorRaw !== ""
    ? cursorRaw : undefined;
  let imported: ImportReportView["imported"];
  if (parsed["imported"] !== undefined) {
    if (!isRecord(parsed["imported"])) return { ok: false, code: "artifact_invalid" };
    imported = Object.entries(parsed["imported"]).flatMap(([table, count]) => {
      const value = safeCountValue(count);
      return value === undefined ? [] : [{ table, count: value }];
    }).sort((a, b) => a.table.localeCompare(b.table));
  }
  return {
    ok: true,
    view: {
      ...(sourceDeviceId !== undefined ? { sourceDeviceId } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(imported !== undefined ? { imported } : {}),
    },
  };
}

/**
 * Read each selected artifact exactly once. Launch-level failures
 * (missing, non-regular, wrong extension, oversized, unreadable)
 * become that artifact's safe error code; the server still starts.
 */
export function loadArtifacts(
  selections: readonly ArtifactSelection[],
): readonly LoadedArtifact[] {
  validateArtifactSelections(selections);
  return selections.map((sel): LoadedArtifact => {
    const base = { id: sel.id, kind: sel.kind, label: ARTIFACT_LABELS[sel.kind] };
    let stat;
    try {
      stat = statSync(sel.path);
    } catch {
      return { ...base, errorCode: "artifact_missing" };
    }
    if (!stat.isFile()) return { ...base, errorCode: "artifact_unreadable" };
    if (extname(sel.path).toLowerCase() !== ".json") {
      return { ...base, errorCode: "artifact_invalid" };
    }
    if (stat.size > ARTIFACT_MAX_BYTES) {
      return { ...base, errorCode: "artifact_invalid" };
    }
    let text: string;
    try {
      text = readFileSync(sel.path, "utf8");
    } catch {
      return { ...base, errorCode: "artifact_unreadable" };
    }
    if (sel.kind === "envelope") {
      const result = validateEnvelopeText(text);
      return result.ok
        ? { ...base, preview: result.view }
        : { ...base, errorCode: result.code };
    }
    const result = validateReportText(text);
    return result.ok
      ? { ...base, report: result.view }
      : { ...base, errorCode: result.code };
  });
}

export interface ExportCandidateInputs {
  readonly deviceId?: string | undefined;
  readonly cursor: string;
  readonly payload: Record<string, unknown>;
}

function sectionOpts(nowMs: number, extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions {
  return {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  };
}

/**
 * In-memory export candidate for one read snapshot. The payload
 * itself never leaves the server; only per-entity counts, the
 * candidate checksum and the fixed CLI template are projected.
 */
export function buildExportPreviewSection(
  nowMs: number,
  inputs: ExportCandidateInputs,
): Section<ExportPreviewView> {
  const counts = Object.entries(inputs.payload)
    .flatMap(([entity, rows]) =>
      Array.isArray(rows) ? [{ entity, count: countOf(rows.length) }] : [])
    .sort((a, b) => a.entity.localeCompare(b.entity));
  if (inputs.deviceId === undefined || !isOpaqueId(inputs.deviceId)) {
    // Counts stay known without an initialized installation, but no
    // candidate envelope or checksum exists to show.
    return partialSection<ExportPreviewView>(
      { counts, previewAtMs: nowMs },
      [makeUnknown("artifact", "not_recorded")],
      sectionOpts(nowMs),
    );
  }
  const envelope = buildExportEnvelope({
    deviceId: inputs.deviceId as ExportEnvelope["deviceId"],
    cursor: inputs.cursor,
    exportedAtMs: nowMs,
    payload: inputs.payload,
    hash: sha256Hex,
  });
  return knownSection<ExportPreviewView>({
    deviceId: inputs.deviceId,
    counts,
    cursor: inputs.cursor,
    previewAtMs: nowMs,
    payloadChecksum: envelope.payloadChecksum,
    exportCommand: "modeltally export --out <file> --sidecar <sidecar> --db <db>",
  }, sectionOpts(nowMs, {
    provenance: {
      sourceKinds: ["sidecar"],
      devices: [{ deviceId: inputs.deviceId, origin: "local" }],
    },
  }));
}

export function artifactErrorSection<T>(
  nowMs: number,
  artifactId: string,
  code: ErrorCode,
): Section<T> {
  return unknownSection([makeUnknown("artifact", "request_failed")], {
    ...sectionOpts(nowMs),
    error: makeError(code, { artifactId }),
  });
}

export function wrapTransferSection<T>(
  nowMs: number,
  data: { readonly section: string; readonly result: Section<T> },
  result: Section<T>,
): ReturnType<typeof aggregateEnvelope<{ section: string; result: Section<T> }>> {
  return aggregateEnvelope(data, [result], sectionOpts(nowMs));
}
