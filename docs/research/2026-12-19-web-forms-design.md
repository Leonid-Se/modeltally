# ModelTally user forms: design and task statement

> **Status on 2026-12-20.** Design only. No code is implemented by this
> document. Current status and queue: [audit-improvements-log.md](audit-improvements-log.md).

Scope: the user-facing forms ModelTally needs beyond the composer pill, what
data each form may actually show today, and the DTO contract every surface
must obey. The composer pill and its advisory hint stay as they are; this
document designs the screens around them.

Constraints carried from the owner's instructions and the project rules:

- Read-only by default. Any write (approving a rule, trusting a snapshot,
  setting a plan, importing, deleting) happens only through an explicit
  server-side command with authority, never directly from a GUI.
- No raw texts or secrets anywhere in a form: no prompts, session titles,
  file paths by default, API keys, tokens, cookies, query strings, HMAC
  secrets or provider payload bodies.
- Host-allowed is primary: OpenCode's own restrictions come first and
  ModelTally never duplicates or overrides them.
- One current storage layout. No migration UI, no legacy-layout support, no
  "upgrade database" button.

---

## 1. Ground truth: what data exists today

This section is the inventory the forms are built from. It is deliberately
narrow: a form may show only what a source below actually produces, and only
with the honesty labels that source already carries.

### 1.1 Sidecar tables (current layout, `SIDECAR_LAYOUT = "current"`)

From `src/adapters/sidecar/sidecar.ts`:

| Table | Fields a form may read | Honesty notes |
|---|---|---|
| `meta` | key/value | Holds the layout marker and the device HMAC secret. The secret is **never** readable by any form. |
| `ingest_state` | device, cursor rowid, watermark, identity/change JSON, last resync, updated_at | Internal cursor; expose as diagnostics, not as a number to act on. |
| `src_session` | project/session ids, agent, model JSON, times | `title` and `directory` are sensitive; hidden by default. |
| `src_message_revision` | revision id, device, message id, session id, type, seq, times, provider/model/variant, stored cost text, revoked_at | `raw_data` never leaves the sidecar through a form. `stored_cost_text` is provider-supplied text; show only parsed/labelled, never raw. |
| `revision_norm` | norm version, status | Generation stamp, not a layout version. |
| `token_count` | kind, unit, count | Canonical counts; units may differ (tokens, seconds, items). |
| `price_snapshot` | id, source kind (`go`/`zen`/`modelsdev`), source URL (sanitized), fetched_at, last_seen_at, content hash | Raw catalog responses are not stored. Snapshot trust lives in `meta`, not here, and is not exported. |
| `price_rate` | provider, model, kind, unit, USD micros per million, tier min context | Exact integer; never a float. |
| `model_alias` | provider, owner model, alias, canonical model | Alias may be ambiguous; keep the ambiguity visible. |
| `go_monthly_usage` | provider, model, plan tier, USD micros | A denominator for quota share, not spend. |
| `peak_multiplier` | factor scaled (≥ 0), UTC days/windows, rule kind (`time`/`date`), date_from | The normalizer drops ×0 today, so a zero factor is not produced even though the column check admits it; do not invent one. |
| `model_privacy` | training, zdr, limited_regions (nullable) | NULL is unknown, never permission. |
| `plan`, `plan_version` | provider, tier, version, monthly price (string micros), effective from/to, windows JSON, denominators JSON, kind (`subscription`/`free_period`) | Episodes are intervals; gaps are unattributed. |
| `msg_cost` | exact scaled USD (string), lines JSON, pricing basis, snapshot id, plan version id, priced_at, accepted_at, fact id, idempotency key, supersedes, correction op | Immutable facts. `lines_json` may mark partial completeness with unknown dimensions. |
| `pricing_attempt` | revision, generations, snapshot, basis, reason, attempted_at, attempt id, supersedes | One immutable row per attempt. |
| `residual_observation`, `residual_window` | account scope, kind, observed_at, window key, percent scaled, resets_at, status | Provider-observed percents; `payload_json` is raw provider audit and is not shown. |
| `decision_journal` | shown_at, provider/model/variant, task class, recommendation JSON snapshot, reaction, source, reason | The recommendation snapshot is what was shown, not live catalog truth. |
| `model_outcome` | recorded_at, provider/model/variant, task class, verdict, source (`manual`/`automatic`), signal, reason | `reason` is free text and is redacted on export; forms show counts, not text. |
| `src_user_message` | text hash (HMAC), word count, char length, rework marker, stop-continuation | No user text exists locally; only features. |
| `payload_blob` | content hash, byte size, media type, redacted flag, retention expiry | Blob bytes are not a form surface. |
| `observation` | kind, source kind/url (sanitized), scope, observed/accepted times, request times, HTTP status, status, completeness, provenance JSON | Status is `success`/`failed`/`partial`/`unavailable`. |
| `interpretation` | interpreter, interpreted_at, inventory/prices/attributes status, result JSON (allowlisted) | Several interpretations per observation are legitimate. |
| `rule_assertion` | category, scope JSON, value JSON, effective from/to, recorded/accepted, corrects/supersedes, rule format, interpreter stamp, evidence JSON, status | Immutable rows; approval creates a new active row that supersedes the imported one. |
| `boundary_evidence` | category, scope, observed before/after, claimed/estimated effective, method, evidence JSON, recorded_at | Interval evidence; one user-facing date plus a provenance label. |
| `launch` | device, run id, anchor, source, launched_at, refresh status, heartbeat, closed_at, provenance | Launch authority belongs to the client part, never the server setup. |

