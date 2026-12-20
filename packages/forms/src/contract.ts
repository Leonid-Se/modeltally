// Dependency-free DTO contract for the standalone forms app (design
// §4). No imports on purpose (like packages/pill/src/contract.ts):
// server, browser client and tests must all be able to consume it.
// Money/percent values are integer strings with a unit, never floats.

export type Completeness = "known" | "partial" | "unknown";
export type Freshness = "fresh" | "may_be_stale" | "stale" | "unknown" | "not_applicable";
export type MessageParams = Readonly<Record<string, string>>;

export type DimensionCode =
  | "view" | "source" | "sidecar" | "facts" | "tokens" | "rate" | "denominator"
  | "share" | "coverage" | "provider_window" | "reconciliation" | "spend"
  | "host_catalog" | "privacy" | "outcomes" | "plan" | "catalog" | "rules"
  | "observations" | "ingest" | "retention" | "launches" | "generations"
  | "counts" | "artifact" | "report" | "tariff_report" | "identity";

export type UnknownReasonCode =
  | "not_recorded" | "no_source" | "insufficient_evidence"
  | "incomparable_scope" | "unsupported" | "invalid_data" | "request_failed";

export type NoticeCode =
  | "coverage_provisional" | "snapshot_archived" | "rule_unverified"
  | "observation_stale" | "observation_reset_passed" | "catalog_stale"
  | "identity_config_invalid" | "payload_evicted" | "partial_facts_excluded"
  | "report_unmatched" | "privacy_policy_applied" | "counterfactual_excluded"
  | "assumption_used";

export type ErrorCode =
  | "invalid_selector" | "not_found" | "sidecar_missing" | "source_missing"
  | "unsupported_layout" | "schema_gate_failed" | "sidecar_busy" | "io_failed"
  | "artifact_missing" | "artifact_unreadable" | "artifact_invalid"
  | "artifact_checksum_missing" | "artifact_checksum_malformed"
  | "artifact_checksum_mismatch" | "artifact_version_unsupported"
  | "artifact_unsafe_timestamp" | "internal_error";

export const DIMENSION_CODES: readonly DimensionCode[] = [
  "view", "source", "sidecar", "facts", "tokens", "rate", "denominator",
  "share", "coverage", "provider_window", "reconciliation", "spend",
  "host_catalog", "privacy", "outcomes", "plan", "catalog", "rules",
  "observations", "ingest", "retention", "launches", "generations",
  "counts", "artifact", "report", "tariff_report", "identity",
];
export const UNKNOWN_REASON_CODES: readonly UnknownReasonCode[] = [
  "not_recorded", "no_source", "insufficient_evidence", "incomparable_scope",
  "unsupported", "invalid_data", "request_failed",
];
export const NOTICE_CODES: readonly NoticeCode[] = [
  "coverage_provisional", "snapshot_archived", "rule_unverified",
  "observation_stale", "observation_reset_passed", "catalog_stale",
  "identity_config_invalid", "payload_evicted", "partial_facts_excluded",
  "report_unmatched", "privacy_policy_applied", "counterfactual_excluded",
  "assumption_used",
];
export const ERROR_CODES: readonly ErrorCode[] = [
  "invalid_selector", "not_found", "sidecar_missing", "source_missing",
  "unsupported_layout", "schema_gate_failed", "sidecar_busy", "io_failed",
  "artifact_missing", "artifact_unreadable", "artifact_invalid",
  "artifact_checksum_missing", "artifact_checksum_malformed",
  "artifact_checksum_mismatch", "artifact_version_unsupported",
  "artifact_unsafe_timestamp", "internal_error",
];

export interface ErrorInfo {
  readonly code: ErrorCode;
  readonly messageKey: `error.${ErrorCode}`;
  readonly params?: MessageParams;
}

export interface UnknownDimension {
  readonly code: DimensionCode;
  readonly reason: UnknownReasonCode;
  readonly messageKey: `unknown.${UnknownReasonCode}`;
  readonly params?: MessageParams;
}

