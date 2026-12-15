// SQLite sidecar adapter: implements SidecarStoragePort (driver port)
// and the core store ports. Schema v1 is created with
// CREATE TABLE IF NOT EXISTS and pinned by meta.schema_version; a
// mismatch fails explicitly (export first, then rebuild) instead of
// migrating silently. Scaled-integer money columns are TEXT so sums
// stay exact beyond 64-bit in JS bigint arithmetic.

import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createUlid, asDeviceId, type DeviceId, type EntityId } from "../../domain/identity.js";
import type { Plan, PlanVersion } from "../../domain/plans.js";
import {
  sanitizeRecordedUrl,
  type CatalogModel,
  type CatalogSnapshot,
  type RateEntry,
  type TimeMultiplierRule,
} from "../../core/catalog.js";
import type {
  CostRowInput,
  PricingAttemptInput,
  DecisionEventInput,
  OutcomeInput,
  StoredDecisionEvent,
  StoredOutcome,
  IngestState,
  MessageRevisionInput,
  PricedFact,
  ResidualObservationInput,
  SidecarStorePort,
  SourceSessionRow,
  StoredRevision,
  UnpricedByProviderRow,
  UserMessageFactInput,
  UserMessageFact,
  AssistantSignalFact,
} from "../../core/ports.js";
import type {
  SidecarDatabase,
  SidecarStorageOptions,
  SidecarStoragePort,
  SqlRow,
  SqlValue,
  StorageTransaction,
} from "../../storage/port.js";
import { PRICE_ALGO_VERSION } from "../../core/pricing.js";
import { GO_TOKEN_NORM_VERSION } from "../../core/token-shape-go.js";

export const SIDECAR_SCHEMA_VERSION = "2";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ingest_state (
  device_id TEXT PRIMARY KEY, cursor_rowid INTEGER NOT NULL,
  updated_watermark_ms INTEGER NOT NULL DEFAULT 0,
  identity_json TEXT NOT NULL DEFAULT '{}', change_json TEXT NOT NULL DEFAULT '{}',
  last_full_resync_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS src_session (
  device_id TEXT NOT NULL, id TEXT NOT NULL, project_id TEXT, parent_id TEXT,
  fork_session_id TEXT, fork_boundary TEXT,
  title TEXT, directory TEXT, agent TEXT, model_json TEXT,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  PRIMARY KEY (device_id, id)
);
CREATE TABLE IF NOT EXISTS src_message_revision (
  revision_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, message_id TEXT NOT NULL,
  src_rowid INTEGER NOT NULL, session_id TEXT NOT NULL, source_type TEXT NOT NULL,
  seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  provider_id TEXT, model_id TEXT, variant TEXT, stored_cost_text TEXT,
  raw_data TEXT NOT NULL, raw_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE (device_id, message_id, raw_hash)
);
CREATE INDEX IF NOT EXISTS src_msg_revision_message_idx
  ON src_message_revision (device_id, message_id);
CREATE INDEX IF NOT EXISTS src_msg_revision_session_idx
  ON src_message_revision (device_id, session_id);
CREATE TABLE IF NOT EXISTS revision_norm (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, norm_status TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version)
);
CREATE TABLE IF NOT EXISTS token_count (
  revision_id TEXT NOT NULL, norm_version TEXT NOT NULL,
  kind TEXT NOT NULL, unit TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version, kind, unit),
  FOREIGN KEY (revision_id, norm_version) REFERENCES revision_norm(revision_id, norm_version)
);
CREATE TABLE IF NOT EXISTS price_snapshot (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, content_hash TEXT NOT NULL,
  UNIQUE (source_kind, content_hash),
  CHECK (last_seen_at >= fetched_at)
);
CREATE TABLE IF NOT EXISTS price_rate (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, kind TEXT NOT NULL,
  unit TEXT NOT NULL, usd_micros_per_million INTEGER NOT NULL,
  tier_min_context INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (snapshot_id, provider_id, model_id, kind, unit, tier_min_context)
);
CREATE TABLE IF NOT EXISTS model_alias (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, alias TEXT NOT NULL, canonical_model_id TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, provider_id, alias)
);
CREATE TABLE IF NOT EXISTS go_monthly_usage (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, plan_tier TEXT NOT NULL,
  usd_micros INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, provider_id, model_id, plan_tier)
);
CREATE TABLE IF NOT EXISTS peak_multiplier (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
  factor_scaled INTEGER NOT NULL CHECK (factor_scaled > 0),
  utc_days TEXT NOT NULL, utc_windows TEXT NOT NULL,
  rule_kind TEXT NOT NULL CHECK (rule_kind IN ('time', 'date')),
  date_from INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from),
  CHECK ((rule_kind = 'time' AND date_from = 0) OR (rule_kind = 'date' AND utc_days = '' AND utc_windows = ''))
);
CREATE TABLE IF NOT EXISTS model_privacy (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
  training INTEGER, zdr INTEGER, limited_regions INTEGER,
  PRIMARY KEY (snapshot_id, provider_id, model_id)
);
CREATE TABLE IF NOT EXISTS plan (
  id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, tier_key TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS plan_provider_tier_key ON plan(provider_id, tier_key);
CREATE TABLE IF NOT EXISTS plan_version (
  plan_id TEXT NOT NULL REFERENCES plan(id), id TEXT NOT NULL, version INTEGER NOT NULL,
  monthly_price_usd_micros TEXT NOT NULL, effective_from INTEGER NOT NULL,
  tier_key TEXT NOT NULL, windows_json TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'subscription'
    CHECK (kind IN ('subscription', 'free_period')),
  effective_to INTEGER, denominators_json TEXT,
  PRIMARY KEY (plan_id, version)
);
CREATE TABLE IF NOT EXISTS msg_cost (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
  snapshot_id TEXT NOT NULL DEFAULT '', plan_version_id TEXT,
  exact_scaled_usd TEXT NOT NULL, lines_json TEXT,
  pricing_basis TEXT NOT NULL DEFAULT 'at_time',
  priced_at INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, pricing_basis)
);
CREATE TABLE IF NOT EXISTS pricing_attempt (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
  snapshot_id TEXT NOT NULL DEFAULT '', pricing_basis TEXT NOT NULL DEFAULT 'at_time',
  reason TEXT NOT NULL, attempted_at INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, pricing_basis)
);
CREATE TABLE IF NOT EXISTS residual_observation (
  id TEXT PRIMARY KEY, account_scope TEXT NOT NULL, kind TEXT NOT NULL,
  observed_at INTEGER NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS residual_observation_time_idx
  ON residual_observation (observed_at);
CREATE TABLE IF NOT EXISTS residual_window (
  observation_id TEXT NOT NULL REFERENCES residual_observation(id),
  window_key TEXT NOT NULL, percent_scaled INTEGER NOT NULL,
  resets_at INTEGER, status TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (observation_id, window_key)
);
CREATE INDEX IF NOT EXISTS residual_window_key_idx
  ON residual_window (window_key, observation_id);
CREATE TABLE IF NOT EXISTS decision_journal (
  id TEXT PRIMARY KEY, shown_at INTEGER NOT NULL, provider_id TEXT, model_id TEXT,
  variant TEXT, task_class TEXT, recommendation_json TEXT NOT NULL,
  reaction TEXT, source TEXT NOT NULL, reason TEXT,
  device_id TEXT, message_id TEXT, session_id TEXT
);
CREATE TABLE IF NOT EXISTS model_outcome (
  id TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL,
  device_id TEXT, message_id TEXT, session_id TEXT, decision_id TEXT,
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, variant TEXT, task_class TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('success', 'failure')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'automatic')),
  signal TEXT NOT NULL DEFAULT 'manual_mark'
    CHECK (signal IN ('manual_mark', 'auto_repeat_request', 'auto_rework', 'auto_steps', 'auto_tool_error')),
  reason TEXT
);
CREATE INDEX IF NOT EXISTS model_outcome_key_idx
  ON model_outcome (provider_id, model_id, variant, task_class);
