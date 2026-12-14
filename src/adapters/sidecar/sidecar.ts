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
  DecisionEventInput,
  IngestState,
  MessageRevisionInput,
  PricedFact,
  ResidualObservationInput,
  SidecarStorePort,
  SourceSessionRow,
  StoredRevision,
  UnpricedByProviderRow,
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

export const SIDECAR_SCHEMA_VERSION = "1";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ingest_state (
  device_id TEXT PRIMARY KEY, cursor_rowid INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS src_session (
  device_id TEXT NOT NULL, id TEXT NOT NULL, project_id TEXT, parent_id TEXT,
  title TEXT, directory TEXT, agent TEXT, model_json TEXT,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  PRIMARY KEY (device_id, id)
);
CREATE TABLE IF NOT EXISTS src_message_revision (
  revision_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, message_id TEXT NOT NULL,
  src_rowid INTEGER NOT NULL, session_id TEXT NOT NULL, source_type TEXT NOT NULL,
  seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  provider_id TEXT, model_id TEXT, variant TEXT, stored_cost_text TEXT,
  raw_data TEXT NOT NULL, raw_hash TEXT NOT NULL, norm_version TEXT NOT NULL,
  norm_status TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE (device_id, message_id, raw_hash)
);
CREATE INDEX IF NOT EXISTS src_msg_revision_message_idx
  ON src_message_revision (device_id, message_id);
CREATE TABLE IF NOT EXISTS token_count (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  kind TEXT NOT NULL, unit TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (revision_id, kind, unit)
);
CREATE TABLE IF NOT EXISTS price_snapshot (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL, last_seen_at INTEGER, content_hash TEXT NOT NULL,
  UNIQUE (source_kind, content_hash)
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
  factor_scaled INTEGER NOT NULL, utc_days TEXT NOT NULL, utc_windows TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows)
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
CREATE TABLE IF NOT EXISTS plan_version (
  plan_id TEXT NOT NULL REFERENCES plan(id), id TEXT NOT NULL, version INTEGER NOT NULL,
  monthly_price_usd_micros TEXT NOT NULL, effective_from INTEGER NOT NULL,
  tier_key TEXT NOT NULL, windows_json TEXT NOT NULL,
  PRIMARY KEY (plan_id, version)
);
CREATE TABLE IF NOT EXISTS msg_cost (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
  snapshot_id TEXT, plan_version_id TEXT, status TEXT NOT NULL,
  unknown_reason TEXT, exact_scaled_usd TEXT, lines_json TEXT,
  pricing_basis TEXT NOT NULL DEFAULT 'at_time',
  priced_at INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, plan_version_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS msg_cost_unique_key
  ON msg_cost (revision_id, norm_version, algo_version,
               COALESCE(snapshot_id, ''), COALESCE(plan_version_id, ''), pricing_basis);
CREATE TABLE IF NOT EXISTS residual_observation (
  id TEXT PRIMARY KEY, account_scope TEXT NOT NULL, kind TEXT NOT NULL,
  observed_at INTEGER NOT NULL, payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS decision_journal (
  id TEXT PRIMARY KEY, shown_at INTEGER NOT NULL, provider_id TEXT, model_id TEXT,
  variant TEXT, task_class TEXT, recommendation_json TEXT NOT NULL,
  reaction TEXT, source TEXT NOT NULL, reason TEXT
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
      "SELECT cursor_rowid, fingerprint FROM ingest_state WHERE device_id = ?",
      [deviceId],
    );
    if (row === undefined) return undefined;
    return {
      cursorRowid: Number(row["cursor_rowid"]),
      fingerprintJson: String(row["fingerprint"]),
    };
  }

  setIngestState(tx: StorageTransaction, deviceId: DeviceId, state: IngestState): void {
    tx.execute(
      `INSERT INTO ingest_state(device_id, cursor_rowid, fingerprint, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET cursor_rowid = excluded.cursor_rowid,
         fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
      [deviceId, state.cursorRowid, state.fingerprintJson, Date.now()],
    );
  }

  insertRevision(tx: StorageTransaction, revision: MessageRevisionInput): boolean {
    const revisionId = createUlid(Date.now(), randomBytes(10));
    const res = tx.execute(
      `INSERT OR IGNORE INTO src_message_revision(
         revision_id, device_id, message_id, src_rowid, session_id, source_type, seq,
         time_created, time_updated, provider_id, model_id, variant, stored_cost_text,
         raw_data, raw_hash, norm_version, norm_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        revisionId, revision.deviceId, revision.messageId, revision.srcRowid,
        revision.sessionId, revision.sourceType, revision.seq, revision.timeCreatedMs,
        revision.timeUpdatedMs, revision.providerId ?? null, revision.modelId ?? null,
        revision.variant ?? null, revision.storedCostText ?? null, revision.rawDataJson,
        revision.rawHash, revision.normVersion, revision.normStatus, Date.now(),
      ],
    );
    if (Number(res.changes) === 0) return false;
    for (const tc of revision.tokenCounts) {
      tx.execute(
        "INSERT OR IGNORE INTO token_count(revision_id, kind, unit, count) VALUES (?, ?, ?, ?)",
        [revisionId, tc.kind, tc.unit, tc.count],
      );
    }
    return true;
  }

  latestRawHash(tx: StorageTransaction, deviceId: DeviceId, messageId: string): string | undefined {
    const row = this.one(
      tx,
      `SELECT raw_hash FROM src_message_revision
       WHERE device_id = ? AND message_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      [deviceId, messageId],
    );
    return row !== undefined ? String(row["raw_hash"]) : undefined;
  }

  upsertSession(tx: StorageTransaction, deviceId: DeviceId, session: SourceSessionRow): void {
    tx.execute(
      `INSERT INTO src_session(device_id, id, project_id, parent_id, title, directory, agent, model_json, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id, id) DO UPDATE SET project_id = excluded.project_id,
         parent_id = excluded.parent_id, title = excluded.title, directory = excluded.directory,
         agent = excluded.agent, model_json = excluded.model_json,
         time_created = excluded.time_created, time_updated = excluded.time_updated`,
      [
        deviceId, session.id, session.projectId, session.parentId ?? null,
        session.title ?? null, session.directory ?? null, session.agent ?? null,
        session.modelJson ?? null, session.timeCreatedMs, session.timeUpdatedMs,
      ],
    );
  }

  countRevisions(tx: StorageTransaction): number {
    const row = this.one(tx, "SELECT COUNT(*) AS c FROM src_message_revision");
    return Number(row?.["c"] ?? 0);
  }

  listRevisionsForPricing(
    tx: StorageTransaction,
    afterRevisionId: string,
    limit: number,
  ): StoredRevision[] {
    const rows = this.all(
      tx,
      `SELECT revision_id, device_id, message_id, provider_id, model_id, time_created, norm_status
       FROM src_message_revision
       WHERE revision_id > ? ORDER BY revision_id ASC LIMIT ?`,
      [afterRevisionId, limit],
    );
    const out: StoredRevision[] = [];
    for (const row of rows) {
      const revisionId = String(row["revision_id"]) as EntityId;
      const tcs = this.all(
        tx,
        "SELECT kind, unit, count FROM token_count WHERE revision_id = ?",
        [revisionId],
      );
      out.push({
        revisionId,
        deviceId: asDeviceId(String(row["device_id"])),
        messageId: String(row["message_id"]),
        ...(row["provider_id"] != null ? { providerId: String(row["provider_id"]) } : {}),
        ...(row["model_id"] != null ? { modelId: String(row["model_id"]) } : {}),
        timeCreatedMs: Number(row["time_created"]),
        normStatus: String(row["norm_status"]) === "error" ? "error" : "ok",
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
      "SELECT revision_id FROM msg_cost WHERE norm_version = ? AND algo_version = ? AND status = 'priced'";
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
    // Manual dedupe: SQLite treats NULLs as distinct in the PK, so
    // INSERT OR IGNORE alone would duplicate null-snapshot rows.
    const existing = this.one(
      tx,
      `SELECT 1 AS x FROM msg_cost
       WHERE revision_id = ? AND norm_version = ? AND algo_version = ?
         AND snapshot_id IS ? AND plan_version_id IS ? AND pricing_basis = ?`,
      [
        row.revisionId, row.normVersion, row.algoVersion,
        row.snapshotId ?? null, row.planVersionId ?? null,
        row.pricingBasis ?? "at_time",
      ],
    );
    if (existing !== undefined) return false;
    const res = tx.execute(
      `INSERT OR IGNORE INTO msg_cost(
         revision_id, norm_version, algo_version, snapshot_id, plan_version_id,
         status, unknown_reason, exact_scaled_usd, lines_json, pricing_basis, priced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.revisionId, row.normVersion, row.algoVersion, row.snapshotId ?? null,
        row.planVersionId ?? null, row.status, row.unknownReason ?? null,
        row.exactScaledUsd !== undefined ? row.exactScaledUsd.toString() : null,
        row.linesJson ?? null, row.pricingBasis ?? "at_time", Date.now(),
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
         WHERE c.revision_id = r.revision_id AND c.status = 'priced'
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
                SELECT c.unknown_reason FROM msg_cost c
                WHERE c.revision_id = r.revision_id AND c.status = 'unknown'
                ORDER BY c.rowid DESC LIMIT 1), 'no_cost_row') AS reason,
              COUNT(*) AS n
       FROM src_message_revision r
       WHERE NOT EXISTS (
         SELECT 1 FROM src_message_revision newer
         WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
           AND (newer.created_at > r.created_at
                OR (newer.created_at = r.created_at AND newer.rowid > r.rowid)))
         AND NOT EXISTS (
           SELECT 1 FROM msg_cost p
           WHERE p.revision_id = r.revision_id AND p.status = 'priced'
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
    const row =
      status === undefined
        ? this.one(tx, "SELECT COUNT(*) AS c FROM msg_cost")
        : this.one(tx, "SELECT COUNT(*) AS c FROM msg_cost WHERE status = ?", [status]);
    return Number(row?.["c"] ?? 0);
  }

  saveSnapshot(tx: StorageTransaction, snapshot: CatalogSnapshot): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO price_snapshot(id, source_kind, source_url, fetched_at, content_hash)
       VALUES (?, ?, ?, ?, ?)`,
      [snapshot.id, snapshot.sourceKind, snapshot.sourceUrl, snapshot.fetchedAtMs, snapshot.contentHash],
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
          "INSERT OR IGNORE INTO peak_multiplier(snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows) VALUES (?, ?, ?, ?, ?, ?)",
          [
            snapshot.id, model.providerId, model.modelId, rule.factorScaled,
            rule.utcDays.join(","), JSON.stringify(rule.utcWindows),
          ],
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

  savePlan(tx: StorageTransaction, plan: Plan): void {
    tx.execute(
      "INSERT OR IGNORE INTO plan(id, provider_id, tier_key) VALUES (?, ?, ?)",
      [plan.id, plan.providerId, plan.tierKey],
    );
    for (const version of plan.versions) {
      tx.execute(
        `INSERT OR IGNORE INTO plan_version(plan_id, id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          plan.id, version.id, version.version,
          version.monthlyPriceUsdMicros.toString(), version.effectiveFromMs,
          version.tierKey, JSON.stringify(version.windows),
        ],
      );
    }
  }

  listPlans(tx: StorageTransaction): Plan[] {
    const plans = this.all(tx, "SELECT id, provider_id, tier_key FROM plan ORDER BY id");
    const out: Plan[] = [];
    for (const p of plans) {
      const planId = String(p["id"]);
      const vrows = this.all(
        tx,
        "SELECT id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json FROM plan_version WHERE plan_id = ? ORDER BY version ASC",
        [planId],
      );
      const versions: PlanVersion[] = vrows.map((v) => ({
        id: String(v["id"]) as EntityId,
        version: Number(v["version"]),
        monthlyPriceUsdMicros: BigInt(String(v["monthly_price_usd_micros"])) as PlanVersion["monthlyPriceUsdMicros"],
        effectiveFromMs: Number(v["effective_from"]),
        tierKey: String(v["tier_key"]),
        windows: JSON.parse(String(v["windows_json"])) as PlanVersion["windows"],
      }));
      out.push({
        id: planId as EntityId,
        providerId: String(p["provider_id"]),
        tierKey: String(p["tier_key"]),
        versions,
      });
    }
    return out;
  }

  planVersionById(
    tx: StorageTransaction,
    planVersionId: EntityId,
  ): (PlanVersion & { planId: string }) | undefined {
    const row = this.one(
      tx,
      "SELECT plan_id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json FROM plan_version WHERE id = ?",
      [planVersionId],
    );
    if (row === undefined) return undefined;
    return {
      planId: String(row["plan_id"]),
      id: planVersionId,
      version: Number(row["version"]),
      monthlyPriceUsdMicros: BigInt(String(row["monthly_price_usd_micros"])) as PlanVersion["monthlyPriceUsdMicros"],
      effectiveFromMs: Number(row["effective_from"]),
      tierKey: String(row["tier_key"]),
      windows: JSON.parse(String(row["windows_json"])) as PlanVersion["windows"],
    };
  }

  saveResidualObservation(tx: StorageTransaction, row: ResidualObservationInput): boolean {
    const res = tx.execute(
      "INSERT OR IGNORE INTO residual_observation(id, account_scope, kind, observed_at, payload_json) VALUES (?, ?, ?, ?, ?)",
      [row.id, row.accountScope, row.kind, row.observedAtMs, row.payloadJson],
    );
    return Number(res.changes) > 0;
  }

  listPricedFacts(tx: StorageTransaction): PricedFact[] {
    // Current algo/norm only, best pricing basis per revision
    // (at_time > retroactive_estimate > fallback_assumption):
    // older algorithm rows and superseded estimates never double-count.
    const rows = this.all(
      tx,
      `SELECT revision_id, device_id, message_id, provider_id, model_id, time_created,
              exact_scaled_usd, snapshot_id, pricing_basis
       FROM (
         SELECT r.revision_id, r.device_id, r.message_id, r.provider_id, r.model_id, r.time_created,
                c.exact_scaled_usd, c.snapshot_id, c.pricing_basis,
                ROW_NUMBER() OVER (
                  PARTITION BY c.revision_id
                  ORDER BY c.priced_at DESC, c.rowid DESC) AS rn
         FROM msg_cost c JOIN src_message_revision r ON r.revision_id = c.revision_id
         WHERE c.status = 'priced' AND c.algo_version = ? AND c.norm_version = ?
           AND NOT EXISTS (
             -- Latest revision per (device, message) only: a message
             -- ingested mid-stream may have several priced revisions,
             -- and counting all of them would double-count its usage.
             SELECT 1 FROM src_message_revision newer
             WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
               AND (newer.created_at > r.created_at
                    OR (newer.created_at = r.created_at AND newer.rowid > r.rowid)))
           AND (
             c.pricing_basis = 'at_time'
             OR (c.pricing_basis = 'retroactive_estimate' AND NOT EXISTS (
               SELECT 1 FROM msg_cost b
               WHERE b.revision_id = c.revision_id AND b.norm_version = c.norm_version
                 AND b.algo_version = c.algo_version AND b.status = 'priced'
                 AND b.pricing_basis = 'at_time'))
             OR (c.pricing_basis NOT IN ('at_time', 'retroactive_estimate') AND NOT EXISTS (
               SELECT 1 FROM msg_cost b
               WHERE b.revision_id = c.revision_id AND b.norm_version = c.norm_version
                 AND b.algo_version = c.algo_version AND b.status = 'priced'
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
      ...(r["snapshot_id"] != null ? { snapshotId: String(r["snapshot_id"]) as EntityId } : {}),
      pricingBasis: String(r["pricing_basis"] ?? "at_time"),
    }));
  }

  insertDecisionEvent(tx: StorageTransaction, event: DecisionEventInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO decision_journal(
         id, shown_at, provider_id, model_id, variant, task_class, recommendation_json, reaction, source, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id, event.shownAtMs, event.providerId ?? null, event.modelId ?? null,
        event.variant ?? null, event.taskClass ?? null, event.recommendationJson,
        event.reaction ?? null, event.source, event.reason ?? null,
      ],
    );
    return Number(res.changes) > 0;
  }

  exportTables(tx: StorageTransaction): Record<string, unknown[]> {
    // Sanitized, self-contained export surface: raw message payloads,
    // session titles/directories and machine-local ingest state never
    // leave the local database; revision identity rows are included
    // (without raw_data) so token_count/msg_cost references resolve.
    const out: Record<string, unknown[]> = {
      meta: this.all(tx, "SELECT key, value FROM meta WHERE key = 'schema_version'"),
      src_message_revision: this.all(
        tx,
        `SELECT revision_id, device_id, message_id, src_rowid, session_id, source_type,
                seq, time_created, time_updated, provider_id, model_id, variant,
                stored_cost_text, raw_hash, norm_version, norm_status, created_at
         FROM src_message_revision ORDER BY revision_id`,
      ),
    };
    const tables = [
      "price_snapshot", "price_rate", "model_alias", "go_monthly_usage",
      "peak_multiplier", "model_privacy", "plan", "plan_version", "token_count",
      "msg_cost", "residual_observation", "decision_journal",
    ];
    for (const table of tables) {
      out[table] = this.all(tx, `SELECT * FROM ${table}`);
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
    // Dependency order; INSERT OR IGNORE makes re-import idempotent.
    // Imported revisions carry raw_data='' (sanitized exports never
    // contain raw payloads by design) — derived facts are restored,
    // raw messages are not.
    const order = [
      "meta", "price_snapshot", "plan", "src_message_revision",
      "price_rate", "model_alias", "go_monthly_usage", "peak_multiplier",
      "model_privacy", "plan_version", "token_count", "msg_cost",
      "residual_observation", "decision_journal",
    ];
    const counts: Record<string, number> = {};
    const toSqlValue = (v: unknown): SqlValue => {
      if (v === null || v === undefined) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "number" || typeof v === "string" || typeof v === "bigint") return v;
      return String(v);
    };
    for (const table of order) {
      const rows = payload[table];
      if (!Array.isArray(rows)) continue;
      let inserted = 0;
      for (const rawRow of rows) {
        if (rawRow === null || typeof rawRow !== "object") continue;
        const row = { ...(rawRow as Record<string, unknown>) };
        if (table === "src_message_revision" && !("raw_data" in row)) {
          row["raw_data"] = "";
        }
        const cols = Object.keys(row);
        if (cols.length === 0) continue;
        const res = tx.execute(
          `INSERT OR IGNORE INTO ${table}(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          cols.map((c) => toSqlValue(row[c])),
        );
        if (Number(res.changes) > 0) inserted++;
      }
      counts[table] = inserted;
    }
    return counts;
  }
}

