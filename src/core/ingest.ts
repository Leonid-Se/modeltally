// Ingest use-case: append-only raw revisions from the read-only
// source, chunked by rowid cursor, each chunk + cursor in one sidecar
// transaction (a crash mid-chunk rolls both back). Tail recheck
// re-reads the last window of rowids for in-place updates. A changed
// source fingerprint forces a full resync (dedupe by raw hash keeps it
// idempotent). Dry-run computes the plan without writing.

import { createHash } from "node:crypto";
import type { DeviceId } from "../domain/identity.js";
import type { SidecarDatabase } from "../storage/port.js";
import {
  NORM_GENERATION,
  TokenNormError,
  normalizeGoTokens,
} from "./token-shape-go.js";
import type {
  IngestStorePort,
  MessageRevisionInput,
  SourceFingerprint,
  SourceMessageRow,
  SourceReaderPort,
} from "./ports.js";

export interface IngestOptions {
  readonly chunkSize?: number;
  readonly tailRecheck?: number;
  readonly dryRun?: boolean;
  /** Force a full resync pass (periodic audit backstop for clock-skewed updates). */
  readonly fullResync?: boolean;
  /** Page size for the updated-since tail pass (default 1000). */
  readonly updatedBatchSize?: number;
  /** Owner retention: drop raw message JSON older than this many days.
   * Default: keep forever. Only revisions with a current norm row are
   * eligible, so renorm-from-stored-raw still works where it is needed. */
  readonly rawDataRetentionDays?: number;
}

/** Cutoff for raw-data retention; a very long retention clamps to 0. */
export function rawDataCutoffMs(days: number, nowMs: number): number {
  return Math.max(0, nowMs - days * 86_400_000);
}

export interface IngestReport {
  readonly dryRun: boolean;
  readonly fingerprintChanged: boolean;
  readonly messagesRead: number;
  readonly revisionsInserted: number;
  readonly revisionsUnchanged: number;
  readonly sessionsUpserted: number;
  readonly normErrors: number;
  readonly revokedRevisions: number;
  readonly revocationWarning?: string;
  /** Stored raw message JSON dropped by the owner's retention setting. */
  readonly rawDataEvicted: number;
  readonly cursorRowid: number;
  readonly fingerprint: SourceFingerprint;
}

interface ParsedRow {
  readonly row: SourceMessageRow;
  readonly revision: Omit<MessageRevisionInput, "deviceId">;
  readonly normOk: boolean;
}

function parseRow(row: SourceMessageRow): ParsedRow {
  let data: Record<string, unknown> = {};
  let jsonMalformed = false;
  try {
    const parsed: unknown = JSON.parse(row.dataJson);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    } else {
      jsonMalformed = true;
    }
  } catch {
    jsonMalformed = true;
  }
  const model = (data["model"] ?? {}) as Record<string, unknown>;
  const providerId = typeof model["providerID"] === "string" ? model["providerID"] : undefined;
  const modelId = typeof model["id"] === "string" ? model["id"] : undefined;
  const variant = typeof model["variant"] === "string" ? model["variant"] : undefined;
  const costRaw = data["cost"];
  const storedCostText =
    typeof costRaw === "number" && Number.isFinite(costRaw) ? String(costRaw) : undefined;

  let tokenCounts: MessageRevisionInput["tokenCounts"] = [];
  // Malformed JSON is a norm error (never a silent zero-priced row).
  let normStatus: "ok" | "error" = jsonMalformed ? "error" : "ok";
  const rawTokens = data["tokens"];
  try {
    if (rawTokens !== undefined && rawTokens !== null) {
      tokenCounts = normalizeGoTokens(rawTokens).map((t) => ({
        kind: t.kind,
        unit: t.unit,
        count: t.count,
      }));
    }
  } catch (err) {
    if (err instanceof TokenNormError) {
      normStatus = "error";
    } else {
      throw err;
    }
  }
  // Absent tokens on a non-error assistant row is unknown semantics,
  // never a silent zero: a billed generation records usage, so a
  // missing field means the shape changed or the row is incomplete.
  // Error turns legitimately carry no usage, and compaction rows
  // routinely lack tokens in the source — both stay ok/no-usage.
  if (
    (rawTokens === undefined || rawTokens === null ||
      (typeof rawTokens === "object" && !Array.isArray(rawTokens) && Object.keys(rawTokens).length === 0)) &&
    row.type === "assistant" &&
    data["error"] == null &&
    normStatus === "ok"
  ) {
    normStatus = "error";
  }
  const rawHash = createHash("sha256").update(row.dataJson).digest("hex");
  return {
    row,
    normOk: normStatus === "ok",
    revision: {
      messageId: row.id,
      srcRowid: row.rowid,
      sessionId: row.sessionId,
      sourceType: row.type,
      seq: row.seq,
      timeCreatedMs: row.timeCreatedMs,
      timeUpdatedMs: row.timeUpdatedMs,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(storedCostText !== undefined ? { storedCostText } : {}),
      rawDataJson: row.dataJson,
      rawHash,
      normVersion: NORM_GENERATION,
      normStatus,
      tokenCounts,
    },
  };
}