### 1.2 Quota indicator (pill wire contract)

`packages/pill/src/contract.ts` (`QuotaIndicatorState` v1):

- `source`: `gate` or `host-limits`; `mode`: `warn`/`block`/`observe`/`off`;
  `decision`: `allow`/`warn`/`block`; `action`: adds `observe`; `reason` is a
  short token; `partialBlind`; `windows[]` with
  `state` (`usable`/`fresh_no_reset`/`blind`/`absent`), `remainingBoundScaled`
  (percent scaled by 1e6 as a string, at most 100_000_000), `resetsAtMs`;
  `tightestWindow`; thresholds; `observedAtMs`; `staleAgeMs`; `ttlMs`;
  `hardStaleMs`; `publishedAtMs`.

`host-limits` is a display-only approximation: it never merges with gate
state, keeps `source: "host-limits"` end to end, and its reason stays
`host_limits_unjudged`. A form must label it as such.

`remainingBoundScaled` is an upper bound on what remains (`100% − floored
percent`), not an exact remainder. Thresholds (`warnRemainingPercent`,
`blockRemainingPercent`) are small configuration numbers on the wire; a DTO
projection renders them as `Percent` strings like every other percentage.

### 1.3 Recommendations

`src/core/recommend.ts` produces groups per `(provider, model, variant,
taskClass)` with successes, failures, total, outcomes seen, decayed effective
strings, a scaled success rate, `status: advise | shadow`, manual/automatic
source counts, an optional `noPositiveEvidence` flag, and an untagged-failure
aggregate. `src/core/privacy.ts` wraps groups with privacy classification
(`ZDR+`, `ZDR<n>`, `ZDR-`, `TRN`, `UNK`; missing attributes are listed,
training true yields `TRN` even without a retention value, other unknown
axes yield `UNK`), the
applied level (advise/shadow/deny), the policy source, demotion reasons, the
snapshot used, `limitedRegions`, and `hostAllowed` when a host catalog was
supplied. Models outside the host catalog move to `deniedGroups` with
`status: "denied"` and `hostRestriction: "not_in_host_catalog"`. This is a
ranking over the owner's own used history, not a model catalog.

### 1.4 Tariff report

`src/core/tariff-report.ts` composes boundary resolution, projection
selection and **one** user-facing date with a short provenance label
(`official`, `event`, `launch`, `estimate`). It may also answer whether the
new tariff applies to a given call time. Evidence intervals stay internal.

### 1.5 Retention, export, import

- Retention: payload max size, TTL and budget are configuration; raw message
  JSON older than `rawDataDays` is evicted only for revisions that already
  have a current normalization; committed observer attempts are capped.
- Export envelope v3: schema version, device id, cursor, exported time,
  checksum. Payloads are sanitized; raw prompts, titles and paths never
  travel. v2 envelopes remain readable; v4 is refused.
- Import is idempotent by entity id/unique key; it reports
  `<table>_dropped_existing_snapshot` for child rows, keeps source
  `recordedAt` and local `acceptedAt`, and imports snapshots as archived
  until `catalog trust --snapshot <id>`. Imported rules land as
  `imported_unverified`.

### 1.6 What is *not* available

No per-model usage outside Go, no Zen/BYOK balance source, no task-class
classifier, no residual history before collection ran, no per-task-class or
region privacy eligibility, no full plan/window rule DSL, no burn-rate
history in the pill. Forms must show these as absent or unknown, never fill
them in.

---

## 2. Where forms render

### 2.1 OpenCode 2.6.x GUI slots

The only owner-visible ModelTally GUI surface today is the composer pill and
its menu (`packages/pill/gui/init.js`, rendered with `renderMenu` +
`ui.text`/`ui.row`/`ui.col`/`ui.icon`/`ui.spacer` on the 2.6.4 SDK). That
menu is a short list of text rows with one severity icon: it has no inputs,
no navigation, no tables and no scrolling form. The `modeltally_status` tool
is a read-only JSON tool for the agent, not a user form. Neither can host the
forms below.