export interface Notice {
  readonly code: NoticeCode;
  readonly severity: "info" | "warning" | "danger";
  readonly messageKey: `notice.${NoticeCode}`;
  readonly params?: MessageParams;
}

export interface Provenance {
  readonly sourceKinds?: readonly (
    | "go" | "zen" | "modelsdev" | "host" | "gate" | "provider_usage"
    | "sidecar" | "local_config" | "transfer_preview" | "transfer_artifact"
  )[];
  readonly snapshots?: readonly {
    readonly id: string;
    readonly sourceKind: "go" | "zen" | "modelsdev";
    readonly fetchedAtMs: number;
    readonly lastSeenAtMs?: number;
  }[];
  readonly planVersionIds?: readonly string[];
  readonly pricingBases?: readonly ("at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage")[];
  readonly priceGenerations?: readonly string[];
  readonly normGenerations?: readonly string[];
  readonly ruleAssertionIds?: readonly string[];
  readonly factIds?: readonly string[];
  readonly devices?: readonly {
    readonly deviceId?: string;
    readonly origin: "local" | "imported" | "mixed" | "unknown";
    readonly sourceDeviceId?: string;
  }[];
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly label?: {
    readonly date: string;
    readonly provenance: "official" | "event" | "launch" | "estimate";
    readonly precision?: "date";
  };
}

export interface ViewEnvelope<T> {
  readonly v: 1;
  readonly completeness: Completeness;
  readonly freshness: Freshness;
  readonly asOfMs: number;
  readonly generatedAtMs: number;
  readonly observedAtMs?: number;
  readonly staleAgeMs?: number;
  readonly ttlMs?: number;
  readonly hardStaleMs?: number;
  readonly coverage?: {
    readonly scope: "selection" | "account";
    readonly devicesIncluded: readonly string[];
    readonly unattributed: boolean;
    readonly complete: boolean;
  };
  readonly notices: readonly Notice[];
  readonly provenance: Provenance;
  readonly data?: T;
  readonly unknown?: readonly UnknownDimension[];
  readonly error?: ErrorInfo;
}

export type Section<T> = ViewEnvelope<T>;

// --- Value types (design §4.2). ScaledInt never a JS number. ---
export const SCALED_INT_RE = /^(0|[1-9][0-9]*)$/;
export const SIGNED_SCALED_INT_RE = /^(0|-?[1-9][0-9]*)$/;

export type ScaledInt = string;
export type SignedScaledInt = string;
export type Count = ScaledInt;

export function isScaledInt(value: unknown): value is ScaledInt {
  return typeof value === "string" && SCALED_INT_RE.test(value);
}
export function isSignedScaledInt(value: unknown): value is SignedScaledInt {
  return typeof value === "string" && SIGNED_SCALED_INT_RE.test(value);
}
export function isCount(value: unknown): value is Count {
  return isScaledInt(value);
}

// Token kinds/units mirror src/domain/tokens.ts without importing it
// (dependency-free contract); keep in sync with that module.
export const TOKEN_KINDS = [
  "input", "output", "reasoning", "cache_read", "cache_write", "image",
  "audio", "pdf", "audio_output", "image_output", "video_output",
  "pdf_output", "tool_output",
] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];
export const TOKEN_UNITS = [
  "tokens", "seconds", "items", "character", "minute", "second", "image",
] as const;
export type TokenUnit = (typeof TOKEN_UNITS)[number];
export function isTokenKind(value: unknown): value is TokenKind {
  return typeof value === "string" && (TOKEN_KINDS as readonly string[]).includes(value);
}
export function isTokenUnit(value: unknown): value is TokenUnit {
  return typeof value === "string" && (TOKEN_UNITS as readonly string[]).includes(value);
}

