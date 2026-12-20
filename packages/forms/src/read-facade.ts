// Narrow read-only boundary for the forms server (design §2.2): one
// read-only open attempt (create:false, readOnly:true), no retry loop,
// no writes, no paths in diagnostics. The facade wraps the concrete
// sidecar store but exposes read methods only; the HTTP layer never
// sees write-capable helpers or CLI dispatch.

import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  openSidecar, type OpenedSidecar,
} from "../../../src/adapters/sidecar/sidecar.js";
import {
  SchemaGateError, schemaGate,
} from "../../../src/adapters/opencode-db/reader.js";
import { isOpaqueId, type Section, type SidecarStatusData, type SourceStatusData } from "./contract.js";
import {
  knownSection, makeError, makeUnknown, unknownSection,
} from "./envelope.js";

export type SidecarDiagnosticCode =
  | "sidecar_missing" | "sidecar_busy" | "unsupported_layout" | "io_failed";

/** Map an open failure to a safe diagnostic code (never echo text). */
export function classifySidecarOpenError(err: unknown, fileExists: boolean): SidecarDiagnosticCode {
  if (!fileExists) return "sidecar_missing";
  const message = err instanceof Error ? err.message : "";
  if (/locked|busy/i.test(message)) return "sidecar_busy";
  if (/unsupported layout|incompatible/i.test(message)) return "unsupported_layout";
  if (/schema not initialized/i.test(message)) return "io_failed";
  if (/unable to open|no such file|does not exist|ENOENT/i.test(message)) return "sidecar_missing";
  return "io_failed";
}

type SourceCheck =
  | { readonly kind: "not_configured" }
  | { readonly kind: "passed" }
  | { readonly kind: "failed"; readonly code: "source_missing" | "schema_gate_failed" | "io_failed" };

function checkSource(sourcePath: string | undefined, configured: boolean): SourceCheck {
  if (!configured || sourcePath === undefined) return { kind: "not_configured" };
  if (!existsSync(sourcePath)) return { kind: "failed", code: "source_missing" };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sourcePath, { readOnly: true, open: true });
    schemaGate(db);
    return { kind: "passed" };
  } catch (err) {
    if (err instanceof SchemaGateError) return { kind: "failed", code: "schema_gate_failed" };
    return { kind: "failed", code: "io_failed" };
  } finally {
    db?.close();
  }
}

export interface FormsReadPort {
  /** Safe diagnostic cause when the sidecar could not be opened. */
  readonly sidecarError: SidecarDiagnosticCode | undefined;
  sourceSection(nowMs: number): Section<SourceStatusData>;
  sidecarSection(nowMs: number): Section<SidecarStatusData>;
  close(): void;
}

export interface OpenFormsReadOptions {
  readonly sidecarPath: string;
  readonly sourcePath?: string;
  /** True when a source was explicitly configured (flag/config). */
  readonly sourceConfigured: boolean;
}

export function openFormsReadPort(options: OpenFormsReadOptions): FormsReadPort {
  const source = checkSource(options.sourcePath, options.sourceConfigured);
  let opened: OpenedSidecar | undefined;
  let sidecarError: SidecarDiagnosticCode | undefined;
  try {
    opened = openSidecar(options.sidecarPath, { create: false, readOnly: true });
  } catch (err) {
    sidecarError = classifySidecarOpenError(err, existsSync(options.sidecarPath));
  }

  const port: FormsReadPort = {
    sidecarError,
    sourceSection(nowMs) {
      const opts = {
        asOfMs: nowMs, generatedAtMs: nowMs,
        provenance: { sourceKinds: ["local_config"] as const },
      };
      if (source.kind === "passed") {
        return knownSection(
          { sourceLabel: "OpenCode database", schemaGate: "passed" },
          { ...opts, freshness: "not_applicable" },
        );
      }
      if (source.kind === "failed") {
        return unknownSection(
          [makeUnknown("source", "request_failed")],
          { ...opts, error: makeError(source.code) },
        );
      }
      return unknownSection([makeUnknown("source", "no_source")], opts);
    },
    sidecarSection(nowMs) {
      const opts = {
        asOfMs: nowMs, generatedAtMs: nowMs,
        provenance: { sourceKinds: ["sidecar"] as const },
      };
      if (opened === undefined || sidecarError !== undefined) {
        return unknownSection(
          [makeUnknown("sidecar", "request_failed")],
          { ...opts, error: makeError(sidecarError ?? "io_failed") },
        );
      }
      const deviceId = opened.database.transaction((tx) => opened.store.deviceId(tx));
      let sizeBytes: string | undefined;
      try {
        sizeBytes = String(statSync(options.sidecarPath).size);
      } catch { /* size is optional */ }
      return knownSection<SidecarStatusData>(
        {
          layout: "current",
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          ...(deviceId !== undefined && isOpaqueId(deviceId) ? { deviceId } : {}),
          integrityCheck: "not_checked",
          foreignKeyCheck: "not_checked",
        },
        { ...opts, freshness: "not_applicable" },
      );
    },
    close() {
      try { opened?.database.close(); } catch { /* already closed */ }
    },
  };
  return port;
}