Therefore:

- The pill stays the at-a-glance surface: remaining bounds, reset times,
  tone, one advisory hint. A form may add at most one line and a deep link
  text there, nothing more.
- No other 2.6.x GUI slot is claimed. If a later GUI SDK exposes panels,
  commands or settings pages, the forms may be offered there behind the
  same DTO contract; until then this is a separate check, not an assumption.

Since host 2.6.6 (release notes, 2026-12-20), experimental GUI plugins also
work in OpenCode Web and with remote servers in Desktop, isolated per server
while the host server's plugins stay loaded. A form instance therefore
belongs to exactly one server and one sidecar: it shows that installation's
device fingerprint and never merges windows, spend or rules across servers.
Switching servers reloads the data; it is not a coverage filter over mixed
installations. The experimental label means the full plugin API on a remote
server is not assumed; it is checked separately.

### 2.2 Standalone web application (primary)

The forms are one local, read-only web application served by the ModelTally
process on loopback only (`127.0.0.1`, random or configured port, no
external network, no authentication beyond the local OS user). It reads the
same sidecar through read-only DTO endpoints and never opens the source
`opencode.db` for writing. It is a new deliverable, not part of the current
plugin binary, and it must not become a second writer.

Alternative surfaces, ranked: (1) standalone web app; (2) terminal output
(`modeltally report --json` and friends) for machine-readable dumps; (3) the
pill menu for compact summaries. The forms are designed for (1).

### 2.3 Navigation model

One shell with a left navigation and URL-hash routes so every view is
deep-linkable and browser back/forward works:

```
/quota                     F1 now: windows, reconciliation, staleness
/spend                     F1 history: by window/model/provider/basis
/models                    F2 list
/models/:provider/:model   F2 model card (?asOf=ISO)
/plan                      F4 plan, episodes, windows, denominators, eras
/rules                     F3 list (?status=&category=&provider=&model=)
/rules/:id                 F3 rule detail and approval panel
/status                    F5 source, sidecar, catalog, ingest, observations,
                           retention, launches, generations
/transfer                  F6 export/import preview and reports
```

Global controls in the header: as-of date (defaults to now, clearly shown
when not now), device/coverage filter where the data is device-scoped, and
a data-state banner (fresh / soft stale / hard stale / partial / error).
Breadcrumbs on detail pages; the list page keeps filters in the URL.
No modal may be the only way to reach data; a modal is always escapable
with Escape and focus returns to its trigger.

---

## 3. Forms

Each form is described by: purpose, data and source, states, permissions,
where, navigation, accessibility. The DTO rules in §4 apply to all of them.

### F1. Quota and spend report

**Purpose.** Answer "how much is left, how fast is it going, what did it
cost, and can I trust the number" for a chosen as-of instant.

**Data and source.**

- Current windows and remaining upper bounds: `QuotaIndicatorState` from the
  server RPC (gate source) or the host limits payload (labelled
  `host-limits`, decision `allow`, reason `host_limits_unjudged`).
- Provider-observed history: `residual_observation` + `residual_window`
  (percent scaled, reset, status, observed_at).
- Computed share and reconciliation: priced facts from `msg_cost` +
  `price_rate` + `go_monthly_usage` + `plan_version`; coverage devices;
  tolerance ±2 percentage points; `provisional` when coverage is incomplete.
- Spend: `msg_cost` facts, split by pricing basis (`at_time`,
  `retroactive_estimate`, `fallback_assumption`, `no_usage`), full vs
  partial, model and provider. Partial rows show a known subtotal and the
  unknown dimensions, never a total.
- Per-revision tariff context: a link to `tariff report --revision` output
  (one date + provenance label).

**Sections.** "Now" (windows, reset, tone, hint), "Reconcile" (computed vs
provider percent with the floored interval and the ±2 pp verdict),
"Spend" (period selector, basis split, full/partial split, unknown lines),
"Per model" (share contributors), "Coverage" (device fingerprints with
local/imported origin, complete or not; an incomplete sum is provisional).

**States.**

- *Empty*: no sidecar or no facts → "No priced usage yet", with the read-only
  commands that would create data (`ingest`, `price`, `sync`) as text.
- *Partial*: some facts partial or some windows blind → each affected block
  shows `partial`; the spend block shows `known subtotal` + unknown list;
  the hint area suppresses advice (data-integrity notices only).
- *Stale*: soft stale → "may be stale" with age and TTL; hard stale →
  "stale", numbers remain but are marked, and no strategy advice is shown.
- *Error*: sidecar missing/unreadable, unsupported layout, usage endpoint
  unauthorized/forbidden → a short message and what to check; never a raw
  stack trace, SQL, URL with query, or key.

