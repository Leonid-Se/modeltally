// F5 data-status projections (design §3 F5, §4.6): ten typed
// sections, each its own envelope. Pure over one read snapshot
// (StatusReadInputs); payload contents, raw JSON, paths and SQLite
// output never enter a section. Integrity/foreign-key summaries
// stay pass/fail/not_checked in the sidecar section (owned by the
// read facade); nothing here runs a diagnostic query.

import {
  countOf, isOpaqueId, percent,
  type CatalogObservationView, type CatalogSnapshotView, type CountsStatusData,
  type DeviceSeenView, type GenerationsStatusData, type IngestStatusData,
  type InterpretationView, type LaunchesStatusData, type ObservationsStatusData,
  type ProviderCountView, type ResidualObservationView, type RetentionStatusData,
  type Section, type SidecarStatusData, type SourceStatusData, type StatusSectionMap,
  type SubscriptionLabelView,
} from "./contract.js";
import {
  knownSection, makeNotice, makeUnknown, partialSection, unknownSection,
  type EnvelopeOptions,
} from "./envelope.js";
import { validateIdentityConfig } from "./identity.js";
import type { StatusReadInputs } from "./read-facade.js";
import { isSnapshotStale, type CatalogSnapshot } from "../../../src/core/catalog.js";
import { FULL_PERCENT_SCALED } from "./contract.js";
import type { CatalogSnapshotDetailData, IdentityStatusData } from "./contract.js";

const CATALOG_MAX_AGE_MS = 24 * 3_600_000;
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_CODE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const FULL_SCALED = BigInt(FULL_PERCENT_SCALED);