export interface SubscriptionMonthlyPrice {
  readonly unit: "subscription_USD_micros_per_month";
  readonly value: ScaledInt;
}
export interface BalanceAmount {
  readonly unit: "balance_USD_micros";
  readonly value: ScaledInt;
}
export interface QuotaDenominator {
  readonly unit: "go_denominator_USD_micros";
  readonly value: ScaledInt;
}
export interface ExactCost {
  readonly unit: "exact_scaled_usd";
  readonly value: ScaledInt;
}
export interface ListRate {
  readonly unit: "list_USD_micros_per_million";
  readonly perUnit: TokenUnit;
  readonly value: ScaledInt;
}
export type AllowanceAmount =
  | {
      readonly unit: "allowance_units";
      readonly value: ScaledInt;
      readonly planVersionId: string;
      readonly quantityUnit: TokenUnit;
      readonly kind: TokenKind;
    }
  | {
      readonly unit: "allowance_units";
      readonly value: ScaledInt;
      readonly planVersionId: string;
      readonly quantityUnit: "plan_points";
    };
export type Amount =
  | SubscriptionMonthlyPrice | BalanceAmount | QuotaDenominator
  | ExactCost | ListRate | AllowanceAmount;

export interface Percent {
  readonly unit: "percent_scaled";
  readonly value: ScaledInt;
}
export interface PercentDelta {
  readonly unit: "percentage_points_scaled";
  readonly value: SignedScaledInt;
}

export const FULL_PERCENT_SCALED = "100000000";

function scaledString(value: bigint | string, signed: boolean): string {
  const text = typeof value === "bigint" ? value.toString() : value;
  const ok = signed ? isSignedScaledInt(text) : isScaledInt(text);
  if (!ok) throw new RangeError("contract: scaled integer string required");
  return text;
}

export function exactCost(value: bigint | string): ExactCost {
  return { unit: "exact_scaled_usd", value: scaledString(value, false) };
}
export function percent(value: bigint | string): Percent {
  return { unit: "percent_scaled", value: scaledString(value, false) };
}
export function percentDelta(value: bigint | string): PercentDelta {
  if (value === "-0" || value === -0n) throw new RangeError("contract: -0 not allowed");
  return { unit: "percentage_points_scaled", value: scaledString(value, true) };
}
export function listRate(value: bigint | string, perUnit: TokenUnit): ListRate {
  if (!isTokenUnit(perUnit)) throw new RangeError("contract: unknown token unit");
  return { unit: "list_USD_micros_per_million", perUnit, value: scaledString(value, false) };
}
export function countOf(value: bigint | number | string): Count {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("contract: count must be a safe integer");
  }
  return scaledString(typeof value === "bigint" ? value : String(value), false) as Count;
}

export type OpaqueId = string;
export const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export function isOpaqueId(value: unknown): value is OpaqueId {
  return typeof value === "string" && OPAQUE_ID_RE.test(value);
}
export const ARTIFACT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export function isArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_RE.test(value);
}

// --- Status sections implemented by the shell slice (F5 adds more). ---
export type StatusSectionName =
  | "source" | "sidecar" | "identity" | "catalog" | "ingest" | "observations"
  | "retention" | "launches" | "generations" | "counts";
export const STATUS_SECTION_NAMES: readonly StatusSectionName[] = [
  "source", "sidecar", "identity", "catalog", "ingest", "observations",
  "retention", "launches", "generations", "counts",
];

export interface SourceStatusData {
  readonly sourceLabel: string;
  readonly schemaGate: "passed" | "not_checked";
}
export interface SidecarStatusData {
  readonly layout: "current";
  readonly sizeBytes?: ScaledInt;
  readonly deviceId?: OpaqueId;
  readonly integrityCheck: "pass" | "fail" | "not_checked";
  readonly foreignKeyCheck: "pass" | "fail" | "not_checked";
}
export interface StatusShellData {
  readonly source: Section<SourceStatusData>;
  readonly sidecar: Section<SidecarStatusData>;
}

// --- F1 quota/spend (design §4.6). ---
export type PricingBasis = "at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage";
export type FundedClock = "accepted" | "recorded";
export interface PercentInterval {
  readonly lower: Percent;
  readonly upperExclusive: Percent;
}