**Permissions.** Read-only.

**Where.** Standalone web app (`/quota`, `/spend`). The pill keeps only the
compact version.

**Navigation.** From `/quota` window rows to the residual observation and to
`/status#catalog`; from spend rows to the fact detail (provenance, lines,
unknown dimensions); from model rows to `/models/:provider/:model`.

**Accessibility.** Windows as a real table with a caption; remaining values
as text, with the bound's nature ("upper bound") in the accessible name;
status conveyed by text and icon, not color alone; reset times as absolute
UTC + local with the timezone named and an ISO timestamp in `title`.

### F2. Model card

**Purpose.** Everything known about one model at one date: rate card,
privacy classification, host-allowed status, plan coverage, recommendation
status and outcome counts.

**Data and source.**

- Identity: provider, model, variant, canonical alias (`model_alias`);
  ambiguity is shown, not resolved silently.
- Rates: `price_rate` for the snapshot in effect at the as-of date, with
  snapshot provenance (`source_kind`, `fetched_at`, `last_seen_at`), tier
  ladder (`tier_min_context`), units, and multipliers from `peak_multiplier`
  (time and date rules, separately).
- Era: free / paid / unknown at the as-of date from the snapshot in effect
  (all-zero rates = free, any positive = paid, unresolvable = unknown).
  Snapshot boundaries are the only observed boundary; the true switch
  instant is unobserved and labelled as such.
- Privacy: `model_privacy` attributes → group (`ZDR+`, `ZDR<n>`, `ZDR-`,
  `TRN`, `UNK`), missing attributes, limited regions, applied level and
  policy source. `UNK` is denied by default; an explicit owner level may
  differ, and missing attributes never mean permission.
- Host-allowed: `hostAllowed` true / false (`not_in_host_catalog`) /
  unreported ("no host catalog supplied"). Host restrictions are shown
  first and are never re-derived from a price catalog or alias.
- Recommendation: status (`advise`, `shadow`, `denied`), success rate,
  sample counts, manual/automatic split, untagged failures, `noPositiveEvidence`.
- Outcomes: counts only; never the free-text reason. Per-device counts
  appear only in an expandable detail, labelled by installation fingerprint.
- Spend for this model: full/partial facts with basis split.

**States.** *Empty*: no snapshot → price unknown and privacy unknown with the
classification reason `no_snapshot` (not an attribute list); host status is
shown independently from the host catalog, or unreported only when the host
catalog is unavailable; say "no catalog snapshot". *Partial*: snapshot exists but a
model is absent, or attributes missing, or alias ambiguous. *Stale*:
snapshot `last_seen_at` older than the freshness policy → marked, not
hidden. *Error*: unreadable sidecar or malformed snapshot row.

**Permissions.** Read-only.

**Where.** Standalone web app; deep link from F1 and F3.

**Navigation.** `/models/:provider/:model?asOf=…`; links to snapshot detail
in `/status`, to rules scoped to this model, and to the matching recommend
group.

**Accessibility.** Rate ladder as a table with kind/unit/tier columns;
privacy group as words plus a symbol; host status as text; no tooltip-only
meaning; long model ids wrap rather than truncate.

### F3. Rules and approval

**Purpose.** Make dated tariff rules inspectable and their approval
explicit, without letting the GUI write.

**Data and source.** `rule_assertion` rows (category, scope, value,
effective interval, recorded/accepted, `corrects`/`supersedes`, rule format,
interpreter stamp, evidence references, status: `active`,
`imported_unverified`, superseded, conflicting), `boundary_evidence` for the
boundary a rule explains, and the tariff report label for an affected
revision. Conflicts (equal authority, differing values) are displayed as
`unknown`, never as an arbitrary last row.

**Sections.** Filterable list; rule detail rendered as labelled fields
(scope as a definition list, value as typed rows); supersession/correction
chain; evidence references (ids and kinds, not raw payloads); approval panel.

**Approval panel.** Shows preconditions and the exact command, e.g.
`modeltally tariff approve --rule <ULID> --as-of <ISO>` (dry-run available).
It never has a "Run" button by default. A future server-side run would have
to name the exact command, re-validate on the server (rule exists, status is
`imported_unverified`, not already approved, row validates) and require an
explicit confirmation step; arbitrary arguments from the client are
forbidden.

**States.** *Empty*: no rules. *Partial*: unknown predicate, conflicting
rules, missing evidence → labelled. *Stale*: evidence older than the
snapshot in effect → labelled. *Error*: malformed JSON in a rule row → the
row is shown as invalid and not executable.

**Permissions.** Read; approval is a separate server command.

**Where.** Standalone web app. The pill cannot show it.

**Navigation.** `/rules?status=imported_unverified`, `/rules/:id`; links to
the affected model card and to the revision's tariff report.