function safeToken(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_TOKEN_RE.test(value) ? value : undefined;
}
function safeCode(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_CODE_RE.test(value) ? value : undefined;
}
function safeMs(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}
function stampOk(value: string, prefix: string): boolean {
  return new RegExp(`^${prefix}-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).test(value);
}

function opts(nowMs: number, extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions {
  return {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  };
}

function snapshotView(
  snap: CatalogSnapshot,
  trustState: CatalogSnapshotView["trustState"],
  nowMs: number,
): CatalogSnapshotView {
  let rates = 0;
  let multipliers = 0;
  for (const m of snap.models) {
    rates += m.rates.length;
    multipliers += m.timeMultipliers.length + (m.dateMultipliers?.length ?? 0);
  }
  const stale = isSnapshotStale(snap, nowMs, CATALOG_MAX_AGE_MS);
  return {
    id: snap.id,
    sourceKind: snap.sourceKind,
    fetchedAtMs: snap.fetchedAtMs,
    ...(snap.lastSeenAtMs !== undefined ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
    counts: {
      models: countOf(snap.models.length),
      rates: countOf(rates),
      multipliers: countOf(multipliers),
    },
    trustState,
    freshness: stale ? "stale" : "fresh",
  };
}

function buildCatalogSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<StatusSectionMap["catalog"]> {
  const notices = [];
  const views: CatalogSnapshotView[] = [];
  const all: { snap: CatalogSnapshot; trust: CatalogSnapshotView["trustState"] }[] = [
    ...inputs.trustedSnapshots.map((snap) => ({ snap, trust: "trusted" as const })),
    ...inputs.archivedSnapshots.map((snap) => ({ snap, trust: "archived" as const })),
  ];
  all.sort((a, b) =>
    a.snap.fetchedAtMs - b.snap.fetchedAtMs || a.snap.id.localeCompare(b.snap.id));
  let anyStale = false;
  for (const { snap, trust } of all) {
    if (!isOpaqueId(snap.id)) continue;
    const view = snapshotView(snap, trust, nowMs);
    views.push(view);
    if (view.freshness === "stale") {
      anyStale = true;
      notices.push(makeNotice("catalog_stale", "warning", { snapshotId: snap.id }));
    }
    if (trust === "archived") {
      notices.push(makeNotice("snapshot_archived", "warning", { snapshotId: snap.id }));
    }
  }
  const skipped = all.length - views.length;
  const sectionOpts = opts(nowMs, {
    freshness: anyStale ? "stale" : "fresh",
    notices,
    provenance: {
      sourceKinds: ["sidecar", "go", "zen", "modelsdev"],
      snapshots: views.map((v) => ({
        id: v.id,
        sourceKind: v.sourceKind,
        fetchedAtMs: v.fetchedAtMs,
        ...(v.lastSeenAtMs !== undefined ? { lastSeenAtMs: v.lastSeenAtMs } : {}),
      })),
    },
  });
  return skipped > 0
    ? partialSection({ snapshots: views }, [makeUnknown("catalog", "invalid_data")], sectionOpts)
    : knownSection({ snapshots: views }, sectionOpts);
}

export function buildCatalogDetailSection(
  nowMs: number,
  inputs: StatusReadInputs,
  id: string,
): Section<CatalogSnapshotDetailData> | undefined {
  const trusted = inputs.trustedSnapshots.find((s) => s.id === id);
  const archived = trusted === undefined
    ? inputs.archivedSnapshots.find((s) => s.id === id) : undefined;
  const snap = trusted ?? archived;
  if (snap === undefined) return undefined;
  const view = snapshotView(snap, trusted !== undefined ? "trusted" : "archived", nowMs);
  const notices = [
    ...(view.trustState === "archived"
      ? [makeNotice("snapshot_archived", "warning", { snapshotId: id })] : []),
    ...(view.freshness === "stale"
      ? [makeNotice("catalog_stale", "warning", { snapshotId: id })] : []),
  ];
  return knownSection<CatalogSnapshotDetailData>(
    { snapshot: view },
    opts(nowMs, {
      freshness: view.freshness,
      notices,
      provenance: {
        sourceKinds: ["sidecar", snap.sourceKind],
        snapshots: [{
          id: snap.id,
          sourceKind: snap.sourceKind,
          fetchedAtMs: snap.fetchedAtMs,
          ...(snap.lastSeenAtMs !== undefined ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
        }],
      },
    }),
  );
}

function buildIdentitySection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<IdentityStatusData> {
  const identity = validateIdentityConfig(inputs.identityRaw, inputs.plans);
  const labels = identity.installationLabels;
  const devices: DeviceSeenView[] = [];
  for (const d of inputs.devices) {
    if (d.deviceId !== undefined && !isOpaqueId(d.deviceId)) continue;
    const isLocal = d.deviceId !== undefined && d.deviceId === inputs.deviceId;
    devices.push({
      ...(d.deviceId !== undefined ? { deviceId: d.deviceId } : {}),
      // The unattributed aggregate row (no device id) keeps its real
      // counts from the facade; zero counts are never fabricated here.
      origin: d.deviceId === undefined ? "unknown" : isLocal ? "local" : "imported",
      ...(d.deviceId !== undefined && !isLocal ? { sourceDeviceId: d.deviceId } : {}),
      ...(d.deviceId !== undefined && labels[d.deviceId] !== undefined
        ? { localLabel: labels[d.deviceId] } : {}),
      revisions: countOf(d.revisions),
      facts: countOf(d.facts),
      outcomes: countOf(d.outcomes),
      launches: countOf(d.launches),
      ...(safeMs(d.firstActivityMs) ? { firstActivityMs: d.firstActivityMs } : {}),
      ...(safeMs(d.lastActivityMs) ? { lastActivityMs: d.lastActivityMs } : {}),
    });
  }
  // This installation first, imported devices by id, and the
  // unattributed aggregate always last (never sorted as "").
  const deviceRank = (d: DeviceSeenView): number =>
    d.deviceId === undefined ? 2 : d.deviceId === inputs.deviceId ? 0 : 1;
  devices.sort((a, b) =>
    deviceRank(a) - deviceRank(b) ||
    String(a.deviceId ?? "").localeCompare(String(b.deviceId ?? "")));
  const subscriptions: SubscriptionLabelView[] = identity.subscriptions.map((s) => ({
    provider: s.provider,
    tier: s.tier,
    planVersionId: s.planVersionId,
    localLabel: s.label,
    ...(s.ownerLabel !== undefined ? { localOwnerLabel: s.ownerLabel } : {}),
  }));
  const initialized = inputs.deviceId !== undefined && isOpaqueId(inputs.deviceId);
  const data: IdentityStatusData = {
    installationInitialized: initialized,
    ...(initialized && inputs.deviceId !== undefined
      ? {
          installation: {
            deviceId: inputs.deviceId,
            ...(labels[inputs.deviceId] !== undefined
              ? { localLabel: labels[inputs.deviceId] } : {}),
          },
        }
      : {}),
    subscriptions,
    devices,
  };
  return knownSection(data, opts(nowMs, {
    provenance: { sourceKinds: ["local_config", "sidecar"] },
    coverage: {
      scope: "selection",
      devicesIncluded: devices.flatMap((d) => (d.deviceId !== undefined ? [d.deviceId] : [])),
      unattributed: inputs.unattributedActivity,
      complete: !inputs.unattributedActivity && initialized,
    },
    notices: identity.invalidCount > 0
      ? [makeNotice("identity_config_invalid", "warning", { count: String(identity.invalidCount) })]
      : [],
  }));
}

function buildIngestSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<IngestStatusData> {
  if (inputs.ingest === undefined) {
    return unknownSection([makeUnknown("ingest", "not_recorded")], opts(nowMs));
  }
  // Change flags are not stored (change_json is a source fingerprint
  // and stays server-side): never projected, never faked.
  const ing = inputs.ingest;
  const data: IngestStatusData = {
    ...(ing.cursorRowid !== undefined ? { cursorRowid: countOf(ing.cursorRowid) } : {}),
    ...(ing.watermarkMs !== undefined ? { watermark: String(ing.watermarkMs) } : {}),
    ...(safeMs(ing.updatedAtMs) ? { lastStateUpdateMs: ing.updatedAtMs } : {}),
    ...(safeMs(ing.lastFullResyncMs) ? { lastFullResyncMs: ing.lastFullResyncMs } : {}),
  };
  return knownSection(data, opts(nowMs));
}

const OBS_STATUSES = ["success", "failed", "partial", "unavailable"] as const;
const COMPLETENESS_VALUES = ["complete", "partial", "unknown"] as const;

function buildObservationsSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<ObservationsStatusData> {
  const blobById = new Map(inputs.payloadBlobs.map((b) => [b.id, b]));
  let skipped = 0;
  const catalogObservations: CatalogObservationView[] = [];
  for (const o of inputs.catalogObservations) {
    if (!isOpaqueId(o.id) || !(OBS_STATUSES as readonly string[]).includes(o.status)) {
      skipped++;
      continue;
    }
    const blob = o.payloadBlobId !== undefined ? blobById.get(o.payloadBlobId) : undefined;
    const payloadState: CatalogObservationView["payloadState"] =
      o.payloadBlobId === undefined ? "missing"
      : blob === undefined ? "missing"
      : blob.present ? "present" : "evicted";
    catalogObservations.push({
      id: o.id,
      kind: safeToken(o.kind) ?? "unknown",
      sourceKind: safeToken(o.sourceKind) ?? "unknown",
      status: o.status as CatalogObservationView["status"],
      completeness: o.completeness !== undefined &&
        (COMPLETENESS_VALUES as readonly string[]).includes(o.completeness)
        ? o.completeness as CatalogObservationView["completeness"] : "unknown",
      ...(o.httpStatus !== undefined && o.httpStatus >= 100 && o.httpStatus <= 599
        ? { httpStatus: o.httpStatus } : {}),
      ...(safeMs(o.observedAtMs) ? { observedAtMs: o.observedAtMs } : {}),
      ...(safeMs(o.acceptedAtMs) ? { acceptedAtMs: o.acceptedAtMs } : {}),
      payloadState,
      ...(blob?.expiresAtMs !== undefined ? { payloadExpiresAtMs: blob.expiresAtMs } : {}),
    });
  }
  const interpretations: InterpretationView[] = [];
  for (const i of inputs.interpretations) {
    if (!isOpaqueId(i.id) || !isOpaqueId(i.observationId)) { skipped++; continue; }
    const statusOf = (v: string | undefined): InterpretationView["inventoryStatus"] =>
      v !== undefined && (COMPLETENESS_VALUES as readonly string[]).includes(v)
        ? v as InterpretationView["inventoryStatus"] : "unknown";
    interpretations.push({
      id: i.id,
      observationId: i.observationId,
      interpreter: safeToken(i.interpreter) ?? "unknown",
      ...(safeMs(i.interpretedAtMs) ? { interpretedAtMs: i.interpretedAtMs } : {}),
      inventoryStatus: statusOf(i.inventoryStatus),
      pricesStatus: statusOf(i.pricesStatus),
      attributesStatus: statusOf(i.attributesStatus),
    });
  }
  const residualObservations: ResidualObservationView[] = [];
  for (const r of inputs.residualObservations) {
    if (!isOpaqueId(r.id)) { skipped++; continue; }
    residualObservations.push({
      observationId: r.id,
      accountScope: safeToken(r.accountScope) ?? "unknown-scope",
      kind: safeToken(r.kind) ?? "unknown",
      observedAtMs: r.observedAtMs,
      windows: r.windows.flatMap((w) => {
        const key = safeToken(w.windowKey);
        if (key === undefined) return [];
        const used = w.percentScaled !== undefined && w.percentScaled >= 0n && w.percentScaled <= FULL_SCALED
          ? percent(w.percentScaled) : undefined;
        return [{
          accountScope: safeToken(w.accountScope) ?? "unknown-scope",
          windowKey: key,
          observationId: r.id,
          observedAtMs: r.observedAtMs,
          status: w.status === "ok" ? "ok" as const : "unknown" as const,
          ...(used !== undefined ? { usedPercent: used } : {}),
          ...(w.resetsAtMs !== undefined && safeMs(w.resetsAtMs) ? { resetsAtMs: w.resetsAtMs } : {}),
          ...(w.resetsAtMs !== undefined && safeMs(w.resetsAtMs)
            ? { resetPassed: w.resetsAtMs <= nowMs } : {}),
        }];
      }),
      payloadState: r.hasPayload ? "present" : "missing",
    });
  }
  const data: ObservationsStatusData = { catalogObservations, interpretations, residualObservations };
  const evictedCount = inputs.payloadBlobs.filter((b) => !b.present).length;
  const sectionOpts = opts(nowMs, {
    notices: evictedCount > 0
      ? [makeNotice("payload_evicted", "warning", { count: String(evictedCount) })]
      : [],
  });
  const unknowns = [
    ...(skipped > 0 || inputs.residualPercentInvalid
      ? [makeUnknown("observations", "invalid_data")] : []),
    // Bounded lists: an over-limit population is disclosed as
    // partial, never presented as a complete known list.
    ...(inputs.truncated.catalogObservations || inputs.truncated.interpretations ||
        inputs.truncated.residualObservations
      ? [makeUnknown("observations", "insufficient_evidence")] : []),
  ];
  return unknowns.length > 0
    ? partialSection(data, unknowns, sectionOpts)
    : knownSection(data, sectionOpts);
}

function buildRetentionSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<RetentionStatusData> {
  const s = inputs.retentionSettings;
  const expiries = inputs.payloadBlobs
    .filter((b) => isOpaqueId(b.id))
    .map((b) => ({
      id: b.id,
      ...(b.expiresAtMs !== undefined ? { expiresAtMs: b.expiresAtMs } : {}),
    }));
  const data: RetentionStatusData = {
    ...(s.payloadMaxBytes !== undefined ? { payloadMaxBytes: countOf(s.payloadMaxBytes) } : {}),
    ...(s.payloadTtlMs !== undefined ? { payloadTtlMs: countOf(s.payloadTtlMs) } : {}),
    ...(s.payloadBudgetBytes !== undefined ? { payloadBudgetBytes: countOf(s.payloadBudgetBytes) } : {}),
    ...(s.rawDataDays !== undefined ? { rawDataDays: countOf(s.rawDataDays) } : {}),
    // Core observer bookkeeping cap (newest 256 committed markers).
    observerCommittedMarkerCap: countOf(256),
    ...(expiries.length > 0 ? { payloadExpiries: expiries } : {}),
  };
  const hasSettings = s.payloadMaxBytes !== undefined || s.payloadTtlMs !== undefined ||
    s.payloadBudgetBytes !== undefined || s.rawDataDays !== undefined;
  if (!hasSettings && expiries.length === 0) {
    return unknownSection([makeUnknown("retention", "not_recorded")], opts(nowMs));
  }
  const evictedCount = inputs.payloadBlobs.filter((b) => !b.present).length;
  const sectionOpts = opts(nowMs, {
    notices: evictedCount > 0
      ? [makeNotice("payload_evicted", "warning", { count: String(evictedCount) })]
      : [],
  });
  // Missing settings stay omitted (never zero) and are named unknown.
  // A truncated payload-expiry list is likewise partial, named here.
  const unknowns = [
    ...(hasSettings ? [] : [makeUnknown("retention", "not_recorded")]),
    ...(inputs.truncated.payloadBlobs
      ? [makeUnknown("retention", "insufficient_evidence")] : []),
  ];
  return unknowns.length > 0
    ? partialSection(data, unknowns, sectionOpts)
    : knownSection(data, sectionOpts);
}

function buildLaunchesSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<LaunchesStatusData> {
  let skipped = 0;
  const launches = inputs.launches.flatMap((l) => {
    if (!isOpaqueId(l.runId)) { skipped++; return []; }
    return [{
      runId: l.runId,
      ...(l.deviceId !== undefined && isOpaqueId(l.deviceId) ? { deviceId: l.deviceId } : {}),
      ...(safeCode(l.anchor) !== undefined ? { anchor: safeCode(l.anchor) } : {}),
      ...(safeCode(l.source) !== undefined ? { source: safeCode(l.source) } : {}),
      ...(safeMs(l.launchedAtMs) ? { launchedAtMs: l.launchedAtMs } : {}),
      ...(safeMs(l.heartbeatAtMs) ? { heartbeatAtMs: l.heartbeatAtMs } : {}),
      ...(safeMs(l.closedAtMs) ? { closedAtMs: l.closedAtMs } : {}),
      ...(safeCode(l.refreshStatus) !== undefined ? { refreshStatus: safeCode(l.refreshStatus) } : {}),
      // covered is a derived launch-authority judgment: only a
      // client-part setup/launcher covers (null stays possible in
      // the DTO for shapes that cannot decide, unused by v1 rows).
      covered: l.source === "client",
    }];
  });
  const unknowns = [
    ...(skipped > 0 ? [makeUnknown("launches", "invalid_data")] : []),
    ...(inputs.truncated.launches
      ? [makeUnknown("launches", "insufficient_evidence")] : []),
  ];
  return unknowns.length > 0
    ? partialSection({ launches }, unknowns, opts(nowMs))
    : knownSection({ launches }, opts(nowMs));
}

function buildGenerationsSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<GenerationsStatusData> {
  let skipped = 0;
  const map = (
    rows: StatusReadInputs["normGenerations"], prefix: string,
  ): GenerationsStatusData["normGenerations"] =>
    rows.flatMap((r) => {
      if (!stampOk(r.stamp, prefix)) { skipped++; return []; }
      return [{ stamp: r.stamp, rows: countOf(r.rows) }];
    });
  const data: GenerationsStatusData = {
    normGenerations: map(inputs.normGenerations, "normgen"),
    priceGenerations: map(inputs.priceGenerations, "pricegen"),
  };
  return skipped > 0
    ? partialSection(data, [makeUnknown("generations", "invalid_data")], opts(nowMs))
    : knownSection(data, opts(nowMs));
}

function buildCountsSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<CountsStatusData> {
  const byProvider = new Map<string, ProviderCountView & {
    full: number; partial: number; unpriced: number;
  }>();
  const agg = (provider: string) => {
    const cur = byProvider.get(provider) ?? {
      provider, full: 0, partial: 0, unpriced: 0,
      fullFacts: countOf(0), partialFacts: countOf(0), unpricedRevisions: countOf(0),
    };
    byProvider.set(provider, cur);
    return cur;
  };
  for (const f of inputs.facts) {
    const provider = safeToken(f.providerId) ?? "unknown";
    const cur = agg(provider);
    if (f.completeness === "partial") cur.partial++; else cur.full++;
  }
  for (const u of inputs.unpricedByProvider) {
    agg(safeToken(u.providerId) ?? "unknown").unpriced += u.count;
  }
  const pricedByProvider: ProviderCountView[] = [...byProvider.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((c) => ({
      provider: c.provider,
      fullFacts: countOf(c.full),
      partialFacts: countOf(c.partial),
      unpricedRevisions: countOf(c.unpriced),
    }));
  const fullTotal = pricedByProvider.reduce((n, p) => n + Number(p.fullFacts), 0);
  const partialTotal = pricedByProvider.reduce((n, p) => n + Number(p.partialFacts), 0);
  const unpricedTotal = pricedByProvider.reduce((n, p) => n + Number(p.unpricedRevisions), 0);
  const data: CountsStatusData = {
    revisions: countOf(inputs.revisionsCount),
    pricedByProvider,
    pricingAttempts: countOf(inputs.pricingAttempts),
    populations: [
      { code: "revisions", count: countOf(inputs.revisionsCount) },
      { code: "full_facts", count: countOf(fullTotal) },
      { code: "partial_facts", count: countOf(partialTotal) },
      { code: "unpriced_revisions", count: countOf(unpricedTotal) },
      { code: "pricing_attempts", count: countOf(inputs.pricingAttempts) },
    ],
  };
  // Counts aggregate device-scoped facts: carry coverage + device
  // provenance here as well as on the identity section (G13).
  const factDevices = new Set<string>();
  let unattributed = false;
  for (const f of inputs.facts) {
    if (f.deviceId === undefined || String(f.deviceId) === "") unattributed = true;
    else if (isOpaqueId(String(f.deviceId))) factDevices.add(String(f.deviceId));
  }
  const devicesIncluded = [...factDevices].sort();
  return knownSection(data, opts(nowMs, {
    coverage: {
      scope: "selection",
      devicesIncluded,
      unattributed,
      complete: !unattributed,
    },
    provenance: {
      sourceKinds: ["sidecar"],
      devices: [
        ...devicesIncluded.map((id) => ({
          deviceId: id,
          origin: (id === inputs.deviceId ? "local" : "imported") as "local" | "imported",
          ...(id !== inputs.deviceId ? { sourceDeviceId: id } : {}),
        })),
        ...(unattributed ? [{ origin: "unknown" as const }] : []),
      ],
    },
  }));
}

/** All ten F5 sections; source/sidecar are owned by the facade. */
export function buildStatusSections(
  nowMs: number,
  inputs: StatusReadInputs,
  source: Section<SourceStatusData>,
  sidecar: Section<SidecarStatusData>,
): import("./contract.js").StatusSummaryData {
  return {
    source,
    sidecar,
    identity: buildIdentitySection(nowMs, inputs),
    catalog: buildCatalogSection(nowMs, inputs),
    ingest: buildIngestSection(nowMs, inputs),
    observations: buildObservationsSection(nowMs, inputs),
    retention: buildRetentionSection(nowMs, inputs),
    launches: buildLaunchesSection(nowMs, inputs),
    generations: buildGenerationsSection(nowMs, inputs),
    counts: buildCountsSection(nowMs, inputs),
  };
}