function identityJsonOf(fp: SourceFingerprint): string {
  return JSON.stringify({
    schemaHash: fp.schemaHash,
    userVersion: fp.userVersion,
    headerSchemaCookie: fp.headerSchemaCookie,
    fileInode: fp.fileInode,
  });
}

function changeJsonOf(fp: SourceFingerprint): string {
  return JSON.stringify({
    walHash: fp.walHash,
    walSize: fp.walSize,
    fileSize: fp.fileSize,
    dataVersion: fp.dataVersion,
    headerChangeCounter: fp.headerChangeCounter,
  });
}

function parseIdentity(json: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    return typeof parsed["schemaHash"] === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Identity vs change: schema/file identity changes force a full
 * resync; WAL hash, file size and counters are change signals only
 * and must NOT reset the rowid cursor on a live database.
 */
function sourceIdentityChanged(
  storedIdentity: Record<string, unknown>,
  current: SourceFingerprint,
): boolean {
  return (
    storedIdentity["schemaHash"] !== current.schemaHash ||
    storedIdentity["userVersion"] !== current.userVersion ||
    storedIdentity["headerSchemaCookie"] !== current.headerSchemaCookie ||
    storedIdentity["fileInode"] !== current.fileInode
  );
}

export function runIngest(input: {
  readonly reader: SourceReaderPort;
  readonly database: SidecarDatabase;
  readonly store: IngestStorePort;
  readonly deviceId: DeviceId;
  readonly options?: IngestOptions;
}): IngestReport {
  const chunkSize = input.options?.chunkSize ?? 500;
  const tailRecheck = input.options?.tailRecheck ?? 300;
  const dryRun = input.options?.dryRun ?? false;
  const rawDataRetentionDays = input.options?.rawDataRetentionDays;
  if (rawDataRetentionDays !== undefined &&
      (!Number.isFinite(rawDataRetentionDays) || rawDataRetentionDays < 0)) {
    throw new RangeError("ingest: rawDataRetentionDays must be a non-negative finite number");
  }

  return input.reader.withSnapshot((reader) => {
    const fingerprint = reader.fingerprint();

    let cursor = 0;
    let fingerprintChanged = false;
    let watermark = 0;
    const state = input.database.transaction((tx) =>
      input.store.getIngestState(tx, input.deviceId),
    );
    const hadState = state !== undefined;
    if (state !== undefined) {
      cursor = state.cursorRowid;
      watermark = state.updatedWatermarkMs;
      const identity = parseIdentity(state.identityJson);
      fingerprintChanged =
        identity === undefined ? true : sourceIdentityChanged(identity, fingerprint);
      if (fingerprintChanged) watermark = 0;
      if (state.lastFullResyncAt === -1) {
        fingerprintChanged = true;
        watermark = 0;
      }
    }
    if (fingerprintChanged) {
      cursor = 0; // identity changed: full resync (raws dedupe by hash)
    }
    if (input.options?.fullResync === true) {
      fingerprintChanged = true;
      cursor = 0;
      watermark = 0;
    }
    // VACUUM-style rowid renumbering can shrink max(rowid) below the
    // stored cursor at unchanged identity -> treat as identity change.
    if (!fingerprintChanged && cursor > 0 && reader.maxRowid() < cursor) {
      fingerprintChanged = true;
      cursor = 0;
      watermark = 0;
    }
    // Watermark BEFORE this run: the updated-since tail must start
    // from the previous watermark, not the one advanced by new rows
    // read in this run (otherwise older in-place updates are missed).
    const watermarkBefore = watermark;
    // Crash safety for the revoke audit: while a fingerprint-changed
    // resync is in flight, chunk commits must NOT overwrite the stored
    // identity with the new one. If the process dies mid-resync, the
    // next run still sees the old identity, re-detects the change and
    // re-runs the full pass including the revoke audit. The new
    // identity is persisted only by the post-audit transaction below.
    const preservedIdentityJson =
      fingerprintChanged && state !== undefined ? state.identityJson : undefined;
    if (fingerprintChanged && !dryRun) {
      input.database.transaction((tx) =>
        input.store.setIngestState(tx, input.deviceId, {
          cursorRowid: 0,
          updatedWatermarkMs: 0,
          identityJson: preservedIdentityJson ?? identityJsonOf(fingerprint),
          changeJson: changeJsonOf(fingerprint),
          lastFullResyncAt: -1,
        }),
      );
    }

    let messagesRead = 0;
    let revisionsInserted = 0;
    let revisionsUnchanged = 0;
    let sessionsUpserted = 0;
    const normErrorMessages = new Set<string>();
    const sessionCache = new Set<string>();
    const plannedHashKeys = new Set<string>();

    const applyRows = (rows: SourceMessageRow[], newCursor: number): void => {
      const parsed = rows.map(parseRow);
      for (const p of parsed) {
        if (!p.normOk) normErrorMessages.add(p.row.id);
        if (p.row.timeUpdatedMs > watermark) watermark = p.row.timeUpdatedMs;
      }
      if (dryRun) {
        // Plan only: count inserts against a read of the store, and
        // dedupe rows seen twice within this run (cursor + tail).
        const existing = input.database.transaction((tx) =>
          parsed.map((p) => input.store.latestRawHash(tx, input.deviceId, p.revision.messageId)),
        );
        parsed.forEach((p, i) => {
          const key = `${p.revision.messageId}\u0000${p.revision.rawHash}`;
          if (existing[i] === p.revision.rawHash || plannedHashKeys.has(key)) {
            revisionsUnchanged++;
          } else {
            revisionsInserted++;
            plannedHashKeys.add(key);
          }
        });
        return;
      }
      input.database.transaction((tx) => {
        for (const p of parsed) {
          const inserted = input.store.insertRevision(tx, {
            ...p.revision,
            deviceId: input.deviceId,
          });
          if (inserted) revisionsInserted++;
          else revisionsUnchanged++;
        }
        for (const p of parsed) {
          if (!sessionCache.has(p.row.sessionId)) {
            sessionCache.add(p.row.sessionId);
            const session = reader.readSession(p.row.sessionId);
            if (session !== undefined) {
              input.store.upsertSession(tx, input.deviceId, session);
              sessionsUpserted++;
            }
          }
        }
        input.store.setIngestState(tx, input.deviceId, {
          cursorRowid: newCursor,
          updatedWatermarkMs: watermark,
          identityJson: preservedIdentityJson ?? identityJsonOf(fingerprint),
          changeJson: changeJsonOf(fingerprint),
        });
      });
    };

    // Main cursor pass, chunk by chunk.
    let after = cursor;
    for (;;) {
      const rows = reader.readMessages(after, chunkSize);
      if (rows.length === 0) break;
      messagesRead += rows.length;
      const lastRowid = rows[rows.length - 1]?.rowid ?? after;
      applyRows(rows, lastRowid);
      after = lastRowid;
      if (rows.length < chunkSize) break;
    }

    // Tail recheck: rows at/below the cursor may have been updated in
    // place (streaming completion). Two nets, deduped by raw hash:
    // last-N by rowid, and rows updated since the watermark (1h
    // overlap). The watermark pass catches old-row updates whose
    // time_updated advanced; clock-skewed timestamps older than the
    // overlap remain a known limitation (periodic full audit is the
    // backstop, not implemented in phase 0).
    if (tailRecheck > 0 && after > 0) {
      const tailRows = reader.readLastMessages(tailRecheck);
      if (tailRows.length > 0) {
        messagesRead += tailRows.length;
        applyRows(tailRows, after);
      }
      // On identity resync (or the very first run) the main pass
      // already read everything; the updated-since pass is only for
      // cursor-retained runs with prior state. Paginate by
      // (time_updated, rowid) until exhausted: a single capped
      // batch would permanently skip rows beyond the cap.
      if (!fingerprintChanged && hadState) {
        const batchSize = input.options?.updatedBatchSize ?? 1000;
        let updMs = Math.max(0, watermarkBefore - 3600_000);
        let updRowid = 0;
        for (;;) {
          const updatedRows = reader.readMessagesUpdatedSince(updMs, updRowid, batchSize);
          if (updatedRows.length === 0) break;
          messagesRead += updatedRows.length;
          applyRows(updatedRows, after);
          const last = updatedRows[updatedRows.length - 1];
          if (last === undefined) break;
          updMs = last.timeUpdatedMs;
          updRowid = last.rowid;
          if (updatedRows.length < batchSize) break;
        }
      }
    }

    // Reconcile source keys on every write ingest: revisions whose
    // source rows were deleted are marked revoked.
    // Revoked rows STAY in quota facts (the provider billed them);
    // the flag marks active-content divergence only. Append-only
    // history is preserved; revocation is a flag, not deletion.
    let revokedRevisions = 0;
    let revocationWarning: string | undefined;
    let revocationAt: number | undefined;
    let revocationCompleted = false;
    if (!dryRun) {
      // Paged read: one unbounded query on a large source is not.
      const keys: Array<{ messageId: string; srcRowid: number }> = [];
      const KEY_PAGE = 10_000;
      for (let after = 0;;) {
        const page = reader.readUsageKeys(after, KEY_PAGE);
        keys.push(...page);
        if (page.length < KEY_PAGE) break;
        const next = page[page.length - 1]?.srcRowid ?? 0;
        if (next <= after) break; // defensive: never loop on a stuck cursor
        after = next;
      }
      const reconciliation = input.database.transaction((tx) => {
        const activeRevisions = input.store.countActiveRevisions(tx, input.deviceId);
        if (keys.length === 0 && activeRevisions > 0) {
          return {
            warning:
              `source returned no usage keys but ${activeRevisions} active revisions exist for this device; skipping revocation (wrong --db or empty snapshot?)`,
          };
        }
        const revokedAt = Date.now();
        return {
          revoked: input.store.revokeMissingRevisions(tx, input.deviceId, keys, revokedAt),
          revokedAt,
        };
      });
      if ("warning" in reconciliation) {
        revocationWarning = reconciliation.warning;
      } else {
        revokedRevisions = reconciliation.revoked;
        revocationAt = reconciliation.revokedAt;
        revocationCompleted = true;
      }
    }
    if (!dryRun && fingerprintChanged) {
      // Renorm from stored raw: revisions whose source rows are gone
      // (revoked above) still carry raw_data in the sidecar, so their
      // current-generation norm can be rebuilt without the source.
      // The norm attaches by revision id (insertNormForRevision),
      // never by re-inserting the revision: sanitized/damaged raw
      // would recompute to a different hash and spawn a false revision.
      let afterRevisionId = "";
      for (;;) {
        const missing = input.database.transaction((tx) =>
          input.store.listRevisionsMissingNorm(tx, input.deviceId, NORM_GENERATION, afterRevisionId, 1000),
        );
        if (missing.length === 0) break;
        input.database.transaction((tx) => {
          for (const m of missing) {
            const parsed = parseRow({
              rowid: m.srcRowid,
              id: m.messageId,
              sessionId: m.sessionId,
              type: m.sourceType,
              seq: m.seq,
              timeCreatedMs: m.timeCreatedMs,
              timeUpdatedMs: m.timeUpdatedMs,
              dataJson: m.rawDataJson,
            });
            if (!parsed.normOk) normErrorMessages.add(m.messageId);
            // Attach by revision id, never via insertRevision: stored
            // raw may be sanitized empty or damaged, so its recomputed
            // hash need not match the revision's hash — going through
            // insertRevision could create a false new revision and
            // supersede the original priced fact out of display.
            input.store.insertNormForRevision(
              tx,
              m.revisionId,
              parsed.revision.normVersion,
              parsed.revision.normStatus,
              parsed.revision.tokenCounts,
            );
          }
        });
        afterRevisionId = missing[missing.length - 1]?.revisionId ?? afterRevisionId;
        if (missing.length < 1000) break;
      }
      input.database.transaction((tx) =>
        input.store.setIngestState(tx, input.deviceId, {
          cursorRowid: after,
          updatedWatermarkMs: watermark,
          identityJson: identityJsonOf(fingerprint),
          changeJson: changeJsonOf(fingerprint),
          ...(fingerprintChanged && revocationCompleted && revocationAt !== undefined
            ? { lastFullResyncAt: revocationAt }
            : {}),
        }),
      );
    }

    const rawDataEvicted =
      dryRun || rawDataRetentionDays === undefined
        ? 0
        : input.database.transaction((tx) =>
            // Clamp: a very long retention is "keep everything old",
            // never a negative cutoff the store must reject.
            input.store.evictRawData(tx, rawDataCutoffMs(rawDataRetentionDays, Date.now())),
          );

    return {
      dryRun,
      fingerprintChanged,
      messagesRead,
      revisionsInserted,
      revisionsUnchanged,
      sessionsUpserted,
      normErrors: normErrorMessages.size,
      revokedRevisions,
      ...(revocationWarning !== undefined ? { revocationWarning } : {}),
      rawDataEvicted,
      cursorRowid: after,
      fingerprint,
    };
  });
}