**Accessibility.** JSON is not dumped as a wall of text: it is a
definition list with stable ordering; diffs are described in words and a
table; copy buttons copy the exact command.

### F4. Plan, windows and limits

**Purpose.** Explain the subscription, its episodes, the windows and caps,
the denominators behind quota share, and era comparisons.

**Data and source.** `plan`, `plan_version` (price per month in its native
money kind, kind `subscription`/`free_period`, effective interval, tier,
windows JSON, denominators JSON), `residual_window`, `go_monthly_usage`,
and the `compare` era view (own share, labelled counterfactual share, list
USD equivalent, era price, devices included).

**Sections.** Current plan card; episode timeline with explicit unattributed
gaps (never assigned to an expired episode); windows table (key, kind,
length, anchor, cap, used percent of cap, minutes to reset, minutes to
exhaustion *estimate*); denominators table (operator-recorded vs catalog vs
fallback tier, per model, with origin); era comparison with every
counterfactual labelled an assumption and never feeding quota totals;
balance only where a real source exists, otherwise "no source". The
subscription card names provider, tier and episode; account scope is an
opaque provider label, never an account name, and an owner label appears
only when locally declared.

**States.** *Empty*: no plan → the report falls back to grids labelled
`derived_from_provider_resetsAt` or `all_history_no_plan`. *Partial*: missing
denominator → share unknown for that model; no provider observation → only
estimates, labelled. *Stale*: residual observation age shown. *Error*:
invalid windows JSON → the version is shown invalid and not used.

**Permissions.** Read; `plan set` is a server command with authority.

**Where.** Standalone web app; the pill menu shows the compact windows.

**Navigation.** `/plan`; links to each episode's facts in `/spend`, to
`/status` for residual observations.

**Accessibility.** Timeline as an ordered list with dates in text; tables
with captions; "estimated" always a word, not a color.

### F5. Data status and audit

**Purpose.** Decide whether the numbers can be trusted and what is missing.

**Data and source.**

- Source: resolved OpenCode DB (show a sanitized display; full path only
  behind an explicit reveal), schema-gate result.
- Sidecar: layout marker (current), file basename, size, `integrity_check`
  result, device id (opaque), foreign-key check.
- Installations and subscriptions: this installation's device fingerprint
  (short form, full id copyable), its local label or "no local label",
  subscriptions with provider/tier and opaque account scope, and a table of
  devices seen in the data (fingerprint, local label, origin
  local/imported, counts of revisions/facts/outcomes/launches, first and
  last seen). Owner labels are local declarations, never inferred.
- Catalog: snapshots with source kind, fetched/last seen, stored counts,
  trusted/archived (trust marker from `meta`, not exported), stale flags.
- Ingest: last run, cursor, watermark, fingerprint identity/change summary
  (resync vs incremental).
- Observations/interpretations: timeline with kind, status, completeness,
  HTTP status, inventory/prices/attributes completeness; payload availability
  and retention expiry, never contents.
- Retention: payload TTL/budget/expiry, raw-data days, observer-attempt cap.
- Launches: run id, anchor/source, refresh status, heartbeat, closed or not,
  covered/uncovered.
- Generations: `normgen-*` and `pricegen-*` stamps with row counts. They are
  provenance, not "updates".
- Counts: revisions, priced, partial, unpriced by provider, attempts.

**States.** *Empty*: fresh sidecar → tables exist, zero rows, with hints.
*Partial*: an observation `partial`/`unavailable`, a missing payload, an
interpretation incomplete. *Stale*: catalog stale by age; snapshot not
trusted. *Error*: unsupported layout, schema gate failure, integrity or
foreign-key failure, source missing.

**Permissions.** Read-only. `backup` and `delete-all` are server commands;
`delete-all` requires a typed confirmation and is never one click.

**Where.** Standalone web app.

**Navigation.** `/status#source`, `#sidecar`, `#identity`, `#catalog`, `#ingest`,
`#observations`, `#retention`, `#launches`, `#generations`.

**Accessibility.** Status table with text in every cell; long ids in
`<code>` that wraps; copy buttons; no auto-refresh that moves focus.

### F6. Export and import

**Purpose.** Show exactly what a transfer envelope contains, preview an
export, and read an import report, while keeping the actual operation in the
CLI.

**Data and source.** Envelope v3 fields (schema version, device fingerprint
with copyable full id, cursor, exported time, checksum) and the sanitized
entity counts; import report (source device id, inserted, deduplicated,
`<table>_dropped_existing_snapshot`, archived snapshots, unverified imported
rules, FK-order errors, out-of-range timestamps); v2 is readable, v4 refused;
checksum failure is an error.