export interface ResidualWindowView {
  readonly accountScope: string;
  readonly windowKey: string;
  readonly observationId: OpaqueId;
  readonly observedAtMs: number;
  readonly status: "ok" | "unknown";
  readonly usedPercent?: Percent;
  readonly resetsAtMs?: number;
  readonly resetPassed?: boolean;
}
export interface ReconciliationRowView {
  readonly accountScope: string;
  readonly windowKey: string;
  readonly observationId?: OpaqueId;
  readonly status: "provisional" | "incomparable" | "computed_only";
  readonly computed?: Percent;
  readonly reported?: Percent;
  readonly reportedInterval?: PercentInterval;
  readonly delta?: PercentDelta;
  readonly verdict?: "within_2pp" | "outside_2pp";
}
export interface QuotaData {
  readonly windows: Section<readonly ResidualWindowView[]>;
  readonly reconciliation: Section<readonly ReconciliationRowView[]>;
}

export interface SpendPeriodView {
  readonly clock: "message_time";
  readonly fromMs?: number;
  readonly toMs: number;
}
export interface SpendGroupView {
  readonly groupBy: "window" | "model" | "provider" | "basis";
  readonly key: string;
  readonly amount?: ExactCost;
  readonly facts: Count;
  readonly completeness: "full" | "partial";
  readonly provenance: Provenance;
}
export interface SpendModelShareView {
  readonly provider: string;
  readonly model: string;
  readonly amount?: ExactCost;
  readonly share?: Percent;
}
export interface SpendListData {
  readonly period: SpendPeriodView;
  readonly knownSubtotal?: ExactCost;
  readonly groups: readonly SpendGroupView[];
  readonly models: readonly SpendModelShareView[];
}
export interface FactLineView {
  readonly kind: TokenKind;
  readonly quantityUnit: TokenUnit;
  readonly count: Count;
  readonly rate?: ListRate;
  readonly amount?: ExactCost;
}
export type BoundaryReasonCode =
  | "invalid_time" | "clock_or_interval" | "hidden_changes"
  | "conflicting_evidence" | "evidence_outside_interval"
  | "insufficient_evidence" | "unknown";
export interface TariffReportView {
  readonly asOfMs: number;
  readonly clock: FundedClock;
  readonly boundary:
    | {
        readonly status: "resolved";
        readonly date: string;
        readonly provenance: "official" | "event" | "launch" | "estimate";
        readonly precision?: "date";
      }
    | { readonly status: "unknown"; readonly reason: BoundaryReasonCode };
  readonly projection:
    | { readonly status: "selected"; readonly basis: PricingBasis; readonly factId: OpaqueId }
    | { readonly status: "unknown"; readonly reason: "no_fact" | "invalid_graph" | "conflict" | "invalid_basis" };
  readonly label?: {
    readonly date: string;
    readonly provenance: "official" | "event" | "launch" | "estimate";
    readonly precision?: "date";
  };
  readonly newTariffApplies?: boolean;
}
export interface SpendFactDetailData {
  readonly section: "fact";
  readonly factId: OpaqueId;
  readonly revisionId: OpaqueId;
  readonly provider?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly pricingBasis: PricingBasis;
  readonly completeness: "full" | "partial";
  readonly knownSubtotal?: ExactCost;
  readonly unknownDimensions: readonly DimensionCode[];
  readonly lines: readonly FactLineView[];
  readonly tariffReport: Section<TariffReportView>;
  readonly auditCommand?: string;
}
export interface SpendUnpricedDetailData {
  readonly section: "revision";
  readonly revisionId: OpaqueId;
  readonly provider?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly state: "unpriced";
  readonly tariffReport: Section<TariffReportView>;
}
export type SpendDetailData = SpendFactDetailData | SpendUnpricedDetailData;
export type SpendResponseData =
  | { readonly list: Section<SpendListData> }
  | { readonly detail: Section<SpendDetailData> };