CREATE UNIQUE INDEX IF NOT EXISTS model_outcome_message_signal_key
  ON model_outcome (COALESCE(device_id, ''), message_id, signal, verdict)
  WHERE message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS src_user_message (
  device_id TEXT NOT NULL, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
  seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  text_hash TEXT NOT NULL, word_count INTEGER NOT NULL, char_len INTEGER NOT NULL,
  rework_marker INTEGER NOT NULL DEFAULT 0, stop_continuation INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, message_id)
);
`;

type AnyRow = Record<string, SqlValue>;

export class SqliteSidecar implements SidecarStorePort {
  constructor(private readonly db: DatabaseSync) {}

  private all(tx: StorageTransaction, sql: string, params: readonly SqlValue[] = []): AnyRow[] {
    return tx.query(sql, params, (row) => ({ ...row }));
  }

  private one(tx: StorageTransaction, sql: string, params: readonly SqlValue[] = []): AnyRow | undefined {
    return tx.queryOne(sql, params, (row) => ({ ...row }));
  }

  deviceId(tx: StorageTransaction): DeviceId | undefined {
    const row = this.one(tx, "SELECT value FROM meta WHERE key = 'device_id'");
    return row !== undefined ? asDeviceId(String(row["value"])) : undefined;
  }

  setDeviceId(tx: StorageTransaction, deviceId: DeviceId): void {
    tx.execute(
      "INSERT INTO meta(key, value) VALUES ('device_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [deviceId],
    );
  }

  getIngestState(tx: StorageTransaction, deviceId: DeviceId): IngestState | undefined {
    const row = this.one(
      tx,
      `SELECT cursor_rowid, updated_watermark_ms, identity_json, change_json, last_full_resync_at
       FROM ingest_state WHERE device_id = ?`,
      [deviceId],
    );
    if (row === undefined) return undefined;
    return {
      cursorRowid: Number(row["cursor_rowid"]),
      updatedWatermarkMs: Number(row["updated_watermark_ms"] ?? 0),
      identityJson: String(row["identity_json"] ?? "{}"),
      changeJson: String(row["change_json"] ?? "{}"),
      lastFullResyncAt:
        row["last_full_resync_at"] != null ? Number(row["last_full_resync_at"]) : null,
    };
  }

  setIngestState(tx: StorageTransaction, deviceId: DeviceId, state: IngestState): void {
    tx.execute(
      `INSERT INTO ingest_state(device_id, cursor_rowid, updated_watermark_ms, identity_json, change_json, last_full_resync_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET cursor_rowid = excluded.cursor_rowid,
         updated_watermark_ms = excluded.updated_watermark_ms,
         identity_json = excluded.identity_json, change_json = excluded.change_json,
         last_full_resync_at = COALESCE(excluded.last_full_resync_at, ingest_state.last_full_resync_at),
         updated_at = excluded.updated_at`,
      [
        deviceId, state.cursorRowid, state.updatedWatermarkMs,
        state.identityJson, state.changeJson, state.lastFullResyncAt ?? null, Date.now(),
      ],
    );
  }

  insertRevision(tx: StorageTransaction, revision: MessageRevisionInput): boolean {
    const revisionId = createUlid(Date.now(), randomBytes(10));
    const res = tx.execute(
      `INSERT OR IGNORE INTO src_message_revision(
         revision_id, device_id, message_id, src_rowid, session_id, source_type, seq,
         time_created, time_updated, provider_id, model_id, variant, stored_cost_text,
         raw_data, raw_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        revisionId, revision.deviceId, revision.messageId, revision.srcRowid,
        revision.sessionId, revision.sourceType, revision.seq, revision.timeCreatedMs,
        revision.timeUpdatedMs, revision.providerId ?? null, revision.modelId ?? null,
        revision.variant ?? null, revision.storedCostText ?? null, revision.rawDataJson,
        revision.rawHash, Date.now(),
      ],
    );
    const inserted = Number(res.changes) !== 0;
    const existing = inserted ? undefined : this.one(
      tx,
      "SELECT revision_id FROM src_message_revision WHERE device_id = ? AND message_id = ? AND raw_hash = ?",
      [revision.deviceId, revision.messageId, revision.rawHash],
    );
    const normRevisionId = inserted ? revisionId : String(existing?.["revision_id"] ?? "");
    if (normRevisionId === "") throw new Error("sidecar: existing revision not found");
    const norm = tx.execute(
      "INSERT OR IGNORE INTO revision_norm(revision_id, norm_version, norm_status, created_at) VALUES (?, ?, ?, ?)",
      [normRevisionId, revision.normVersion, revision.normStatus, Date.now()],
    );
    for (const tc of Number(norm.changes) === 0 ? [] : revision.tokenCounts) {
      tx.execute(
        "INSERT OR IGNORE INTO token_count(revision_id, norm_version, kind, unit, count) VALUES (?, ?, ?, ?, ?)",
        [normRevisionId, revision.normVersion, tc.kind, tc.unit, tc.count],
      );
    }
    return inserted;
  }

  latestRawHash(tx: StorageTransaction, deviceId: DeviceId, messageId: string): string | undefined {
    const row = this.one(
      tx,
      `SELECT raw_hash FROM src_message_revision
       WHERE device_id = ? AND message_id = ? ORDER BY rowid DESC LIMIT 1`,
      [deviceId, messageId],
    );
    return row !== undefined ? String(row["raw_hash"]) : undefined;
  }

  upsertSession(tx: StorageTransaction, deviceId: DeviceId, session: SourceSessionRow): void {
    tx.execute(
      `INSERT INTO src_session(device_id, id, project_id, parent_id, fork_session_id, fork_boundary, title, directory, agent, model_json, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id, id) DO UPDATE SET project_id = excluded.project_id,
         parent_id = excluded.parent_id, fork_session_id = excluded.fork_session_id,
         fork_boundary = excluded.fork_boundary, title = excluded.title,
         directory = excluded.directory, agent = excluded.agent, model_json = excluded.model_json,
         time_created = excluded.time_created, time_updated = excluded.time_updated`,
      [
        deviceId, session.id, session.projectId, session.parentId ?? null,
        session.forkSessionId ?? null, session.forkBoundary ?? null,
        session.title ?? null, session.directory ?? null, session.agent ?? null,
        session.modelJson ?? null, session.timeCreatedMs, session.timeUpdatedMs,
      ],
    );
  }

  revokeMissingRevisions(
    tx: StorageTransaction,
    deviceId: DeviceId,
    keys: readonly { readonly messageId: string; readonly srcRowid: number }[],
    revokedAtMs: number,
  ): number {
    tx.execute(
      "CREATE TEMP TABLE IF NOT EXISTS revocation_keys(message_id TEXT NOT NULL, src_rowid INTEGER NOT NULL)",
    );
    tx.execute("DELETE FROM revocation_keys");
    try {
      const CHUNK = 250;
      for (let i = 0; i < keys.length; i += CHUNK) {
        const slice = keys.slice(i, i + CHUNK);
        const placeholders = slice.map(() => "(?, ?)").join(", ");
        const params: SqlValue[] = [];
        for (const k of slice) params.push(k.messageId, k.srcRowid);
        tx.execute(`INSERT INTO revocation_keys(message_id, src_rowid) VALUES ${placeholders}`, params);
      }
      const res = tx.execute(
        `UPDATE src_message_revision SET revoked_at = ?
         WHERE device_id = ? AND revoked_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM revocation_keys k
           WHERE k.message_id = src_message_revision.message_id
             AND k.src_rowid = src_message_revision.src_rowid)`,
        [revokedAtMs, deviceId],
      );
      return Number(res.changes);
    } finally {
      tx.execute("DROP TABLE IF EXISTS revocation_keys");
    }
  }

  countRevisions(tx: StorageTransaction): number {
    const row = this.one(tx, "SELECT COUNT(*) AS c FROM src_message_revision");
    return Number(row?.["c"] ?? 0);
  }

  countRevokedRevisions(tx: StorageTransaction): number {
    const row = this.one(
      tx,
      "SELECT COUNT(*) AS c FROM src_message_revision WHERE revoked_at IS NOT NULL",
    );
    return Number(row?.["c"] ?? 0);
  }

  vacuum(): void {
    this.db.exec("VACUUM");
  }

  listRevisionsForPricing(
    tx: StorageTransaction,
    afterRevisionId: string,
    limit: number,
  ): StoredRevision[] {
    const rows = this.all(
      tx,
      `SELECT r.revision_id, r.device_id, r.message_id, r.provider_id, r.model_id,
              r.time_created, rn.norm_status
       FROM src_message_revision r
       LEFT JOIN revision_norm rn
         ON rn.revision_id = r.revision_id AND rn.norm_version = ?
       WHERE r.revision_id > ? ORDER BY r.revision_id ASC LIMIT ?`,
      [GO_TOKEN_NORM_VERSION, afterRevisionId, limit],
    );
    const out: StoredRevision[] = [];
    for (const row of rows) {
      const revisionId = String(row["revision_id"]) as EntityId;
      const tcs = this.all(
        tx,
        "SELECT kind, unit, count FROM token_count WHERE revision_id = ? AND norm_version = ?",
        [revisionId, GO_TOKEN_NORM_VERSION],
      );
      out.push({
        revisionId,
        deviceId: asDeviceId(String(row["device_id"])),
        messageId: String(row["message_id"]),
        ...(row["provider_id"] != null ? { providerId: String(row["provider_id"]) } : {}),
        ...(row["model_id"] != null ? { modelId: String(row["model_id"]) } : {}),
        timeCreatedMs: Number(row["time_created"]),
        normStatus: String(row["norm_status"]) === "ok" ? "ok" : "error",
        tokenCounts: tcs.map((t) => ({
          kind: String(t["kind"]),
          unit: String(t["unit"]),
          count: BigInt(String(t["count"])),
        })),
      });
    }
    return out;
  }

  pricedRevisionKeys(
    tx: StorageTransaction,
    normVersion: string,
    algoVersion: string,
    bases?: readonly string[],
  ): Set<string> {
    // Only priced rows skip repricing; unknown rows are retried when
    // new snapshots arrive (their PK differs by snapshot).
    const baseSql =
      "SELECT revision_id FROM msg_cost WHERE norm_version = ? AND algo_version = ?";
    const rows =
      bases !== undefined && bases.length > 0
        ? this.all(
            tx,
            `${baseSql} AND pricing_basis IN (${bases.map(() => "?").join(", ")})`,
            [normVersion, algoVersion, ...bases],
          )
        : this.all(tx, baseSql, [normVersion, algoVersion]);
    return new Set(rows.map((r) => String(r["revision_id"])));
  }

  insertCostRow(tx: StorageTransaction, row: CostRowInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO msg_cost(
         revision_id, norm_version, algo_version, snapshot_id, plan_version_id,
         exact_scaled_usd, lines_json, pricing_basis, priced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.revisionId, row.normVersion, row.algoVersion, row.snapshotId ?? "",
        row.planVersionId ?? null,
        row.exactScaledUsd.toString(),
        row.linesJson ?? null, row.pricingBasis ?? "at_time", Date.now(),
      ],
    );
    return Number(res.changes) > 0;
  }

  insertPricingAttempt(tx: StorageTransaction, attempt: PricingAttemptInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO pricing_attempt(
         revision_id, norm_version, algo_version, snapshot_id, pricing_basis, reason, attempted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        attempt.revisionId, attempt.normVersion, attempt.algoVersion,
        attempt.snapshotId ?? "", attempt.pricingBasis ?? "at_time",
        attempt.reason, Date.now(),
      ],
    );
    return Number(res.changes) > 0;
  }

  countUnpricedRevisions(tx: StorageTransaction): number {
    // Current norm/algo only: stale algorithm rows must not make
    // doctor/reconcile claim everything is priced.
    const row = this.one(
      tx,
      `SELECT COUNT(*) AS c FROM src_message_revision r
       WHERE NOT EXISTS (
         SELECT 1 FROM msg_cost c
         WHERE c.revision_id = r.revision_id
           AND c.algo_version = ? AND c.norm_version = ?)`,
      [PRICE_ALGO_VERSION, GO_TOKEN_NORM_VERSION],
    );
    return Number(row?.["c"] ?? 0);
  }

  countUnpricedByProvider(tx: StorageTransaction): UnpricedByProviderRow[] {
    const rows = this.all(
      tx,
      `SELECT COALESCE(r.provider_id, '') AS provider_id,
              COALESCE((
                SELECT c.reason FROM pricing_attempt c
                WHERE c.revision_id = r.revision_id
                ORDER BY c.rowid DESC LIMIT 1), 'no_cost_row') AS reason,
              COUNT(*) AS n
       FROM src_message_revision r
       WHERE NOT EXISTS (
         SELECT 1 FROM src_message_revision newer
         WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
           AND newer.rowid > r.rowid)
         AND NOT EXISTS (
           SELECT 1 FROM msg_cost p
           WHERE p.revision_id = r.revision_id
             AND p.algo_version = ? AND p.norm_version = ?)
       GROUP BY provider_id, reason
       ORDER BY n DESC`,
      [PRICE_ALGO_VERSION, GO_TOKEN_NORM_VERSION],
    );
    return rows.map((r) => ({
      providerId: String(r["provider_id"] ?? ""),
      reason: String(r["reason"] ?? "no_cost_row"),
      count: Number(r["n"] ?? 0),
    }));
  }

  countCostRows(tx: StorageTransaction, status?: "priced" | "unknown"): number {
    // v2: priced facts live in msg_cost, failed attempts in
    // pricing_attempt. Counts are for the CURRENT algo/norm only:
    // after an algo/policy bump, stale rows must not masquerade as
    // priced history (sync uses this to trigger retroactive reprice).
    const row =
      status === "unknown"
        ? this.one(
            tx,
            "SELECT COUNT(*) AS c FROM pricing_attempt WHERE algo_version = ? AND norm_version = ?",
            [PRICE_ALGO_VERSION, GO_TOKEN_NORM_VERSION],
          )
        : this.one(
            tx,
            "SELECT COUNT(*) AS c FROM msg_cost WHERE algo_version = ? AND norm_version = ?",
            [PRICE_ALGO_VERSION, GO_TOKEN_NORM_VERSION],
          );
    return Number(row?.["c"] ?? 0);
  }

  saveSnapshot(tx: StorageTransaction, snapshot: CatalogSnapshot): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO price_snapshot(id, source_kind, source_url, fetched_at, last_seen_at, content_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        snapshot.id, snapshot.sourceKind, snapshot.sourceUrl, snapshot.fetchedAtMs,
        snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs, snapshot.contentHash,
      ],
    );
    if (Number(res.changes) === 0) {
      // Same content refetched: refresh last_seen_at only — fetched_at
      // is the snapshot-in-effect key and must never move forward.
      tx.execute(
        `UPDATE price_snapshot SET last_seen_at = ?
         WHERE source_kind = ? AND content_hash = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
        [snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs, snapshot.sourceKind, snapshot.contentHash, snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs],
      );
      return false;
    }
    for (const model of snapshot.models) {
      for (const rate of model.rates) {
        tx.execute(
          `INSERT OR IGNORE INTO price_rate(snapshot_id, provider_id, model_id, kind, unit, usd_micros_per_million, tier_min_context)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            snapshot.id, model.providerId, model.modelId, rate.kind, rate.unit,
            rate.usdMicrosPerMillionTokens, rate.tierMinContextTokens,
          ],
        );
      }
      if (model.canonicalId !== undefined) {
        tx.execute(
          "INSERT OR IGNORE INTO model_alias(snapshot_id, provider_id, alias, canonical_model_id) VALUES (?, ?, ?, ?)",
          [snapshot.id, model.providerId, model.modelId, model.canonicalId],
        );
      }
      for (const alias of model.aliases) {
        if (alias !== model.modelId) {
          tx.execute(
            "INSERT OR IGNORE INTO model_alias(snapshot_id, provider_id, alias, canonical_model_id) VALUES (?, ?, ?, ?)",
            [snapshot.id, model.providerId, alias, model.canonicalId ?? model.modelId],
          );
        }
      }
      if (model.goMonthlyUsageUsdMicros !== undefined) {
        for (const [tier, micros] of Object.entries(model.goMonthlyUsageUsdMicros)) {
          tx.execute(
            "INSERT OR IGNORE INTO go_monthly_usage(snapshot_id, provider_id, model_id, plan_tier, usd_micros) VALUES (?, ?, ?, ?, ?)",
            [snapshot.id, model.providerId, model.modelId, tier, micros],
          );
        }
      }
      for (const rule of model.timeMultipliers) {
        tx.execute(
          "INSERT OR IGNORE INTO peak_multiplier(snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from) VALUES (?, ?, ?, ?, ?, ?, 'time', 0)",
          [
            snapshot.id, model.providerId, model.modelId, rule.factorScaled,
            rule.utcDays.join(","), JSON.stringify(rule.utcWindows),
          ],
        );
      }
      for (const rule of model.dateMultipliers ?? []) {
        tx.execute(
          "INSERT OR IGNORE INTO peak_multiplier(snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from) VALUES (?, ?, ?, ?, '', '', 'date', ?)",
          [snapshot.id, model.providerId, model.modelId, rule.factorScaled, rule.fromMs],
        );
      }
      if (model.privacy !== undefined) {
        const boolToInt = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
        tx.execute(
          "INSERT OR IGNORE INTO model_privacy(snapshot_id, provider_id, model_id, training, zdr, limited_regions) VALUES (?, ?, ?, ?, ?, ?)",
          [
            snapshot.id, model.providerId, model.modelId,
            boolToInt(model.privacy.training), boolToInt(model.privacy.zdr),
            boolToInt(model.privacy.limitedRegions),
          ],
        );
      }
    }
    return true;
  }

  listSnapshots(tx: StorageTransaction): CatalogSnapshot[] {
    const snaps = this.all(
      tx,
      "SELECT id, source_kind, source_url, fetched_at, last_seen_at, content_hash FROM price_snapshot ORDER BY fetched_at ASC",
    );
    const out: CatalogSnapshot[] = [];
    for (const snap of snaps) {
      const snapshotId = String(snap["id"]) as EntityId;
      const rateRows = this.all(tx, "SELECT * FROM price_rate WHERE snapshot_id = ?", [snapshotId]);
      const aliasRows = this.all(tx, "SELECT * FROM model_alias WHERE snapshot_id = ?", [snapshotId]);
      const usageRows = this.all(tx, "SELECT * FROM go_monthly_usage WHERE snapshot_id = ?", [snapshotId]);
      const multRows = this.all(tx, "SELECT * FROM peak_multiplier WHERE snapshot_id = ?", [snapshotId]);
      const privRows = this.all(tx, "SELECT * FROM model_privacy WHERE snapshot_id = ?", [snapshotId]);
      const aliasMap = new Map<string, string>();
      for (const a of aliasRows) aliasMap.set(`${a["provider_id"]}\u0000${a["alias"]}`, String(a["canonical_model_id"]));
      const key = (p: unknown, m: unknown) => `${p}\u0000${m}`;
      const modelMap = new Map<string, CatalogModel>();
      const ensure = (providerId: string, modelId: string): CatalogModel => {
        const k = key(providerId, modelId);
        let existing = modelMap.get(k);
        if (existing === undefined) {
          const canonicalId = aliasMap.get(k);
          existing = {
            providerId, modelId,
            ...(canonicalId !== undefined && canonicalId !== modelId ? { canonicalId } : {}),
            aliases: [],
            rates: [],
            timeMultipliers: [],
          };
          modelMap.set(k, existing);
        }
        return existing;
      };
      const ratesByModel = new Map<string, RateEntry[]>();
      for (const r of rateRows) {
        const k = key(r["provider_id"], r["model_id"]);
        const rate: RateEntry = {
          kind: String(r["kind"]) as RateEntry["kind"],
          unit: String(r["unit"]) as RateEntry["unit"],
          usdMicrosPerMillionTokens: BigInt(String(r["usd_micros_per_million"])) as RateEntry["usdMicrosPerMillionTokens"],
          tierMinContextTokens: Number(r["tier_min_context"]),
        };
        const list = ratesByModel.get(k) ?? [];
        list.push(rate);
        ratesByModel.set(k, list);
        ensure(String(r["provider_id"]), String(r["model_id"]));
      }
      for (const [k, rates] of ratesByModel) {
        const model = modelMap.get(k) as CatalogModel;
        modelMap.set(k, { ...model, rates });
      }
      for (const u of usageRows) {
        const k = key(u["provider_id"], u["model_id"]);
        const model = ensure(String(u["provider_id"]), String(u["model_id"]));
        modelMap.set(k, {
          ...model,
          goMonthlyUsageUsdMicros: {
            ...(model.goMonthlyUsageUsdMicros ?? {}),
            [String(u["plan_tier"])]: BigInt(String(u["usd_micros"])),
          },
        });
      }
      for (const mrow of multRows) {
        const k = key(mrow["provider_id"], mrow["model_id"]);
        const model = ensure(String(mrow["provider_id"]), String(mrow["model_id"]));
        if (String(mrow["rule_kind"] ?? "") === "date" || Number(mrow["date_from"] ?? 0) > 0) {
          const dateRules = [...(model.dateMultipliers ?? [])];
          dateRules.push({
            factorScaled: Number(mrow["factor_scaled"]),
            fromMs: Number(mrow["date_from"]),
          });
          modelMap.set(k, { ...model, dateMultipliers: dateRules });
          continue;
        }
        const rule: TimeMultiplierRule = {
          factorScaled: Number(mrow["factor_scaled"]),
          utcDays: String(mrow["utc_days"]).split(",").filter((s) => s !== "").map(Number),
          utcWindows: JSON.parse(String(mrow["utc_windows"])) as TimeMultiplierRule["utcWindows"],
        };
        modelMap.set(k, { ...model, timeMultipliers: [...model.timeMultipliers, rule] });
      }
      for (const p of privRows) {
        const k = key(p["provider_id"], p["model_id"]);
        const model = ensure(String(p["provider_id"]), String(p["model_id"]));
        const toBool = (v: SqlValue | undefined) => (v === null || v === undefined ? undefined : Number(v) === 1);
        modelMap.set(k, {
          ...model,
          privacy: {
            ...(toBool(p["training"]) !== undefined ? { training: toBool(p["training"]) } : {}),
            ...(toBool(p["zdr"]) !== undefined ? { zdr: toBool(p["zdr"]) } : {}),
            ...(toBool(p["limited_regions"]) !== undefined
              ? { limitedRegions: toBool(p["limited_regions"]) }
              : {}),
          },
        });
      }
      out.push({
        id: snapshotId,
        sourceKind: String(snap["source_kind"]) as CatalogSnapshot["sourceKind"],
        sourceUrl: String(snap["source_url"]),
        fetchedAtMs: Number(snap["fetched_at"]),
        ...(snap["last_seen_at"] != null
          ? { lastSeenAtMs: Number(snap["last_seen_at"]) }
          : {}),
        contentHash: String(snap["content_hash"]),
        models: [...modelMap.values()],
      });
    }
    return out;
  }

  countSnapshots(tx: StorageTransaction): number {
    const row = this.one(tx, "SELECT COUNT(*) AS c FROM price_snapshot");
    return Number(row?.["c"] ?? 0);
  }

  savePlan(tx: StorageTransaction, plan: Plan): boolean {
    // Write-side validation: a corrupt version (bad kind, inverted
    // bounds, negative denominator) must never reach storage, where
    // planVersionCovers would later throw inside unrelated reports.
    for (const version of plan.versions) {
      const kind = version.kind ?? "subscription";
      if (kind !== "subscription" && kind !== "free_period") {
        throw new Error(`sidecar: plan_version ${String(version.id)} has invalid kind ${JSON.stringify(kind)}`);
      }
      if (version.monthlyPriceUsdMicros < 0n) {
        throw new Error(
          `sidecar: plan_version ${String(version.id)} monthly price must not be negative`,
        );
      }
      if (kind === "free_period" && version.monthlyPriceUsdMicros !== 0n) {
        throw new Error(
          `sidecar: plan_version ${String(version.id)} free_period must have zero monthly price`,
        );
      }
      if (
        version.effectiveToMs !== undefined &&
        version.effectiveToMs <= version.effectiveFromMs
      ) {
        throw new Error(
          `sidecar: plan_version ${String(version.id)} effective_to must be after effective_from`,
        );
      }
      for (const [modelId, micros] of Object.entries(
        version.denominatorsByModelUsdMicros ?? {},
      )) {
        if (micros < 0n) {
          throw new Error(
            `sidecar: plan_version ${String(version.id)} denominator for ${modelId} must not be negative`,
          );
        }
      }
    }
    tx.execute(
      "INSERT OR IGNORE INTO plan(id, provider_id, tier_key) VALUES (?, ?, ?)",
      [plan.id, plan.providerId, plan.tierKey],
    );
    let inserted = false;
    for (const version of plan.versions) {
      const res = tx.execute(
        `INSERT OR IGNORE INTO plan_version(plan_id, id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json, kind, effective_to, denominators_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          plan.id, version.id, version.version,
          version.monthlyPriceUsdMicros.toString(), version.effectiveFromMs,
          version.tierKey, JSON.stringify(version.windows),
          version.kind ?? "subscription",
          version.effectiveToMs ?? null,
          version.denominatorsByModelUsdMicros !== undefined
            ? JSON.stringify(version.denominatorsByModelUsdMicros, (_k, v: unknown) =>
                typeof v === "bigint" ? v.toString() : v)
            : null,
        ],
      );
      if (Number(res.changes) > 0) inserted = true;
    }
    return inserted;
  }

  listPlans(tx: StorageTransaction): Plan[] {
    const plans = this.all(tx, "SELECT id, provider_id, tier_key FROM plan ORDER BY id");
    const out: Plan[] = [];
    for (const p of plans) {
      const planId = String(p["id"]);
      const vrows = this.all(
        tx,
        "SELECT id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json, kind, effective_to, denominators_json FROM plan_version WHERE plan_id = ? ORDER BY version ASC",
        [planId],
      );
      const versions: PlanVersion[] = vrows.map((v) => {
        const kindRaw = v["kind"] == null ? "subscription" : String(v["kind"]);
        if (kindRaw !== "subscription" && kindRaw !== "free_period") {
          throw new Error(`sidecar: plan_version ${String(v["id"])} has invalid kind ${JSON.stringify(kindRaw)}`);
        }
        let denominators: Record<string, bigint> | undefined;
        if (v["denominators_json"] != null) {
          const parsed = JSON.parse(String(v["denominators_json"])) as Record<string, string>;
          denominators = {};
          for (const [modelId, micros] of Object.entries(parsed)) {
            if (!/^\d+$/.test(String(micros))) {
              throw new Error(`sidecar: plan_version ${String(v["id"])} denominator for ${modelId} is not a non-negative integer`);
            }
            denominators[modelId] = BigInt(String(micros));
          }
        }
        return {
          id: String(v["id"]) as EntityId,
          version: Number(v["version"]),
          monthlyPriceUsdMicros: BigInt(String(v["monthly_price_usd_micros"])) as PlanVersion["monthlyPriceUsdMicros"],
          effectiveFromMs: Number(v["effective_from"]),
          ...(v["effective_to"] != null ? { effectiveToMs: Number(v["effective_to"]) } : {}),
          kind: kindRaw,
          tierKey: String(v["tier_key"]),
          windows: JSON.parse(String(v["windows_json"])) as PlanVersion["windows"],
          ...(denominators !== undefined ? { denominatorsByModelUsdMicros: denominators } : {}),
        };
      });
      out.push({
        id: planId as EntityId,
        providerId: String(p["provider_id"]),
        tierKey: String(p["tier_key"]),
        versions,
      });
    }
    return out;
  }



  saveResidualObservation(tx: StorageTransaction, row: ResidualObservationInput): boolean {
    const res = tx.execute(
      "INSERT OR IGNORE INTO residual_observation(id, account_scope, kind, observed_at, payload_json) VALUES (?, ?, ?, ?, ?)",
      [row.id, row.accountScope, row.kind, row.observedAtMs, row.payloadJson],
    );
    if (Number(res.changes) > 0) {
      // Structured windows alongside the raw payload audit copy.
      try {
        const parsed = JSON.parse(row.payloadJson) as {
          windows?: Array<{ key?: unknown; percent?: unknown; resetsAtMs?: unknown; status?: unknown }>;
        };
        for (const w of parsed.windows ?? []) {
          if (typeof w.key !== "string" || typeof w.percent !== "number") continue;
          tx.execute(
            "INSERT OR IGNORE INTO residual_window(observation_id, window_key, percent_scaled, resets_at, status) VALUES (?, ?, ?, ?, ?)",
            [
              row.id, w.key, Math.round(w.percent * 1_000_000),
              typeof w.resetsAtMs === "number" ? w.resetsAtMs : null,
              typeof w.status === "string" ? w.status : "",
            ],
          );
        }
      } catch {
        // Payload that is not a provider snapshot shape: observation
        // kept as audit raw only, no structured windows claimed.
      }
    }
    return Number(res.changes) > 0;
  }

  listPricedFacts(tx: StorageTransaction): PricedFact[] {
    // Current algo/norm only, best pricing basis per revision
    // (at_time > retroactive_estimate > fallback_assumption):
    // older algorithm rows and superseded estimates never double-count.
    const rows = this.all(
      tx,
      `SELECT revision_id, device_id, message_id, provider_id, model_id, time_created,
              exact_scaled_usd, snapshot_id, pricing_basis, plan_version_id
       FROM (
         SELECT r.revision_id, r.device_id, r.message_id, r.provider_id, r.model_id, r.time_created,
                c.exact_scaled_usd, c.snapshot_id, c.pricing_basis, c.plan_version_id,
                ROW_NUMBER() OVER (
                  PARTITION BY c.revision_id
                  ORDER BY c.priced_at DESC, c.rowid DESC) AS rn
         FROM msg_cost c JOIN src_message_revision r ON r.revision_id = c.revision_id
         WHERE c.algo_version = ? AND c.norm_version = ?
           -- NOTE: revoked (deleted-in-source) revisions intentionally
           -- REMAIN in quota facts: the provider already billed them;
           -- revocation marks active-content divergence, not spend.
           AND NOT EXISTS (
             -- Fork guard: pre-fork copies inside a forked session are
             -- history duplicates, not new spend (upstream stats agree).
             SELECT 1 FROM src_session s
             WHERE s.device_id = r.device_id AND s.id = r.session_id
               AND s.fork_session_id IS NOT NULL AND r.time_created < s.time_created)
           AND NOT EXISTS (
             -- Latest revision per (device, message) only: a message
             -- ingested mid-stream may have several priced revisions,
             -- and counting all of them would double-count its usage.
             SELECT 1 FROM src_message_revision newer
             WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
               AND newer.rowid > r.rowid)
           AND (
             c.pricing_basis = 'at_time'
             OR (c.pricing_basis = 'retroactive_estimate' AND NOT EXISTS (
               SELECT 1 FROM msg_cost b
               WHERE b.revision_id = c.revision_id AND b.norm_version = c.norm_version
                 AND b.algo_version = c.algo_version
                 AND b.pricing_basis = 'at_time'))
             OR (c.pricing_basis NOT IN ('at_time', 'retroactive_estimate') AND NOT EXISTS (
               SELECT 1 FROM msg_cost b
               WHERE b.revision_id = c.revision_id AND b.norm_version = c.norm_version
                 AND b.algo_version = c.algo_version
                 AND b.pricing_basis IN ('at_time', 'retroactive_estimate')))
           )
       )
       WHERE rn = 1
       ORDER BY time_created ASC`,
      [PRICE_ALGO_VERSION, GO_TOKEN_NORM_VERSION],
    );
    return rows.map((r) => ({
      revisionId: String(r["revision_id"]) as EntityId,
      deviceId: asDeviceId(String(r["device_id"])),
      messageId: String(r["message_id"]),
      ...(r["provider_id"] != null ? { providerId: String(r["provider_id"]) } : {}),
      ...(r["model_id"] != null ? { modelId: String(r["model_id"]) } : {}),
      timestampMs: Number(r["time_created"]),
      exactScaledUsd: BigInt(String(r["exact_scaled_usd"] ?? "0")),
      ...(r["snapshot_id"] != null && r["snapshot_id"] !== ""
        ? { snapshotId: String(r["snapshot_id"]) as EntityId }
        : {}),
      pricingBasis: String(r["pricing_basis"] ?? "at_time"),
      ...(r["plan_version_id"] != null && r["plan_version_id"] !== ""
        ? { planVersionId: String(r["plan_version_id"]) as EntityId }
        : {}),
    }));
  }

  getMetaValue(tx: StorageTransaction, key: string): string | undefined {
    const row = this.one(tx, "SELECT value FROM meta WHERE key = ?", [key]);
    return row === undefined ? undefined : String(row["value"]);
  }

  setMetaValue(tx: StorageTransaction, key: string, value: string): void {
    tx.execute(
      `INSERT INTO meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  reconcileUserMessages(
    tx: StorageTransaction,
    deviceId: DeviceId,
    rows: readonly UserMessageFactInput[],
  ): { upserted: number; deleted: number } {
    const keep = new Set(rows.map((r) => r.messageId));
    const existing = this.all(
      tx,
      "SELECT message_id FROM src_user_message WHERE device_id = ?",
      [deviceId],
    ).map((r) => String(r["message_id"]));
    const stale = existing.filter((id) => !keep.has(id));
    let deleted = 0;
    const CHUNK = 500;
    for (let i = 0; i < stale.length; i += CHUNK) {
      const slice = stale.slice(i, i + CHUNK);
      const res = tx.execute(
        `DELETE FROM src_user_message WHERE device_id = ? AND message_id IN (${slice.map(() => "?").join(", ")})`,
        [deviceId, ...slice],
      );
      deleted += Number(res.changes);
    }
    for (const row of rows) {
      tx.execute(
        `INSERT INTO src_user_message(
           device_id, message_id, session_id, seq, time_created, time_updated,
           text_hash, word_count, char_len, rework_marker, stop_continuation,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id, message_id) DO UPDATE SET
           session_id = excluded.session_id, seq = excluded.seq,
           time_created = excluded.time_created, time_updated = excluded.time_updated,
           text_hash = excluded.text_hash, word_count = excluded.word_count,
           char_len = excluded.char_len, rework_marker = excluded.rework_marker,
           stop_continuation = excluded.stop_continuation, updated_at = excluded.updated_at`,
        [
          row.deviceId, row.messageId, row.sessionId, row.seq,
          row.timeCreatedMs, row.timeUpdatedMs, row.textHash, row.wordCount,
          row.charLen, row.reworkMarker ? 1 : 0, row.stopContinuation ? 1 : 0,
          Date.now(), Date.now(),
        ],
      );
    }
    return { upserted: rows.length, deleted };
  }

  deleteAutomaticOutcomes(
    tx: StorageTransaction,
    deviceId: DeviceId,
    messageIds: readonly string[],
  ): number {
    if (messageIds.length === 0) return 0;
    tx.execute(
      "CREATE TEMP TABLE IF NOT EXISTS auto_signal_keys(message_id TEXT NOT NULL)",
    );
    tx.execute("DELETE FROM auto_signal_keys");
    try {
      const CHUNK = 500;
      for (let i = 0; i < messageIds.length; i += CHUNK) {
        const slice = messageIds.slice(i, i + CHUNK);
        tx.execute(
          `INSERT INTO auto_signal_keys(message_id) VALUES ${slice.map(() => "(?)").join(", ")}`,
          [...slice],
        );
      }
      const res = tx.execute(
        `DELETE FROM model_outcome
         WHERE source = 'automatic' AND device_id = ?
           AND message_id IN (SELECT message_id FROM auto_signal_keys)`,
        [deviceId],
      );
      return Number(res.changes);
    } finally {
      tx.execute("DROP TABLE IF EXISTS auto_signal_keys");
    }
  }

  listUserMessages(
    tx: StorageTransaction,
    deviceId: DeviceId,
  ): UserMessageFact[] {
    const rows = this.all(
      tx,
      `SELECT u.message_id, u.session_id, u.seq, u.time_created, u.time_updated,
              u.text_hash, u.word_count, u.char_len, u.rework_marker, u.stop_continuation,
              CASE WHEN s.fork_session_id IS NOT NULL AND u.time_created < s.time_created
                   THEN 1 ELSE 0 END AS pre_fork
       FROM src_user_message u
       LEFT JOIN src_session s ON s.device_id = u.device_id AND s.id = u.session_id
       WHERE u.device_id = ?
       ORDER BY u.session_id ASC, u.seq ASC, u.time_created ASC, u.message_id ASC`,
      [deviceId],
    );
    return rows.map((r) => ({
      deviceId,
      messageId: String(r["message_id"]),
      sessionId: String(r["session_id"]),
      seq: Number(r["seq"]),
      timeCreatedMs: Number(r["time_created"]),
      timeUpdatedMs: Number(r["time_updated"]),
      textHash: String(r["text_hash"]),
      wordCount: Number(r["word_count"]),
      charLen: Number(r["char_len"]),
      reworkMarker: Number(r["rework_marker"]) !== 0,
      stopContinuation: Number(r["stop_continuation"]) !== 0,
      preForkCopy: Number(r["pre_fork"]) !== 0,
    }));
  }

  listAssistantMessagesForSignals(
    tx: StorageTransaction,
    deviceId: DeviceId,
  ): AssistantSignalFact[] {
    const rows = this.all(
      tx,
      `SELECT r.message_id, r.session_id, r.seq, r.time_created, r.provider_id, r.model_id, r.variant,
              CASE WHEN s.fork_session_id IS NOT NULL AND r.time_created < s.time_created
                   THEN 1 ELSE 0 END AS pre_fork
       FROM (
         SELECT r.*, ROW_NUMBER() OVER (
           PARTITION BY r.device_id, r.message_id ORDER BY r.rowid DESC) AS rn
         FROM src_message_revision r
         WHERE r.device_id = ? AND r.source_type IN ('assistant', 'compaction')
       ) r
       LEFT JOIN src_session s ON s.device_id = ? AND s.id = r.session_id
       WHERE r.rn = 1
       ORDER BY r.session_id ASC, r.seq ASC, r.time_created ASC, r.message_id ASC`,
      [deviceId, deviceId],
    );
    return rows.map((r) => ({
      messageId: String(r["message_id"]),
      sessionId: String(r["session_id"]),
      seq: Number(r["seq"]),
      timeCreatedMs: Number(r["time_created"]),
      ...(r["provider_id"] != null ? { providerId: String(r["provider_id"]) } : {}),
      ...(r["model_id"] != null ? { modelId: String(r["model_id"]) } : {}),
      ...(r["variant"] != null ? { variant: String(r["variant"]) } : {}),
      preForkCopy: Number(r["pre_fork"]) !== 0,
    }));
  }

  listTokenCountsByRevision(
    tx: StorageTransaction,
    revisionIds: readonly string[],
  ): Array<{
    readonly revisionId: string;
    readonly kind: string;
    readonly unit: string;
    readonly count: bigint;
  }> {
    const out: Array<{
      revisionId: string; kind: string; unit: string; count: bigint;
    }> = [];
    const CHUNK = 500;
    for (let i = 0; i < revisionIds.length; i += CHUNK) {
      const chunk = revisionIds.slice(i, i + CHUNK);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.all(
        tx,
        `SELECT revision_id, kind, unit, count FROM token_count
         WHERE norm_version = ? AND revision_id IN (${placeholders})`,
        [GO_TOKEN_NORM_VERSION, ...chunk],
      );
      for (const r of rows) {
        out.push({
          revisionId: String(r["revision_id"]),
          kind: String(r["kind"]),
          unit: String(r["unit"]),
          count: BigInt(String(r["count"] ?? "0")),
        });
      }
    }
    return out;
  }

  integrityReport(tx: StorageTransaction): {
    integrityOk: boolean;
    foreignKeyViolations: number;
  } {
    const integrityRows = this.all(tx, "PRAGMA integrity_check");
    const integrityOk =
      integrityRows.length === 1 &&
      String(Object.values(integrityRows[0] as Record<string, unknown>)[0]) === "ok";
    const fkRows = this.all(tx, "PRAGMA foreign_key_check");
    return { integrityOk, foreignKeyViolations: fkRows.length };
  }

  countStaleSnapshots(tx: StorageTransaction, cutoffMs: number): number {
    const row = this.one(
      tx,
      "SELECT COUNT(*) AS c FROM price_snapshot WHERE COALESCE(last_seen_at, fetched_at) < ?",
      [cutoffMs],
    );
    return Number(row?.["c"] ?? 0);
  }

  deleteAllData(tx: StorageTransaction): Record<string, number> {
    const order = [
      "src_user_message", "token_count", "revision_norm", "pricing_attempt", "msg_cost",
      "residual_window", "residual_observation", "decision_journal",
      "plan_version", "peak_multiplier", "model_privacy", "go_monthly_usage",
      "model_alias", "price_rate", "plan", "price_snapshot", "model_outcome",
      "src_message_revision", "src_session", "ingest_state",
    ];
    const counts: Record<string, number> = {};
    for (const table of order) {
      const res = tx.execute(`DELETE FROM ${table}`);
      counts[table] = Number(res.changes);
    }
    // Signal cursors/markers/secret must not survive a wipe: a stale
    // user cursor would skip re-ingestion, and a stale computed-at
    // marker would keep reporting autoSignals=collected on empty data.
    tx.execute(
      "DELETE FROM meta WHERE key IN ('user_cursor_rowid', 'user_cursor_source', 'auto_signals_computed_at', 'signal_hmac_secret')",
    );
    return counts;
  }

  backupTo(path: string): void {
    const escaped = path.replaceAll("'", "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  insertDecisionEvent(tx: StorageTransaction, event: DecisionEventInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO decision_journal(
         id, shown_at, provider_id, model_id, variant, task_class, recommendation_json, reaction, source, reason,
         device_id, message_id, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id, event.shownAtMs, event.providerId ?? null, event.modelId ?? null,
        event.variant ?? null, event.taskClass ?? null, event.recommendationJson,
        event.reaction ?? null, event.source, event.reason ?? null,
        event.deviceId ?? null, event.messageId ?? null, event.sessionId ?? null,
      ],
    );
    return Number(res.changes) > 0;
  }

  listDecisionEvents(tx: StorageTransaction, limit: number): StoredDecisionEvent[] {
    const rows = this.all(
      tx,
      `SELECT id, shown_at, provider_id, model_id, variant, task_class,
              recommendation_json, reaction, source, reason, device_id, message_id, session_id
       FROM decision_journal ORDER BY shown_at DESC, id DESC LIMIT ?`,
      [limit],
    );
    return rows.map((r) => ({
      id: String(r["id"]) as EntityId,
      shownAtMs: Number(r["shown_at"]),
      ...(r["device_id"] != null
        ? { deviceId: asDeviceId(String(r["device_id"])) }
        : {}),
      ...(r["message_id"] != null ? { messageId: String(r["message_id"]) } : {}),
      ...(r["session_id"] != null ? { sessionId: String(r["session_id"]) } : {}),
      ...(r["provider_id"] != null ? { providerId: String(r["provider_id"]) } : {}),
      ...(r["model_id"] != null ? { modelId: String(r["model_id"]) } : {}),
      ...(r["variant"] != null ? { variant: String(r["variant"]) } : {}),
      ...(r["task_class"] != null ? { taskClass: String(r["task_class"]) } : {}),
      recommendationJson: String(r["recommendation_json"]),
      ...(r["reaction"] != null ? { reaction: String(r["reaction"]) } : {}),
      source: String(r["source"]) === "automatic" ? "automatic" : "manual",
      ...(r["reason"] != null ? { reason: String(r["reason"]) } : {}),
    }));
  }

  recordOutcome(tx: StorageTransaction, outcome: OutcomeInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO model_outcome(
         id, recorded_at, device_id, message_id, session_id, decision_id, provider_id, model_id,
         variant, task_class, verdict, source, signal, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        outcome.id, outcome.recordedAtMs, outcome.deviceId ?? "",
        outcome.messageId ?? null, outcome.sessionId ?? null,
        outcome.decisionId ?? null,
        outcome.providerId, outcome.modelId, outcome.variant ?? null,
        outcome.taskClass ?? null, outcome.verdict, outcome.source,
        outcome.signal ?? "manual_mark", outcome.reason ?? null,
      ],
    );
    return Number(res.changes) > 0;
  }

  listOutcomes(tx: StorageTransaction, limit: number): StoredOutcome[] {
    const rows = this.all(
      tx,
      `SELECT id, recorded_at, device_id, message_id, session_id, decision_id, provider_id, model_id,
              variant, task_class, verdict, source, signal, reason
       FROM model_outcome ORDER BY recorded_at DESC, id DESC LIMIT ?`,
      [limit],
    );
    return rows.map((r) => ({
      id: String(r["id"]) as EntityId,
      recordedAtMs: Number(r["recorded_at"]),
      ...(r["device_id"] != null && String(r["device_id"]) !== ""
        ? { deviceId: asDeviceId(String(r["device_id"])) }
        : {}),
      ...(r["message_id"] != null ? { messageId: String(r["message_id"]) } : {}),
      ...(r["session_id"] != null ? { sessionId: String(r["session_id"]) } : {}),
      ...(r["decision_id"] != null ? { decisionId: String(r["decision_id"]) } : {}),
      providerId: String(r["provider_id"]),
      modelId: String(r["model_id"]),
      ...(r["variant"] != null ? { variant: String(r["variant"]) } : {}),
      ...(r["task_class"] != null ? { taskClass: String(r["task_class"]) } : {}),
      verdict: String(r["verdict"]) === "failure" ? "failure" : "success",
      source: String(r["source"]) === "automatic" ? "automatic" : "manual",
      signal: String(r["signal"] ?? "manual_mark"),
      ...(r["reason"] != null ? { reason: String(r["reason"]) } : {}),
    }));
  }

  exportTables(tx: StorageTransaction): Record<string, unknown[]> {
    // Sanitized, self-contained export surface: raw message payloads,
    // session titles/directories and machine-local ingest state never
    // leave the local database; revision identity rows are included
    // (without raw_data) so token_count/msg_cost references resolve.
    const out: Record<string, unknown[]> = {
      meta: this.all(tx, "SELECT key, value FROM meta WHERE key = 'schema_version'"),
      // Sanitized session identity only (no title/directory): needed
      // so the fork guard keeps working after import on another device.
      src_session: this.all(
        tx,
        `SELECT device_id, id, project_id, parent_id, fork_session_id, fork_boundary,
                time_created, time_updated
         FROM src_session ORDER BY device_id, id`,
      ),
      src_message_revision: this.all(
        tx,
        `SELECT revision_id, device_id, message_id, src_rowid, session_id, source_type,
                seq, time_created, time_updated, provider_id, model_id, variant,
                stored_cost_text, raw_hash, created_at, revoked_at
         FROM src_message_revision ORDER BY revision_id`,
      ),
    };
    const tables = [
      "price_snapshot", "price_rate", "model_alias", "go_monthly_usage",
      "peak_multiplier", "model_privacy", "plan", "plan_version", "revision_norm",
      "token_count", "msg_cost", "pricing_attempt",
      "residual_observation", "residual_window", "decision_journal", "model_outcome",
    ];
    for (const table of tables) {
      out[table] = this.all(tx, `SELECT * FROM ${table}`);
    }
    // Free-text reasons/linkage are local-only: blank them in exports
    // (they can carry secrets pasted by hand); structured ids stay.
    for (const table of ["model_outcome", "decision_journal"]) {
      if (Array.isArray(out[table])) {
        out[table] = (out[table] as Array<Record<string, unknown>>).map((row) => ({
          ...row,
          ...("reason" in row ? { reason: "" } : {}),
        }));
      }
    }
    // Rows stored before URL sanitization may carry query secrets:
    // strip them at the export boundary regardless.
    if (Array.isArray(out["price_snapshot"])) {
      out["price_snapshot"] = (out["price_snapshot"] as Array<Record<string, unknown>>).map(
        (row) => ({
          ...row,
          ...(typeof row["source_url"] === "string"
            ? { source_url: sanitizeRecordedUrl(row["source_url"]) }
            : {}),
        }),
      );
    }
    return out;
  }

  importTables(
    tx: StorageTransaction,
    payload: Record<string, unknown[]>,
  ): Record<string, number> {
    // Idempotent import with natural-key remapping: snapshots match by
    // (source_kind, content_hash), plans by (provider_id, tier_key),
    // revisions by (device_id, message_id, raw_hash); child rows are
    // rewritten to local ids. Conflicting content under the same
    // natural key is an explicit error, never silent OR IGNORE.
    // meta is never imported (schema_version/device_id are local).
    // Imported revisions carry raw_data='' (sanitized exports never
    // contain raw payloads by design) — derived facts are restored,
    // raw messages are not.
    const counts: Record<string, number> = {};
    const toSqlValue = (v: unknown): SqlValue => {
      if (v === null || v === undefined) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "number" || typeof v === "string" || typeof v === "bigint") return v;
      return String(v);
    };
    const asRows = (table: string): Array<Record<string, unknown>> =>
      Array.isArray(payload[table])
        ? (payload[table] as unknown[]).filter(
            (r): r is Record<string, unknown> => r !== null && typeof r === "object",
          )
        : [];
    const columnsOf = (table: string): Set<string> =>
      new Set(
        this.all(tx, `PRAGMA table_info(${JSON.stringify(table)})`).map((r) =>
          String(r["name"]),
        ),
      );
    const insertRow = (
      table: string,
      row: Record<string, unknown>,
    ): number => {
      const allowed = columnsOf(table);
      const cols = Object.keys(row).filter((c) => allowed.has(c));
      if (cols.length === 0) return 0;
      // Value validation: envelopes are untrusted input. Column
      // whitelist stops identifier injection; these checks stop
      // poisoned money/count values from entering aggregates.
      const INTEGER_COLS = new Set([
        "count", "factor_scaled", "percent_scaled", "usd_micros",
        "usd_micros_per_million", "exact_scaled_usd", "tier_min_context",
        "seq", "src_rowid", "date_from", "effective_to", "effective_from",
      ]);
      for (const col of cols) {
        const v = row[col];
        if (col === "raw_data" && typeof v === "string" && v !== "") {
          throw new Error("import: raw_data must be empty in sanitized envelopes");
        }
        if (table === "plan_version" && col === "kind" && v !== null && v !== undefined) {
          if (v !== "subscription" && v !== "free_period") {
            throw new Error(`import: plan_version.kind must be subscription|free_period, got ${JSON.stringify(v)}`);
          }
        }
        if (table === "plan_version" && col === "monthly_price_usd_micros" && v !== null && v !== undefined) {
          if (!/^\d+$/.test(String(v))) {
            throw new Error("import: plan_version.monthly_price_usd_micros must be a non-negative integer string");
          }
          if (row["kind"] === "free_period" && String(v) !== "0") {
            throw new Error("import: free_period plan_version must have zero monthly price");
          }
        }
        if (table === "plan_version" && col === "effective_to" && v !== null && v !== undefined) {
          const from = row["effective_from"];
          if (from !== null && from !== undefined && Number(v) <= Number(from)) {
            throw new Error("import: plan_version.effective_to must be after effective_from");
          }
        }
        if (table === "plan_version" && col === "denominators_json" && v !== null && v !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(v));
          } catch {
            throw new Error("import: plan_version.denominators_json is not valid JSON");
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("import: plan_version.denominators_json must be an object");
          }
          for (const micros of Object.values(parsed as Record<string, unknown>)) {
            if (!/^\d+$/.test(String(micros))) {
              throw new Error("import: plan_version denominators must be non-negative integer strings");
            }
          }
        }
        if (INTEGER_COLS.has(col) && v !== null && v !== undefined) {
          const s = String(v);
          if (!/^-?\d+$/.test(s)) {
            throw new Error(`import: column ${table}.${col} must be an integer, got ${JSON.stringify(s)}`);
          }
          const n = BigInt(s);
          if (col === "count" && n < 0n) throw new Error(`import: ${table}.count must not be negative`);
          if (
            (col === "usd_micros" ||
              col === "usd_micros_per_million" ||
              col === "exact_scaled_usd") &&
            n < 0n
          ) {
            throw new Error(`import: ${table}.${col} must not be negative`);
          }
          if (col === "factor_scaled" && n <= 0n) throw new Error(`import: ${table}.factor_scaled must be positive`);
          if (col === "percent_scaled" && (n < 0n || n > 100_000_000n)) {
            throw new Error(`import: ${table}.percent_scaled out of range`);
          }
        }
      }
      const res = tx.execute(
        `INSERT OR IGNORE INTO ${table}(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        cols.map((c) => toSqlValue(row[c])),
      );
      return Number(res.changes);
    };
    const insertAll = (
      table: string,
      rows: Array<Record<string, unknown>>,
      transform?: (row: Record<string, unknown>) => Record<string, unknown>,
    ): void => {
      let inserted = 0;
      for (const row of rows) {
        inserted += insertRow(table, transform !== undefined ? transform(row) : row);
      }
      counts[table] = inserted;
    };

    // 1) Snapshots: remap by (source_kind, content_hash).
    const snapshotMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("price_snapshot")) {
        const existing = this.one(
          tx,
          "SELECT id, fetched_at, last_seen_at FROM price_snapshot WHERE source_kind = ? AND content_hash = ?",
          [String(row["source_kind"]), String(row["content_hash"])],
        );
        const exportedId = String(row["id"]);
        if (existing !== undefined) {
          snapshotMap.set(exportedId, String(existing["id"]));
          // Merge observation times: first seen min, last seen max.
          tx.execute(
            "UPDATE price_snapshot SET fetched_at = MIN(fetched_at, ?), last_seen_at = MAX(last_seen_at, ?) WHERE id = ?",
            [
              Number(row["fetched_at"]),
              Number(row["last_seen_at"] ?? row["fetched_at"]),
              String(existing["id"]),
            ],
          );
        } else {
          inserted += insertRow("price_snapshot", row);
          snapshotMap.set(exportedId, exportedId);
        }
      }
      counts["price_snapshot"] = inserted;
    }
    const snapId = (v: unknown): string => {
      const s = v === null || v === undefined ? "" : String(v);
      if (s === "") return "";
      const mapped = snapshotMap.get(s);
      if (mapped === undefined) {
        throw new Error(`import: snapshot_id ${s} not in payload snapshots (broken envelope)`);
      }
      return mapped;
    };

    // 2) Plans: remap by (provider_id, tier_key).
    const planMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("plan")) {
        const existing = this.one(
          tx,
          "SELECT id FROM plan WHERE provider_id = ? AND tier_key = ?",
          [String(row["provider_id"]), String(row["tier_key"])],
        );
        const exportedId = String(row["id"]);
        if (existing !== undefined) {
          planMap.set(exportedId, String(existing["id"]));
        } else {
          inserted += insertRow("plan", row);
          planMap.set(exportedId, exportedId);
        }
      }
      counts["plan"] = inserted;
    }

    // 2b) Sessions (sanitized identity; fork lineage must survive
    // import). Conflicting fork/time metadata for an existing
    // session is an explicit error, not a silent ignore.
    {
      let inserted = 0;
      for (const row of asRows("src_session")) {
        const existing = this.one(
          tx,
          "SELECT fork_session_id, fork_boundary, time_created FROM src_session WHERE device_id = ? AND id = ?",
          [String(row["device_id"]), String(row["id"])],
        );
        if (existing !== undefined) {
          const differs =
            String(existing["fork_session_id"] ?? "") !== String(row["fork_session_id"] ?? "") ||
            String(existing["fork_boundary"] ?? "") !== String(row["fork_boundary"] ?? "") ||
            Number(existing["time_created"]) !== Number(row["time_created"]);
          if (differs) {
            throw new Error(
              `import: src_session conflict for ${String(row["device_id"])}/${String(row["id"])}`,
            );
          }
          continue;
        }
        inserted += insertRow("src_session", row);
      }
      counts["src_session"] = inserted;
    }

    // 3) Revisions: remap by (device_id, message_id, raw_hash).
    const revisionMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("src_message_revision")) {
        const existing = this.one(
          tx,
          `SELECT revision_id, provider_id, model_id, time_created
           FROM src_message_revision
           WHERE device_id = ? AND message_id = ? AND raw_hash = ?`,
          [String(row["device_id"]), String(row["message_id"]), String(row["raw_hash"])],
        );
        const exportedId = String(row["revision_id"]);
        if (existing !== undefined) {
          const localSame =
            String(existing["provider_id"] ?? "") === String(row["provider_id"] ?? "") &&
            String(existing["model_id"] ?? "") === String(row["model_id"] ?? "") &&
            Number(existing["time_created"]) === Number(row["time_created"]);
          if (!localSame) {
            throw new Error(
              `import: revision conflict for ${String(row["device_id"])}/${String(row["message_id"])} (same natural key, different content)`,
            );
          }
          revisionMap.set(exportedId, String(existing["revision_id"]));
        } else {
          inserted += insertRow("src_message_revision", {
            ...row,
            raw_data: typeof row["raw_data"] === "string" ? row["raw_data"] : "",
          });
          revisionMap.set(exportedId, exportedId);
        }
      }
      counts["src_message_revision"] = inserted;
    }
    const revId = (v: unknown): string => {
      const s = String(v);
      const mapped = revisionMap.get(s);
      if (mapped === undefined) {
        throw new Error(`import: revision_id ${s} not in payload revisions (broken envelope)`);
      }
      return mapped;
    };

    // 4) Snapshot children (snapshot_id remapped).
    for (const table of ["price_rate", "model_alias", "go_monthly_usage", "peak_multiplier", "model_privacy"]) {
      insertAll(table, asRows(table), (row) => ({
        ...row,
        snapshot_id: snapId(row["snapshot_id"]),
      }));
    }
    // 5) Plan versions (plan_id remapped; conflicting version = error).
    const planVersionMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("plan_version")) {
        const out: Record<string, unknown> = {
          ...row,
          plan_id: planMap.get(String(row["plan_id"])) ?? String(row["plan_id"]),
        };
        const existing = this.one(
          tx,
          `SELECT id, monthly_price_usd_micros, effective_from, tier_key, windows_json, kind, effective_to, denominators_json
           FROM plan_version WHERE plan_id = ? AND version = ?`,
          [String(out["plan_id"]), Number(out["version"])],
        );
        if (existing !== undefined) {
          const normKind = (v: unknown): string =>
            v === null || v === undefined || v === "" ? "subscription" : String(v);
          const normInt = (v: unknown): string =>
            v === null || v === undefined || v === "" ? "" : String(Number(v));
          const normJson = (v: unknown): string =>
            v === null || v === undefined || v === "" ? "" : String(v);
          // Canonical JSON compare: key order in stored JSON text
          // must not manufacture a conflict on re-import.
          const canonicalJson = (v: unknown): string => {
            const text = normJson(v);
            if (text === "") return "";
            try {
              const sortDeep = (x: unknown): unknown => {
                if (Array.isArray(x)) return x.map(sortDeep);
                if (x !== null && typeof x === "object") {
                  const entries = Object.entries(x as Record<string, unknown>).sort(
                    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
                  );
                  return Object.fromEntries(entries.map(([k, val]) => [k, sortDeep(val)]));
                }
                return x;
              };
              return JSON.stringify(sortDeep(JSON.parse(text) as unknown));
            } catch {
              return text;
            }
          };
          const differs =
            String(existing["monthly_price_usd_micros"]) !== String(out["monthly_price_usd_micros"]) ||
            Number(existing["effective_from"]) !== Number(out["effective_from"]) ||
            String(existing["tier_key"]) !== String(out["tier_key"]) ||
            canonicalJson(existing["windows_json"]) !== canonicalJson(out["windows_json"]) ||
            normKind(existing["kind"]) !== normKind(out["kind"]) ||
            normInt(existing["effective_to"]) !== normInt(out["effective_to"]) ||
            canonicalJson(existing["denominators_json"]) !== canonicalJson(out["denominators_json"]);
          if (differs) {
            throw new Error(
              `import: plan_version conflict for plan ${String(out["plan_id"])} version ${String(out["version"])}`,
            );
          }
          planVersionMap.set(String(row["id"]), String(existing["id"]));
          continue;
        }
        inserted += insertRow("plan_version", out);
        planVersionMap.set(String(row["id"]), String(out["id"]));
      }
      counts["plan_version"] = inserted;
    }
    // 6) Revision children.
    insertAll("revision_norm", asRows("revision_norm"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
    }));
    insertAll("token_count", asRows("token_count"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
    }));
    // 7) Cost facts and attempts.
    insertAll("msg_cost", asRows("msg_cost"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
      snapshot_id: snapId(row["snapshot_id"]),
      plan_version_id:
        row["plan_version_id"] === null || row["plan_version_id"] === undefined || row["plan_version_id"] === ""
          ? null
          : (() => {
              const mapped = planVersionMap.get(String(row["plan_version_id"]));
              if (mapped === undefined) {
                throw new Error(
                  `import: plan_version_id ${String(row["plan_version_id"])} not in payload plan_versions (broken envelope)`,
                );
              }
              return mapped;
            })(),
    }));
    insertAll("pricing_attempt", asRows("pricing_attempt"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
      snapshot_id: snapId(row["snapshot_id"]),
    }));
    // 8) Residual + journal.
    insertAll("residual_observation", asRows("residual_observation"));
    insertAll("residual_window", asRows("residual_window"));
    insertAll("decision_journal", asRows("decision_journal"));
    // Outcomes: explicit natural-key conflict checks. A row whose
    // (device,message,signal,verdict) already exists with different
    // provider/model/etc. is a conflict error, never a silent
    // INSERT OR IGNORE drop. `reason` is excluded from comparison
    // (exports blank it by design).
    {
      let inserted = 0;
      const cmp = (a: unknown, b: unknown): boolean =>
        String(a ?? "") === String(b ?? "");
      const outcomeDiffers = (
        existing: Record<string, unknown>,
        row: Record<string, unknown>,
      ): boolean =>
        !cmp(existing["provider_id"], row["provider_id"]) ||
        !cmp(existing["model_id"], row["model_id"]) ||
        !cmp(existing["variant"], row["variant"]) ||
        !cmp(existing["task_class"], row["task_class"]) ||
        !cmp(existing["verdict"], row["verdict"]) ||
        !cmp(existing["source"], row["source"]) ||
        !cmp(existing["session_id"], row["session_id"]) ||
        !cmp(existing["decision_id"], row["decision_id"]);
      for (const row of asRows("model_outcome")) {
        const byId = this.one(
          tx,
          "SELECT provider_id, model_id, variant, task_class, verdict, source, session_id, decision_id FROM model_outcome WHERE id = ?",
          [String(row["id"])],
        );
        if (byId !== undefined) {
          if (outcomeDiffers(byId, row)) {
            throw new Error(
              `import: model_outcome id ${String(row["id"])} already exists with different content`,
            );
          }
          continue; // identical re-import: idempotent no-op
        }
        if (row["message_id"] !== null && row["message_id"] !== undefined) {
          const signal = String(row["signal"] ?? "manual_mark");
          const byKey = this.one(
            tx,
            `SELECT provider_id, model_id, variant, task_class, verdict, source, session_id, decision_id
             FROM model_outcome
             WHERE COALESCE(device_id, '') = COALESCE(?, '') AND message_id = ? AND signal = ? AND verdict = ?`,
            [
              row["device_id"] == null ? null : String(row["device_id"]),
              String(row["message_id"]),
              signal,
              String(row["verdict"]),
            ],
          );
          if (byKey !== undefined) {
            if (outcomeDiffers(byKey, row)) {
              throw new Error(
                `import: model_outcome conflict for device ${String(row["device_id"] ?? "")} message ${String(row["message_id"])} signal ${signal} verdict ${String(row["verdict"])} (same natural key, different content)`,
              );
            }
            continue; // same mark under a different ULID: duplicate, skip
          }
        }
        inserted += insertRow("model_outcome", row);
      }
      counts["model_outcome"] = inserted;
    }
    return counts;
  }
}

class DatabaseAdapter implements SidecarDatabase {
  private depth = 0;
  constructor(
    private readonly db: DatabaseSync,
    private readonly readOnly = false,
  ) {}

  transaction<T>(work: (tx: StorageTransaction) => T): T {
    if (this.depth > 0) {
      throw new Error("sidecar: nested transactions are not supported");
    }
    this.depth++;
    try {
      // Read-only connections take a deferred transaction: any write
      // attempt inside fails at the SQLite layer instead of silently
      // persisting (dry-run previews must truly write nothing).
      this.db.exec(this.readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
      try {
        const result = work(new TxAdapter(this.db));
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    } finally {
      this.depth--;
    }
  }

  close(): void {
    this.db.close();
  }
}

class TxAdapter implements StorageTransaction {
  constructor(private readonly db: DatabaseSync) {}

  execute(sql: string, params: readonly SqlValue[] = []): { changes: number | bigint } {
    const stmt = this.db.prepare(sql);
    const info = stmt.run(...(params as Array<string | number | bigint | null | Uint8Array>));
    return { changes: info.changes };
  }

  query<Row>(sql: string, params: readonly SqlValue[], mapRow: (row: SqlRow) => Row): Row[] {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...(params as Array<SqlValue>)) as Array<Record<string, SqlValue>>;
    return rows.map((r) => mapRow(r));
  }

  queryOne<Row>(
    sql: string,
    params: readonly SqlValue[],
    mapRow: (row: SqlRow) => Row,
  ): Row | undefined {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...(params as Array<SqlValue>)) as Record<string, SqlValue> | undefined;
    return row === undefined ? undefined : mapRow(row);
  }
}

export interface OpenedSidecar {
  readonly database: SidecarDatabase;
  readonly store: SqliteSidecar;
  readonly port: SidecarStoragePort;
}

function tableCols(db: DatabaseSync, table: string): Array<{ name: string }> {
  return db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

/**
 * Transactional v1 -> v2 migration (caller holds BEGIN IMMEDIATE with
 * foreign_keys OFF). Rebuilds peak_multiplier (rule_kind split),
 * token_count (norm_version in PK) + revision_norm extraction,
 * msg_cost/pricing_attempt split with sentinel snapshot ids, plan
 * dedupe for the unique index, snapshot last_seen normalization,
 * and ingest_state restructure. Conflicting priced duplicates
 * (same derivation key, different exact values) abort the migration.
 */
function migrateV1toV2(db: DatabaseSync): void {
  // --- plans: merge duplicates by (provider_id, tier_key) ---
  if (hasTable(db, "plan") && hasTable(db, "plan_version")) {
    const dupGroups = db
      .prepare(
        `SELECT provider_id, tier_key FROM plan
         GROUP BY provider_id, tier_key HAVING COUNT(*) > 1`,
      )
      .all() as Array<{ provider_id: string; tier_key: string }>;
    for (const group of dupGroups) {
      const plans = db
        .prepare("SELECT id FROM plan WHERE provider_id = ? AND tier_key = ? ORDER BY id ASC")
        .all(group.provider_id, group.tier_key) as Array<{ id: string }>;
      const canonical = plans[0]?.id as string;
      for (const dup of plans.slice(1)) {
        const versions = db
          .prepare("SELECT * FROM plan_version WHERE plan_id = ?")
          .all(dup.id) as Array<Record<string, unknown>>;
        for (const v of versions) {
          const existing = db
            .prepare("SELECT * FROM plan_version WHERE plan_id = ? AND version = ?")
            .get(canonical, Number(v["version"])) as Record<string, unknown> | undefined;
          if (existing !== undefined) {
            const differs =
              String(existing["monthly_price_usd_micros"]) !== String(v["monthly_price_usd_micros"]) ||
              Number(existing["effective_from"]) !== Number(v["effective_from"]) ||
              String(existing["tier_key"]) !== String(v["tier_key"]) ||
              String(existing["windows_json"]) !== String(v["windows_json"]);
            if (differs) {
              throw new Error(
                `sidecar migration: conflicting plan_version ${String(v["version"])} for ${group.provider_id}/${group.tier_key}`,
              );
            }
            // Identical twin version: the canonical row wins. Remap
            // cost-row attributions to it, then delete the duplicate
            // version row so deleting the duplicate plan below does
            // not leave an orphan plan_version (FK violation).
            if (hasTable(db, "msg_cost")) {
              const costCols = tableCols(db, "msg_cost").map((c) => c.name);
              if (costCols.includes("plan_version_id")) {
                db.prepare(
                  "UPDATE msg_cost SET plan_version_id = ? WHERE plan_version_id = ?",
                ).run(String(existing["id"]), String(v["id"]));
              }
            }
            db.prepare("DELETE FROM plan_version WHERE plan_id = ? AND version = ?")
              .run(dup.id, Number(v["version"]));
          } else {
            db.prepare("UPDATE plan_version SET plan_id = ? WHERE plan_id = ? AND version = ?")
              .run(canonical, dup.id, Number(v["version"]));
          }
        }
        db.prepare("DELETE FROM plan WHERE id = ?").run(dup.id);
      }
    }
  }

  // --- src_session: fork lineage columns ---
  if (hasTable(db, "src_session")) {
    const sessCols = tableCols(db, "src_session").map((c) => c.name);
    if (!sessCols.includes("fork_session_id")) {
      db.exec("ALTER TABLE src_session ADD COLUMN fork_session_id TEXT");
    }
    if (!sessCols.includes("fork_boundary")) {
      db.exec("ALTER TABLE src_session ADD COLUMN fork_boundary TEXT");
    }
  }

  // --- price_snapshot: last_seen_at column + normalization ---
  if (hasTable(db, "price_snapshot")) {
    if (!tableCols(db, "price_snapshot").some((c) => c.name === "last_seen_at")) {
      db.exec("ALTER TABLE price_snapshot ADD COLUMN last_seen_at INTEGER");
    }
    db.exec(
      `UPDATE price_snapshot
       SET last_seen_at = CASE WHEN last_seen_at IS NULL OR last_seen_at < fetched_at
                               THEN fetched_at ELSE last_seen_at END`,
    );
  }

  // --- peak_multiplier rebuild with explicit rule_kind ---
  if (hasTable(db, "peak_multiplier")) {
    const cols = tableCols(db, "peak_multiplier").map((c) => c.name);
    const hasDateFrom = cols.includes("date_from");
    const hasRuleKind = cols.includes("rule_kind");
    const kindExpr = hasRuleKind
      ? "rule_kind"
      : hasDateFrom
        ? "CASE WHEN date_from IS NOT NULL THEN 'date' ELSE 'time' END"
        : "'time'";
    const dateExpr = hasDateFrom ? "COALESCE(date_from, 0)" : "0";
    db.exec(`
      CREATE TABLE peak_multiplier_v2 (
        snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
        provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
        factor_scaled INTEGER NOT NULL CHECK (factor_scaled > 0),
        utc_days TEXT NOT NULL, utc_windows TEXT NOT NULL,
        rule_kind TEXT NOT NULL CHECK (rule_kind IN ('time', 'date')),
        date_from INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from),
        CHECK ((rule_kind = 'time' AND date_from = 0) OR (rule_kind = 'date' AND utc_days = '' AND utc_windows = ''))
      );
      INSERT OR IGNORE INTO peak_multiplier_v2
        SELECT snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows,
               ${kindExpr}, ${dateExpr}
        FROM peak_multiplier;
      DROP TABLE peak_multiplier;
      ALTER TABLE peak_multiplier_v2 RENAME TO peak_multiplier;
    `);
  }

  // --- src_message_revision + revision_norm + token_count rebuild ---
  if (hasTable(db, "src_message_revision")) {
    const revCols = tableCols(db, "src_message_revision").map((c) => c.name);
    const hasNormCols = revCols.includes("norm_version");
    if (hasNormCols) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS revision_norm (
          revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
          norm_version TEXT NOT NULL, norm_status TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (revision_id, norm_version)
        );
        INSERT OR IGNORE INTO revision_norm(revision_id, norm_version, norm_status, created_at)
          SELECT revision_id, norm_version, norm_status, created_at FROM src_message_revision;
      `);
      db.exec(`
        CREATE TABLE token_count_v2 (
          revision_id TEXT NOT NULL, norm_version TEXT NOT NULL,
          kind TEXT NOT NULL, unit TEXT NOT NULL, count INTEGER NOT NULL,
          PRIMARY KEY (revision_id, norm_version, kind, unit),
          FOREIGN KEY (revision_id, norm_version) REFERENCES revision_norm(revision_id, norm_version)
        );
        INSERT OR IGNORE INTO token_count_v2(revision_id, norm_version, kind, unit, count)
          SELECT tc.revision_id, r.norm_version, tc.kind, tc.unit, tc.count
          FROM token_count tc JOIN src_message_revision r ON r.revision_id = tc.revision_id;
        CREATE TABLE src_message_revision_v2 (
          revision_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, message_id TEXT NOT NULL,
          src_rowid INTEGER NOT NULL, session_id TEXT NOT NULL, source_type TEXT NOT NULL,
          seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
          provider_id TEXT, model_id TEXT, variant TEXT, stored_cost_text TEXT,
          raw_data TEXT NOT NULL, raw_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
          revoked_at INTEGER,
          UNIQUE (device_id, message_id, raw_hash)
        );
        INSERT OR IGNORE INTO src_message_revision_v2
          SELECT revision_id, device_id, message_id, src_rowid, session_id, source_type,
                 seq, time_created, time_updated, provider_id, model_id, variant,
                 stored_cost_text, raw_data, raw_hash, created_at, NULL
          FROM src_message_revision;
      `);
      db.exec("DROP TABLE token_count");
      db.exec("DROP TABLE src_message_revision");
      db.exec("ALTER TABLE src_message_revision_v2 RENAME TO src_message_revision");
      db.exec("ALTER TABLE token_count_v2 RENAME TO token_count");
    }
  }

  // --- msg_cost split into priced facts + pricing_attempt ---
  if (hasTable(db, "msg_cost")) {
    const costCols = tableCols(db, "msg_cost").map((c) => c.name);
    if (!costCols.includes("pricing_basis")) {
      db.exec("ALTER TABLE msg_cost ADD COLUMN pricing_basis TEXT NOT NULL DEFAULT 'at_time'");
    }
    db.exec(
      `UPDATE msg_cost SET pricing_basis = 'retroactive_estimate'
       WHERE pricing_basis = 'at_time' AND lines_json LIKE '%"retroactive":true%'`,
    );
    const hasStatus = costCols.includes("status");
    const pricedWhere = hasStatus ? "status = 'priced'" : "1 = 1";
    const conflicts = db
      .prepare(
        `SELECT revision_id, norm_version, algo_version,
                COALESCE(snapshot_id, '') AS snap, pricing_basis,
                COUNT(DISTINCT exact_scaled_usd) AS distincts
         FROM msg_cost WHERE ${pricedWhere}
         GROUP BY revision_id, norm_version, algo_version, snap, pricing_basis
         HAVING distincts > 1 LIMIT 1`,
      )
      .get() as unknown;
    if (conflicts !== undefined) {
      throw new Error(
        "sidecar migration: conflicting priced msg_cost rows (same derivation key, different exact values); refusing to guess",
      );
    }
    db.exec(`
      CREATE TABLE msg_cost_v2 (
        revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
        norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
        snapshot_id TEXT NOT NULL DEFAULT '', plan_version_id TEXT,
        exact_scaled_usd TEXT NOT NULL, lines_json TEXT,
        pricing_basis TEXT NOT NULL DEFAULT 'at_time',
        priced_at INTEGER NOT NULL,
        PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, pricing_basis)
      );
      CREATE TABLE pricing_attempt (
        revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
        norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
        snapshot_id TEXT NOT NULL DEFAULT '', pricing_basis TEXT NOT NULL DEFAULT 'at_time',
        reason TEXT NOT NULL, attempted_at INTEGER NOT NULL,
        PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, pricing_basis)
      );
    `);
    if (hasStatus) {
      db.exec(`
        INSERT OR IGNORE INTO msg_cost_v2
          SELECT revision_id, norm_version, algo_version, COALESCE(snapshot_id, ''),
                 plan_version_id, exact_scaled_usd, lines_json, pricing_basis, priced_at
          FROM msg_cost WHERE status = 'priced';
        INSERT OR IGNORE INTO pricing_attempt
          SELECT revision_id, norm_version, algo_version, COALESCE(snapshot_id, ''),
                 pricing_basis, COALESCE(unknown_reason, 'unknown_token_semantics'), priced_at
          FROM msg_cost WHERE status = 'unknown';
      `);
    } else {
      db.exec(`
        INSERT OR IGNORE INTO msg_cost_v2
          SELECT revision_id, norm_version, algo_version, COALESCE(snapshot_id, ''),
                 plan_version_id, exact_scaled_usd, lines_json, pricing_basis, priced_at
          FROM msg_cost;
      `);
    }
    db.exec("DROP TABLE msg_cost");
    db.exec("ALTER TABLE msg_cost_v2 RENAME TO msg_cost");
  }

  // --- ingest_state restructure ---
  if (hasTable(db, "ingest_state")) {
    const stateCols = tableCols(db, "ingest_state").map((c) => c.name);
    if (!stateCols.includes("identity_json")) {
      const rows = db.prepare("SELECT * FROM ingest_state").all() as Array<
        Record<string, unknown>
      >;
      db.exec(`
        CREATE TABLE ingest_state_v2 (
          device_id TEXT PRIMARY KEY, cursor_rowid INTEGER NOT NULL,
          updated_watermark_ms INTEGER NOT NULL DEFAULT 0,
          identity_json TEXT NOT NULL DEFAULT '{}', change_json TEXT NOT NULL DEFAULT '{}',
          last_full_resync_at INTEGER, updated_at INTEGER NOT NULL
        );
      `);
      const insert = db.prepare(
        `INSERT INTO ingest_state_v2(device_id, cursor_rowid, updated_watermark_ms, identity_json, change_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        const rawFp = String(row["fingerprint"] ?? "{}");
        let identity: Record<string, unknown> = {};
        let change: Record<string, unknown> = {};
        let watermark = 0;
        let cursor = Number(row["cursor_rowid"] ?? 0);
        try {
          const parsed = JSON.parse(rawFp) as Record<string, unknown>;
          const fp = (parsed["fingerprint"] ?? parsed) as Record<string, unknown>;
          identity = {
            schemaHash: fp["schemaHash"] ?? null,
            userVersion: fp["userVersion"] ?? null,
            headerSchemaCookie: fp["headerSchemaCookie"] ?? null,
            fileInode: fp["fileInode"] ?? null,
          };
          change = {
            walHash: fp["walHash"] ?? null,
            walSize: fp["walSize"] ?? null,
            fileSize: fp["fileSize"] ?? null,
            dataVersion: fp["dataVersion"] ?? null,
            headerChangeCounter: fp["headerChangeCounter"] ?? null,
          };
          watermark =
            typeof parsed["updatedWatermarkMs"] === "number"
              ? parsed["updatedWatermarkMs"]
              : 0;
        } catch {
          // Preserve the original text for diagnosis; force a safe
          // full resync instead of guessing an identity.
          change = { legacyUnparseable: rawFp.slice(0, 500) };
          cursor = 0;
        }
        insert.run(
          String(row["device_id"]),
          cursor,
          watermark,
          JSON.stringify(identity),
          JSON.stringify(change),
          Number(row["updated_at"] ?? 0),
        );
      }
      db.exec("DROP TABLE ingest_state");
      db.exec("ALTER TABLE ingest_state_v2 RENAME TO ingest_state");
    }
  }
}

function readSchemaVersion(db: DatabaseSync): string | undefined {
  if (!hasTable(db, "meta")) return undefined;
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  return row?.value;
}

/**
 * Execute a statement that only needs the database lock, retrying
 * briefly on SQLITE_BUSY. journal_mode changes and BEGIN IMMEDIATE
 * on a just-created file can report "locked" even with busy_timeout
 * set when two processes initialize the same sidecar at once.
 */
function execWithBusyRetry(db: DatabaseSync, sql: string): void {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      db.exec(sql);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/locked|busy/i.test(message) || attempt === 49) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

export function openSidecar(path: string, options: SidecarStorageOptions): OpenedSidecar {
  if (options.create) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path, {
    readOnly: options.readOnly ?? false,
    open: true,
  });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // Version gate BEFORE any DDL (both modes).
    const existingVersion = readSchemaVersion(db);
    const numericVersion =
      existingVersion === undefined ? undefined : Number(existingVersion);
    if (
      existingVersion !== undefined &&
      (numericVersion === undefined || Number.isNaN(numericVersion) || numericVersion > Number(SIDECAR_SCHEMA_VERSION) || numericVersion < 1)
    ) {
      throw new Error(
        `sidecar: unsupported schema_version ${existingVersion}; export data first, then rebuild the sidecar`,
      );
    }
    if (!options.create) {
      if (existingVersion === undefined) {
        throw new Error("sidecar: schema not initialized (open with create first)");
      }
      if (existingVersion !== SIDECAR_SCHEMA_VERSION) {
        throw new Error(
          `sidecar: schema_version ${existingVersion} needs migration to ${SIDECAR_SCHEMA_VERSION}; open with create=true to migrate`,
        );
      }
    }
    if (options.create) {
      execWithBusyRetry(db, "PRAGMA journal_mode = WAL");
      // FK OFF before BEGIN (pragma is a no-op inside a transaction),
      // transactional v1->v2 migration, FK ON verified after COMMIT.
      db.exec("PRAGMA foreign_keys = OFF");
      execWithBusyRetry(db, "BEGIN IMMEDIATE");
      try {
        // Re-read the version INSIDE the write transaction: a
        // concurrent initializer may have migrated/inserted the
        // schema version while we waited for the lock. Acting on the
        // stale pre-lock read re-runs migration or re-inserts meta.
        const freshVersion = readSchemaVersion(db) ?? existingVersion;
        if (freshVersion === "1") {
          migrateV1toV2(db);
        }
        // Dedupe legacy outcome duplicates BEFORE SCHEMA creates the
        // unique index that would otherwise fail the whole open.
        if (hasTable(db, "model_outcome")) {
          const cols = tableCols(db, "model_outcome").map((c) => c.name);
          if (
            cols.includes("message_id") &&
            cols.includes("signal") &&
            cols.includes("verdict")
          ) {
            const deviceExpr = cols.includes("device_id")
              ? "COALESCE(device_id, '')"
              : "''";
            db.exec(
              `DELETE FROM model_outcome WHERE message_id IS NOT NULL AND rowid NOT IN (
                 SELECT MAX(rowid) FROM model_outcome
                 WHERE message_id IS NOT NULL
                 GROUP BY ${deviceExpr}, message_id, signal, verdict)`,
            );
          }
        }
        db.exec(SCHEMA);
        // Additive repair: journal linkage columns on databases whose
        // decision_journal predates them (v1 shapes and early v2).
        if (hasTable(db, "decision_journal")) {
          const journalCols = tableCols(db, "decision_journal").map((c) => c.name);
          for (const col of ["device_id", "message_id", "session_id"]) {
            if (!journalCols.includes(col)) {
              db.exec(`ALTER TABLE decision_journal ADD COLUMN ${col} TEXT`);
            }
          }
        }
        // Outcome linkage column + idempotency index on pre-existing DBs.
        if (hasTable(db, "model_outcome")) {
          const outcomeCols = tableCols(db, "model_outcome").map((c) => c.name);
          if (!outcomeCols.includes("decision_id")) {
            db.exec("ALTER TABLE model_outcome ADD COLUMN decision_id TEXT");
          }
          db.exec(
            `DELETE FROM model_outcome WHERE message_id IS NOT NULL AND rowid NOT IN (
               SELECT MAX(rowid) FROM model_outcome
               WHERE message_id IS NOT NULL
               GROUP BY COALESCE(device_id, ''), message_id, signal, verdict)`,
          );
          db.exec("DROP INDEX IF EXISTS model_outcome_message_signal_key");
          db.exec(
            `CREATE UNIQUE INDEX IF NOT EXISTS model_outcome_message_signal_key
             ON model_outcome (COALESCE(device_id, ''), message_id, signal, verdict)
             WHERE message_id IS NOT NULL`,
          );
        }
        // Entitlement-era columns on plan_version (pre-era DBs).
        if (hasTable(db, "plan_version")) {
          const planCols = tableCols(db, "plan_version").map((c) => c.name);
          if (!planCols.includes("kind")) {
            db.exec(
              "ALTER TABLE plan_version ADD COLUMN kind TEXT NOT NULL DEFAULT 'subscription'",
            );
          }
          if (!planCols.includes("effective_to")) {
            db.exec("ALTER TABLE plan_version ADD COLUMN effective_to INTEGER");
          }
          if (!planCols.includes("denominators_json")) {
            db.exec("ALTER TABLE plan_version ADD COLUMN denominators_json TEXT");
          }
        }
        // Backfill structured residual windows from stored payloads.
        // json_each over an ARRAY yields the element index as .key, so
        // the window name must come from the element's own $.key, and
        // only genuinely numeric percent/key values may be backfilled
        // (CAST of text would silently become 0). Rows an earlier
        // buggy backfill wrote under the array index are removed first.
        if (hasTable(db, "residual_observation") && hasTable(db, "residual_window")) {
          db.exec(`
            DELETE FROM residual_window WHERE EXISTS (
              SELECT 1 FROM residual_observation o, json_each(o.payload_json, '$.windows') je
              WHERE o.id = residual_window.observation_id
                AND json_valid(o.payload_json)
                AND CAST(je.key AS TEXT) = residual_window.window_key
                AND json_type(je.value, '$.key') = 'text'
                AND json_extract(je.value, '$.key') <> residual_window.window_key)
          `);
          db.exec(`
            INSERT OR IGNORE INTO residual_window(observation_id, window_key, percent_scaled, resets_at, status)
            SELECT o.id, json_extract(je.value, '$.key'),
                   CAST(ROUND(json_extract(je.value, '$.percent') * 1000000) AS INTEGER),
                   CASE WHEN json_type(je.value, '$.resetsAtMs') IN ('integer', 'real')
                        THEN CAST(json_extract(je.value, '$.resetsAtMs') AS INTEGER) END,
                   COALESCE(json_extract(je.value, '$.status'), '')
            FROM residual_observation o, json_each(o.payload_json, '$.windows') je
            WHERE o.kind = 'observed' AND json_valid(o.payload_json)
              AND json_type(je.value, '$.key') = 'text'
              AND json_type(je.value, '$.percent') IN ('integer', 'real')
          `);
        }
        const now = Date.now();
        if (freshVersion === undefined) {
          db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(
            SIDECAR_SCHEMA_VERSION,
          );
        } else if (freshVersion !== SIDECAR_SCHEMA_VERSION) {
          db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
            SIDECAR_SCHEMA_VERSION,
          );
        }
        db.prepare(
          "INSERT OR IGNORE INTO schema_migration(version, applied_at) VALUES (?, ?)",
        ).run(Number(SIDECAR_SCHEMA_VERSION), now);
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    }
    db.exec("PRAGMA foreign_keys = ON");
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    if (fkRow.foreign_keys !== 1) {
      throw new Error("sidecar: failed to enable foreign_keys enforcement");
    }
    const database = new DatabaseAdapter(db, options.readOnly === true);
    const store = new SqliteSidecar(db);
    const port: SidecarStoragePort = {
      open: (p, o) => openSidecar(p, o).database,
    };
    return { database, store, port };
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Convenience: open with create=true and run schema init (for CLI/tests). */
export function createSidecar(path: string): OpenedSidecar {
  return openSidecar(path, { create: true });
}