**Sections.** Export preview (device fingerprint, counts per entity, cursor,
checksum, target path, exact command `modeltally export --out <file>`);
Import (file metadata, checksum verification, dry-run command, the report
after a run); a permanent notice that imported snapshots stay archived until
trusted and imported rules stay unverified until approved.

**States.** *Empty*: nothing to export → the preview says zero entities.
*Partial*: some tables sanitized away fields → listed by table, not by
value. *Stale*: n/a (export is a snapshot by definition; the timestamp is
shown). *Error*: checksum mismatch, unsupported envelope version, invalid FK
graph, timestamp outside the safe range.

**Permissions.** The GUI performs no file write and no import. Export and
import are server commands; import additionally has the trust warnings
above.

**Where.** Standalone web app.

**Navigation.** `/transfer`; links from `/status` and `/rules`.

**Accessibility.** The report is a table with a summary line; error text is
specific and actionable; file paths wrap.

---

## 4. Shared DTO contract

All endpoints and all view models use the same envelope and value rules.
The contract is versioned and dependency-free, in the spirit of
`packages/pill/src/contract.ts`.

### 4.1 Envelope

```ts
type Completeness = "known" | "partial" | "unknown";
type Freshness = "fresh" | "may_be_stale" | "stale" | "not_applicable";

interface ViewEnvelope<T> {
  readonly v: 1;
  readonly completeness: Completeness;
  readonly freshness: Freshness;
  readonly asOfMs: number;
  readonly generatedAtMs: number;
  readonly observedAtMs?: number;   // newest observation behind the data
  readonly staleAgeMs?: number;
  readonly ttlMs?: number;
  readonly hardStaleMs?: number;
  // Required on every view that aggregates device-scoped rows
  // (facts, outcomes, launches); configuration-only views omit it.
  readonly coverage?: { readonly devicesIncluded: readonly string[]; readonly complete: boolean };
  readonly notices: readonly Notice[];  // codes + severity + message key/params
  readonly provenance: Provenance;
  readonly data?: T;                    // absent only when completeness = unknown
  readonly unknown?: readonly UnknownDimension[]; // required when partial/unknown
  readonly error?: { readonly code: ErrorCode; readonly messageKey: string };
}

interface Notice {
  readonly code: NoticeCode;
  readonly severity: "info" | "warning" | "danger";
  readonly messageKey: string;
  readonly params?: Readonly<Record<string, string>>;
}
```

Rules:

- `completeness: "unknown"` never carries a `data` value that could be
  mistaken for a number; `partial` always carries `unknown`.
- `error` is a closed enum plus a message key. No stack traces, SQL, file
  paths, URLs with query strings, or provider bodies.
- Notices are codes, not prose baked into the server: the client localizes.
- Every view states its as-of instant and its freshness; "now" is never
  implied when the data is historical.

### 4.2 Values

```ts
type ScaledInt = string; // /^(0|[1-9][0-9]*)$/ — never a JS number

interface Amount {
  readonly unit: "USD_micros" | "USD_micros_per_million_tokens" | "exact_scaled_usd";
  readonly value: ScaledInt;
  readonly scale?: number; // exact_scaled_usd: 10 (÷ 1e10 → USD micros, half-even at presentation)
}

interface Percent {
  readonly unit: "percent_scaled";
  readonly value: ScaledInt; // scale 1e6, 100% = "100000000"
}
```

Rules:

- Money and percentages are integer strings with an explicit unit. A form
  never receives a float for either.
- The four money kinds (subscription price/month, allowance units, list USD
  per token, balance dollars) never convert implicitly. A derived view that
  converts (quota share, list-USD equivalent) is labelled with its basis and
  is never stored back as spend.
- Rounding happens only at presentation, half-even for USD micros, and the
  exact string stays available for copy.

### 4.3 Provenance

```ts
interface Provenance {
  readonly sourceKinds?: readonly ("go" | "zen" | "modelsdev" | "host" | "provider_usage")[];
  readonly snapshots?: readonly {
    readonly id: string;
    readonly sourceKind: string;
    readonly fetchedAtMs: number;
    readonly lastSeenAtMs: number;
  }[];
  readonly planVersionId?: string;
  readonly pricingBasis?: "at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage";
  readonly priceGeneration?: string; // pricegen-*
  readonly normGeneration?: string;  // normgen-*
  readonly ruleAssertionIds?: readonly string[];
  readonly factIds?: readonly string[];
  readonly devices?: readonly {
    readonly deviceId?: string; // absent when attribution is unknown
    readonly origin: "local" | "imported" | "unknown";
    readonly sourceDeviceId?: string; // when imported and known
  }[];
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly label?: { readonly date: string; readonly provenance: "official" | "event" | "launch" | "estimate"; readonly precision?: "date" };
}
```