class DatabaseAdapter implements SidecarDatabase {
  private depth = 0;
  constructor(private readonly db: DatabaseSync) {}

  transaction<T>(work: (tx: StorageTransaction) => T): T {
    if (this.depth > 0) {
      throw new Error("sidecar: nested transactions are not supported");
    }
    this.depth++;
    try {
      this.db.exec("BEGIN IMMEDIATE");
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
    // Version gate BEFORE any DDL, in both create and read-only modes.
    const hasMeta =
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !==
      undefined;
    let existingVersion: string | undefined;
    if (hasMeta) {
      const row = db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      existingVersion = row?.value;
    }
    if (existingVersion !== undefined && existingVersion !== SIDECAR_SCHEMA_VERSION) {
      throw new Error(
        `sidecar: schema_version ${existingVersion} != ${SIDECAR_SCHEMA_VERSION}; export data first, then rebuild the sidecar`,
      );
    }
    if (!options.create && existingVersion === undefined) {
      throw new Error("sidecar: schema not initialized (open with create first)");
    }
    if (!options.create) {
      // Read-only opens cannot migrate: fail explicitly on an
      // outdated schema instead of cryptic missing-column errors.
      const costCols = db
        .prepare("PRAGMA table_info(msg_cost)")
        .all() as Array<{ name: string }>;
      const snapCols = db
        .prepare("PRAGMA table_info(price_snapshot)")
        .all() as Array<{ name: string }>;
      const missing: string[] = [];
      if (costCols.length > 0 && !costCols.some((c) => c.name === "pricing_basis")) {
        missing.push("msg_cost.pricing_basis");
      }
      if (snapCols.length > 0 && !snapCols.some((c) => c.name === "last_seen_at")) {
        missing.push("price_snapshot.last_seen_at");
      }
      if (missing.length > 0) {
        throw new Error(
          `sidecar: schema outdated (missing ${missing.join(", ")}); open with create=true to migrate`,
        );
      }
    }
    if (options.create) {
      db.exec("PRAGMA journal_mode = WAL");
      // Additive migration in ONE transaction: column, backfill of
      // pricing_basis from lines_json, dedupe of pre-index duplicate
      // rows, then schema/index DDL. Any failure rolls everything
      // back — the file is never left half-migrated.
      db.exec("BEGIN IMMEDIATE");
      try {
        const preCols = db
          .prepare("PRAGMA table_info(msg_cost)")
          .all() as Array<{ name: string }>;
        if (preCols.length > 0) {
          if (!preCols.some((c) => c.name === "pricing_basis")) {
            db.exec("ALTER TABLE msg_cost ADD COLUMN pricing_basis TEXT NOT NULL DEFAULT 'at_time'");
          }
          db.exec(
            `UPDATE msg_cost SET pricing_basis = 'retroactive_estimate'
             WHERE status = 'priced' AND pricing_basis = 'at_time'
               AND lines_json LIKE '%"retroactive":true%'`,
          );
          db.exec(
            `DELETE FROM msg_cost WHERE rowid NOT IN (
               SELECT MAX(rowid) FROM msg_cost
               GROUP BY revision_id, norm_version, algo_version,
                        COALESCE(snapshot_id, ''), COALESCE(plan_version_id, ''),
                        pricing_basis)`,
          );
        }
        const snapCols = db
          .prepare("PRAGMA table_info(price_snapshot)")
          .all() as Array<{ name: string }>;
        if (snapCols.length > 0 && !snapCols.some((c) => c.name === "last_seen_at")) {
          db.exec("ALTER TABLE price_snapshot ADD COLUMN last_seen_at INTEGER");
        }
        db.exec(SCHEMA);
        if (existingVersion === undefined) {
          db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(
            SIDECAR_SCHEMA_VERSION,
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    }
    const database = new DatabaseAdapter(db);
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