Every number is either covered by page-level provenance or carries its own.
An estimate is never labelled as observed; `retroactive_estimate` and
`fallback_assumption` keep their names in the UI. A view that aggregates
device-scoped rows sets both `coverage` and `provenance.devices`, one entry
per known contributing installation; an unattributable contribution is an
entry with `origin: "unknown"` and no device id. An imported row keeps its
source device id when the source has one and is marked
`origin: "imported"`; a missing attribution is explicitly unknown, and
provenance is never rewritten.

### 4.4 Never known by accident

1. Absence is not zero. A missing rate, denominator, attribute or window is
   `unknown`, never a 0 or "free".
2. A partial sum is `knownSubtotal`, never `total`; the unknown dimensions
   are listed next to it.
3. Provider percents are floored with the interval `[lower, upper)` and a
   remaining **upper bound**; the UI says "upper bound", not "exactly".
4. `host-limits` data is labelled as a display-only approximation and never
   presented as a gate decision.
5. A model outside the host catalog is shown as host-restricted before any
   ModelTally privacy or ranking information.
6. A snapshot that is untrusted/archived, or a rule that is
   `imported_unverified`, is never styled as active.
7. Snapshot fetch times are the only observed era boundaries; the true
   effective instant between fetches is "unobserved", not the midpoint
   unless a report explicitly says `estimate`.
8. An unattributed plan gap is a gap. It is never assigned to the expired
   episode.
9. Counterfactuals are assumptions for comparison and never feed quota.
10. Generation stamps are shown as provenance, never as "migration
    available".
11. Installation, subscription and owner labels are local declarations
    from config, never facts read from the sidecar. An owner is never
    inferred from a device, an API key or a catalog.
12. Imported data is marked imported and keeps its source device id when
    present; missing attribution stays explicitly unknown. A restored backup
    is the same installation, not a second owner.

### 4.5 Redaction and permissions

- Allowed identifiers: provider id, model id, variant, opaque ULIDs,
  device ids, window keys, rule categories, status codes, snapshot source
  kinds.
- Never in a DTO: prompt or response text, session titles, directory paths
  (default), raw provider payloads, API keys, tokens, cookies, HMAC secret,
  authorization headers, URL query strings, full `lines_json` blobs without
  projection.
- Read endpoints are GET only. Write operations do not exist in the v1 read
  API. The GUI shows commands as text; it does not execute them.
- If a future server-side command endpoint is added, it must (a) accept only
  an allowlisted command id and validated ids, (b) re-check preconditions
  and authority on the server, (c) require an explicit confirmation that
  names the exact mutation, and (d) never accept SQL or arbitrary flags from
  the client.
- Local single-user deployment: authority is the OS user plus the explicit
  confirmation. No role model is invented for v1.

---

## 5. Task statement

Deliver a read-only forms application with the DTO contract above:

1. Serve the eight routes in §2.3 from the existing sidecar, on loopback
   only, without opening the source database for writing.
2. Reuse the existing core views (`QuotaIndicatorState`, `computeRecommendations`
   + privacy eligibility, `buildTariffReport`, `windowPace`, `comparePlanEras`,
   the priced-facts and snapshot readers) instead of recomputing pricing or
   the gate in the UI. The UI never fetches, resolves keys or re-evaluates
   the gate.
3. Render every value through the §4 rules: strings for money/percent,
   explicit provenance, partial/unknown never known, no raw text/secrets.
4. Keep writes in the CLI: `tariff approve`, `catalog trust`, `plan set`,
   `import`, `export`, `backup`, `delete-all`. The GUI only displays their
   exact commands and preconditions.
5. Fail honestly: unsupported layout, missing sidecar or source, incomplete
   catalog and blind windows each produce their own state, not a generic
   spinner.

Non-goals: migrations and legacy layouts, a second writer, enforcement
controls, model switching, editing OpenCode configuration, a task-class
classifier, burn-rate prediction, and any chart that needs history the
sidecar does not have.

---

## 6. Acceptance criteria

Global:

- G1. Every DTO value of money or percent is a string with a unit; a test
  rejects `typeof value === "number"` for those fields.
- G2. For every `partial` response, `unknown` is non-empty and no incomplete
  measure carries a field named `total` (a fully known sample count may);
  for every `unknown`, no numeric `data` is present.
- G3. Every page-level number has provenance; a test removes the snapshot
  and expects the number to become unknown, not zero.
- G4. No DTO or rendered page contains prompt text, session title, directory
  path by default, API key, token, cookie, HMAC secret, query string or raw
  provider body; a redaction test feeds a hostile fixture and asserts it is
  dropped.
- G5. `host-limits` keeps its source and reason end to end; a renderer test
  asserts the approximation label.
- G6. A model outside the host catalog appears host-restricted; ModelTally
  privacy never upgrades it.
- G7. Untrusted snapshots and unverified rules are never styled as active;
  an archived snapshot card says "archived".
- G8. Hard-stale data suppresses strategy advice; the advisory hint follows
  `pill-advisory-hint.md` exactly.
- G9. The app binds to loopback only and performs no outbound network calls.
- G10. Unsupported database layout produces a clear error and no migration
  UI.
- G11. All routes are keyboard reachable, have one `h1`, landmark regions,
  visible focus, and pass WCAG 2.2 AA contrast; status is never color-only.
- G12. Read endpoints are GET only; a test asserts no write route exists.
- G13. Every view that aggregates device-scoped rows carries `coverage` and
  `provenance.devices` with one entry per known contributing installation
  (unknown attribution is explicit); an imported row is marked imported and
  keeps its source device id when present; a local label never appears as
  data from the sidecar.

Per form:

- F1: a partial fact shows `knownSubtotal` plus unknown dimensions, and the
  reconciliation row shows the floored interval and the ±2 pp verdict
  (`provisional` when coverage is incomplete). Hard-stale windows show no
  Stretch/Coast/Steady advice.
- F2: free/paid/unknown is evaluated at the as-of date from the snapshot in
  effect; missing privacy attributes are listed and the classifier's group is
  rendered with the applied level (`UNK` denied by default); an ambiguous
  alias is shown ambiguous.
- F3: an `imported_unverified` rule shows its approval command and cannot be
  approved twice; conflicting equal-authority rules show `unknown`.
- F4: an unattributed gap stays a gap; a counterfactual share is labelled and
  excluded from quota totals; a missing denominator makes that model's share
  unknown.
- F5: every observation row shows completeness; payload contents are never
  rendered; retention expiry is shown as a date; the identity panel separates
  this installation from imported devices and shows labels only as local.
- F6: v3 exports preview device fingerprint, counts and checksum; v2 imports
  are accepted; v4 is refused; a checksum mismatch is an error; the report
  names the source device; imported snapshots are shown archived and
  imported rules unverified.

---

## 7. Identity and deferred multi-installation exchange

Exchange between installations is deferred, but the identity model and the
few hooks that are expensive to add later are fixed now.

### 7.1 Three identity levels, never collapsed

1. **Installation (machine)** = `meta.device_id`, a random opaque ULID. It is
   never derived from machine name, user name, MAC address or API key, and a
   backup restores it. A label such as "laptop" belongs to this level only.
2. **Subscription / account** = provider + tier + plan episode. A
   subscription can have an owner and can be used from several
   installations. `residual_observation.account_scope` is an opaque provider
   label (today the literal `opencode-go`), not an account identity.
3. **Owner** = a person or profile that owns one or more subscriptions. It is
   not a machine and not an account.

What exists today: level 1 explicitly, fragments of level 2 in `plan` /
`plan_version` / `account_scope`. An owner is absent from the data and is
never inferred from a device, a key or a catalog.

### 7.2 Lay in now

1. Keep `device_id` as the installation identity and `account_scope` as an
   opaque account label. No owner or account table is added to the sidecar.
2. Fix a local-only `identity` config section (v1): installation labels,
   subscription labels and owner labels. It lives in the config file, never in
   the sidecar and never in an export.
3. Require these DTO fields on every view that aggregates device-scoped
   rows: `provenance.devices` (per-device `origin` and, for imported data,
   `sourceDeviceId` when known) and `coverage`. Identifiers stay opaque
   strings; only the UI shortens them.
4. Decide that labels never travel: export carries the opaque device id in its
   envelope and nothing about owners or subscriptions.
5. Decide that any future exchange reuses the versioned envelope and the
   idempotent import, and never applies last-write-wins to immutable facts.

### 7.3 Deferred

Network listener, authentication, TLS and sync; owner/account tables; a
global account registry; machine fingerprints; automatic trust of imported
data; a `device rotate` command; any new write command. A cloned sidecar
carries the same `device_id`, so a backup is restored rather than merged; the
rotate decision is the owner's.

Why this avoids a later format change: the sidecar already has the hooks
(`device_id` on device-scoped rows such as revisions, sessions, user
messages, outcomes and launches; facts carry it through their revision;
nullable columns may be unattributed, `account_scope TEXT`,
`plan_version_id` on facts), the config is
versioned and additive, the export envelope is versioned, and DTO v1 ignores
unknown optional fields. If a
genuinely new table is ever required, the project rule applies instead: one
current layout, no migrations, rebuild from source or a one-time conversion.

Where it shows: F5 gets an "Installations and subscriptions" panel (device
fingerprint, local label or "no local label", this installation vs imported);
F1 shows coverage chips; F6 shows the envelope device fingerprint and the
import's `sourceDeviceId`. The HMAC secret and any API key are never shown.
