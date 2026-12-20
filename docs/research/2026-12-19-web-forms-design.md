# ModelTally user forms: design and task statement

> **Status on 2026-12-20.** Design only. No code is implemented by this
> document. Current status and queue: [audit-improvements-log.md](audit-improvements-log.md).

Scope: the user-facing forms ModelTally needs beyond the composer pill, what
data each form may actually show today, and the DTO contract every surface
must obey. The composer pill and its advisory hint stay as they are; this
document designs the screens around them.

Constraints carried from the owner's instructions and the project rules:

- The v1 GUI is read-only. Rule approval, snapshot trust, plan changes,
  import, export, backup and deletion are explicit CLI operations by the
  authorized operator on the server that owns the sidecar.
- No raw texts or secrets anywhere in a form: no prompts, session titles,
  filesystem paths, API keys, tokens, cookies, source URL query strings, HMAC
  secrets or provider payload bodies.
- Host-allowed is primary: OpenCode's own restrictions come first and
  ModelTally never duplicates or overrides them.
- One current storage layout. No migration UI, no legacy-layout support, no
  "upgrade database" button.

---

## 1. Ground truth: what data exists today

This is the inventory of existing inputs. The server projects these into
DTOs (§4); a column's presence does not make it safe to expose or prove that
it is populated. The application, its read API and its form projections
below are new work.

### 1.1 Sidecar tables (current layout, `SIDECAR_LAYOUT = "current"`)

From `src/adapters/sidecar/sidecar.ts`:

| Table | Server-side inputs to projections | Honesty notes |
|---|---|---|
| `meta` | specific keys: layout, `device_id`, snapshot archive markers | No generic key/value endpoint; never read the HMAC secret for a form. |
| `ingest_state` | device, cursor rowid, watermark, last full resync, updated_at; derived flags from identity/change JSON | Internal cursor and state, not an ingest run log. No raw JSON or source identity strings. |
| `src_session` | device/session keys for joins and fork guards | No session row, title or directory is exposed. |
| `src_message_revision` | revision id, device, message/session join keys, type, seq, times, provider/model/variant, stored cost text, revoked_at | `raw_data` can contain message content and stays server-side. `stored_cost_text` comes from OpenCode's stored cost, not a balance or invoice; show only if parsed and labelled. |
| `revision_norm` | norm version, status | Generation stamp, not a layout version. |
| `token_count` | kind, unit, count | Keep exact units, including non-token units; never combine unlike units. |
| `price_snapshot` | id, source kind (`go`/`zen`/`modelsdev`), fetched_at, last_seen_at, content hash | Normalized snapshot, no body column; the observer may separately retain payload bytes. Archive markers live in `meta` and are not exported. |
| `price_rate` | provider, model, kind, unit, USD micros per million of that unit, tier min context | Exact integer; never a float or a per-token label for a non-token rate. |
| `model_alias` | provider, owner model, alias, canonical model | Alias may be ambiguous; keep the ambiguity visible. |
| `go_monthly_usage` | provider, model, plan tier, USD micros | A denominator for quota share, not spend. |
| `peak_multiplier` | factor scaled (≥ 0), UTC days/windows, rule kind (`time`/`date`), date_from | The normalizer drops ×0 today, so a zero factor is not produced even though the column check admits it; do not invent one. |
| `model_privacy` | training, zdr, limited_regions (nullable) | NULL is unknown, never permission. |
| `plan`, `plan_version` | provider, tier, version, monthly price (string micros), effective from/to, windows JSON, denominators JSON, kind (`subscription`/`free_period`) | Episodes are intervals; gaps are unattributed. |
| `msg_cost` | exact scaled USD (string), lines JSON, pricing basis, snapshot id, plan version id, priced_at, accepted_at, fact id, idempotency key, supersedes, correction op | Immutable facts. `lines_json` may mark partial completeness with unknown dimensions. |
| `pricing_attempt` | revision, generations, snapshot, basis, reason, attempted_at, attempt id, supersedes | One immutable row per attempt. |
| `residual_observation`, `residual_window` | account scope, kind, observed_at, window key, percent scaled, resets_at, status | Provider-observed percents; `payload_json` is raw provider audit and is not shown. |
| `decision_journal` | shown_at, provider/model/variant, task class, device (nullable), recommendation JSON snapshot | Historical tool observation, not current eligibility; no free-text reaction or reason in a form. |
| `model_outcome` | recorded_at, provider/model/variant, task class, verdict, source (`manual`/`automatic`), signal, reason | `reason` is free text and is redacted on export; forms show counts, not text. |
| `src_user_message` | text hash (HMAC), word count, char length, rework marker, stop-continuation | This table holds derived features, not text; no row-level features or hashes in v1 forms. |
| `payload_blob` | content hash, byte size, media type, redacted flag, retention expiry | Blob bytes are not a form surface. |
| `observation` | kind, source kind, projected scope/provenance, observed/accepted and request times, HTTP status, status, completeness | Status is `success`/`failed`/`partial`/`unavailable`. No URL or JSON passthrough. |
| `interpretation` | interpreter, interpreted_at, inventory/prices/attributes status, result JSON (allowlisted) | Several interpretations per observation are legitimate. |
| `rule_assertion` | category, scope JSON, value JSON, effective from/to, recorded/accepted, corrects/supersedes, rule format, interpreter stamp, evidence JSON, status | Immutable rows; approval creates a new active row that supersedes the imported one. |
| `boundary_evidence` | category, scope, observed before/after, claimed/estimated effective, method, evidence JSON, recorded_at | Interval evidence; one user-facing date plus a provenance label. |
| `launch` | nullable device, run id, anchor, source, launched_at, refresh status, heartbeat, closed_at, projected provenance | Launch authority belongs to the client part. Coverage is a derived judgment, not a stored boolean. |

### 1.2 Quota indicator (pill wire contract)

`packages/pill/src/contract.ts` (`QuotaIndicatorState` v1):

- `source`: `gate` or `host-limits`; `mode`: `warn`/`block`/`observe`/`off`;
  `decision`: `allow`/`warn`/`block`; `action`: adds `observe`; `reason` is a
  short token; optional `inert`; `partialBlind`; `windows[]` with
  `state` (`usable`/`fresh_no_reset`/`blind`/`absent`), `remainingBoundScaled`
  (percent scaled by 1e6 as a string, at most 100_000_000), `resetsAtMs`;
  `tightestWindow`; thresholds; `observedAtMs`; `staleAgeMs`; `ttlMs`;
  `hardStaleMs`; `publishedAtMs`.

The pill's `getIndicator` RPC is cache-first but may resolve credentials and
start a bounded provider recovery fetch. It is not a passive read API.
`host-limits` is a display-only approximation for the host's workspace
account, which can differ from the gate's account. Its `observedAtMs` is
the answer time supplied by the adapter, not provider observation time.
The synthetic `allow`/`observe` fields are not a gate judgment. It never
merges with gate state and keeps `source: "host-limits"` and
`host_limits_unjudged` end to end.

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
(`ZDR+`, `ZDR-`, `TRN`, `UNK`; `ZDR<n>` is reserved, with no retention-days
attribute today; missing attributes are listed,
training true yields `TRN` even without a retention value, other unknown
axes yield `UNK`), the
applied level (advise/shadow/deny), the policy source, demotion reasons, the
snapshot used, `limitedRegions`, and `hostAllowed` when a host catalog was
supplied. Models outside the host catalog move to `deniedGroups` with
`status: "denied"` and `hostRestriction: "not_in_host_catalog"`. This is a
ranking over outcomes stored in this sidecar, not a model catalog.
`total` is the ranked sample (after selection and cap), distinct from
`outcomesSeen`; untagged automatic failures remain visible under a
task-class filter, except in manual-only mode. The agent tool is not a forms
feed; the forms reuse `computeHostRecommendations` on read-only inputs.

### 1.4 Tariff report

`src/core/tariff-report.ts` composes boundary resolution, projection
selection and **one** user-facing date with a short provenance label
(`official`, `event`, `launch`, `estimate`) when the boundary resolves. The
projection uses the requested `accepted` (default) or `recorded` clock.
An unresolved boundary has no date; a date-only claim can leave
applicability unknown for a supplied call time. Evidence intervals stay
internal; keep date-only precision rather than fabricating midnight.

### 1.5 Retention, export, import

- Retention: payload max size, TTL and budget are configuration; blob
  metadata can survive unavailable bytes. Ingest evicts old raw revision
  JSON when `rawDataDays` is set and a current normalization exists.
  Observer bookkeeping keeps up to 256 committed attempt markers;
  this cap is not pricing-attempt or observation history retention.
- `src/core/export.ts` writes envelope v3: `schemaVersion`, `deviceId`,
  `cursor`, `exportedAtMs`, `payloadChecksum` and `payload`. The checksum
  covers header and payload; it is not proof of sender or trust. v2
  (full-only facts) is still readable; other versions are refused. This is
  exchange-file compatibility, independent of the sidecar layout.
- `exportTables` omits revision raw data, titles, directories, payload
  bytes, user-message features and most `meta` keys; it projects selected
  JSON and reasons. It still carries structured references, plan/version
  terms and residual scopes. The export projection is not a GUI allowlist.
- `importTables` deduplicates/remaps by id or natural key and rejects
  conflicts instead of replacing existing facts. The CLI reports
  `imported` counts (including applicable `_dropped_existing_snapshot`
  counts), `sourceDeviceId` and `cursor`; no general dedup count or saved
  import report is produced. Newly inserted snapshots are archived until
  `catalog trust --snapshot <id>`; an existing trusted match stays trusted.
  Imported active rules become `imported_unverified` unless the same
  assertion is already active locally. Carry the stored record and
  acceptance timestamps separately; where import preserves them, neither
  stamp is proof of when the file arrived on this installation.

### 1.6 What is *not* available

Go `/usage` observes account windows, not per-model provider usage; per-model
Go shares are computed locally. There are no equivalent quota denominators
for Zen/BYOK, no Zen/BYOK balance source, no task-class classifier, no
residual history before collection ran, no region-specific or task-class
privacy eligibility, no full plan/window rule DSL, and no pill burn-rate
history. Forms show the corresponding values as absent or unknown.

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

The pill stays the at-a-glance surface: remaining bounds, reset times, tone
and one advisory hint. The host SDK also documents
[panels, commands and settings pages](https://opencode.ai/docs/build/plugins/gui);
no ModelTally form is implemented in those slots. Hosting any of the forms
there is a separate design and compatibility check.

According to the [OpenCode 2.6.6 release notes](https://opencode.ai/changelog/v2.6.6),
experimental GUI plugins also work in OpenCode Web and with remote servers in
Desktop, isolated per server while the host server's plugins stay loaded.
A form instance binds to exactly one server and one sidecar: it shows that
installation's device fingerprint, with device filters only over records
already in that sidecar. A future host adapter must reset view state on
server switch, discard late responses from the previous server, and never
use browser-local loopback as a substitute for a remote server's sidecar.
This isolation rule does not add a remote adapter in v1.

### 2.2 Standalone web application (primary)

The forms are one local, read-only web application served by a ModelTally
process bound to `127.0.0.1` on a random or configured port. The operator
selects one sidecar and source at launch; the browser cannot pass paths or
select a different server. Open the existing sidecar with `create: false`
and `readOnly: true`; any source schema check also uses a read-only open.
GET must not initialize a database, ingest, evict payloads, refresh quotas,
resolve credentials, call a CLI command or contact another server. Reuse
pure/read-side helpers, not the CLI's dispatch or plugin status/RPC handler.

The v1 deployment assumes a single trusted local user. A loopback socket
does not authenticate the browser or isolate users on a shared machine.
Serve page and API from one exact origin, validate the expected `Host` and
reject foreign origins, enable no CORS, disallow framing, and mark private
read responses `no-store`. No wildcard bind, reverse proxy, forwarding,
shared-machine or remote deployment is supported in v1.

Alternative surfaces, ranked: (1) standalone web app; (2) terminal output
(`modeltally report` and friends) for machine-readable dumps, run explicitly
by the operator (report may fetch and persist usage); (3) the
pill menu for compact summaries. The forms are designed for (1).

### 2.3 Navigation model

One shell with a left navigation and nine hash routes so every view is
deep-linkable and browser back/forward works. Parameters inside the hash
carry only allowlisted filters, timestamps and opaque references:

```
#/quota                     F1 now: windows, reconciliation, staleness
#/spend                     F1 history: by window/model/provider/basis
#/models                    F2 list
#/models/:provider/:model   F2 model card
#/plan                      F4 plan, episodes, windows, denominators, eras
#/rules                     F3 list
#/rules/:id                 F3 rule detail and approval panel
#/status                    F5 source, sidecar, catalog, ingest, observations,
                            retention, launches, generations
#/transfer                  F6 export/import preview and reports
```

Show the installation and separate freshness/completeness badges. Offer
`asOf` only on dated projections (spend through a message time, catalog
terms at a date, plan episodes and tariff audit); label current-only
sections such as live limits, host eligibility, recommendations and transfer
status separately. A retrospective event-time filter uses facts known at
read time; only a labelled tariff projection with a clock answers "what
was known then." Show period bounds and clocks on these views. Device
filters apply to device-scoped contributions only, never provider account
windows. Section/detail links use parameters inside the same hash, e.g.
`#/status?section=catalog&id=…`. Detail pages have breadcrumbs; list
filters survive Back. Loading and not-found are distinct from empty data.
No modal may be the only way to reach data; a modal is always escapable
with Escape and focus returns to its trigger.

---

## 3. Forms

Each form is described by: purpose, data and source, states, permissions,
where, navigation, accessibility. The DTO rules in §4 apply to all of them.

### F1. Quota and spend report

**Purpose.** Explain remaining quota now, and the cost and coverage of
recorded usage through a chosen date.

**Data and source.**

- Standalone v1 reads persisted `residual_observation` + `residual_window`
  (scope, used percent, reset, status, observed time): show the latest
  observation as such and keep historical observations separately. These
  rows carry no gate decision or host workspace identity. If a passive
  same-server indicator feed becomes available, project `QuotaIndicatorState`
  as its own block; do not call today's recovery-capable RPC or poll host
  limits for the standalone app (§2.2). Without a passive feed, show used
  percent at the stored observation time; any remaining bound is for that
  observation, never live state.
- Computed share and reconciliation: selected facts and their own Go
  snapshots plus denominators as resolved in F4. Exclude partial and
  `fallback_assumption` facts from share; expose missing contributors instead
  of treating them as zero. Compare like account/window scope only. Core's
  ±2 pp comparison is against the reported percent, not distance to the
  floor interval; with incomplete coverage show `provisional` without a
  verdict. If account linkage is unverified, don't compute drift; show
  separately scoped values and the reason. Without an observation, show
  only the computed side.
- Spend: reuse `listPricedFacts` selection (revision, fork, supersession
  and generation guards); do not sum raw `msg_cost` rows. Break down by
  interval, model, provider and pricing basis (`at_time`,
  `retroactive_estimate`, `fallback_assumption`, `no_usage`); keep estimates
  separate from at-time modelled costs. Neither is an invoice. Separate full,
  partial and unpriced coverage (`no_usage` is a recorded zero-usage basis,
  not missing data); show known subtotal and missing dimensions where
  applicable.
- Per-revision tariff context: show the DTO projection of `buildTariffReport`
  in the fact detail (one date + provenance label if resolved); give the CLI
  command as text for the operator's audit.

**Sections.** "Now" (last observed windows, reset, age), "Reconcile" (computed
vs reported percent, with range and verdict only when supported),
"Spend" (period selector, basis split, full/partial split, unknown lines),
"Per model" (share contributors), "Coverage" (device fingerprints with
local/imported origin, complete or not; an incomplete sum is provisional).

**States.**

- *Empty*: valid sidecar with no facts → "No priced usage yet"; no stored
  residual → "No provider observation recorded". Show data-producing CLI
  commands (`ingest`, `price`, `sync`) as text.
- *Partial*: some facts partial or some windows blind → each affected block
  shows `partial`; the spend block shows `known subtotal` + unknown list;
  no strategy advice from incomplete quota inputs. Partial spend by itself
  does not alter a separately sourced indicator.
- *Stale*: mark observations by their source's TTL, when known, and show
  the age and any passed reset. For a passive indicator, apply
  `indicatorView`'s hard-stale, reset and no-reset TTL rules and the
  existing advisory precedence (hard stale, partial blind, soft stale, no
  live window). Timestamped observations may still appear in history.
  Standalone v1 shows data notices only, without composer strategy advice.
- *Error*: sidecar missing/unreadable or unsupported layout → distinct
  actionable diagnostics. The app does not fetch usage, so provider 401/403
  is only an audit notice if a stored source reports it.

**Permissions.** Read-only.

**Where.** Standalone web app (`/quota`, `/spend`). The pill keeps only the
compact version.

**Navigation.** From `/quota` window rows to the matching residual
observation and to `#/status?section=catalog`; from spend rows to fact
details (provenance, lines, unknown dimensions); from model rows to the
model card.

**Accessibility.** Windows as a real table with a caption; remaining values
as text, with the bound's nature ("upper bound") in the accessible name;
status conveyed by text and icon, not color alone; reset times as absolute
UTC + local with the timezone named and an ISO timestamp in `title`.

### F2. Model card

**Purpose.** Inspect a model's dated catalog terms and plan coverage
alongside clearly marked current host status and recommendation evidence.

**Data and source.**

- Identity: provider and model; variant and task class select recommendation
  and outcome rows. `model_alias` may be ambiguous; don't change the host
  model id on the basis of an alias.
- Rates: `price_rate` for the eligible source-specific snapshot in effect
  at the as-of date, with provenance (`source_kind`, `fetched_at`,
  `last_seen_at`), tier
  ladder (`tier_min_context`), units, and multipliers from `peak_multiplier`
  (time and date rules, separately).
- Era: free / paid / unknown at the as-of date from the snapshot in effect
  (nonempty resolved all-zero rate card = free, any positive rate = paid;
  a missing/unresolvable rate card is unknown). Select the source snapshot
  before looking up the model; a removal is not a reason to reuse an older
  snapshot containing it. These are catalog terms; they are separate from
  subscription promos and the host composer's live free/paid flag. Fetch
  times locate the observed snapshot eras, not the exact switch instant.
- Privacy: reuse `privacyAttributesConsensus` and its classifier; for a
  dated card, select the eligible snapshot in effect per source before
  passing the set to consensus (the core's current view ranks by
  `last_seen_at`, not an as-of cutoff). Show group, missing attributes,
  limited-region flag, and provenance. Any applied level uses today's
  policy, labelled as such; built-in `UNK` is `deny`, though owner policy
  may differ. Missing attributes never imply permission.
- Host-allowed: true / false (`not_in_host_catalog`) / unreported. Show
  it first, independently of price or outcome rows, only from the same
  server's actual host catalog for the applicable context. Standalone v1
  reports unreported unless a passive matching host catalog is supplied;
  do not apply today's host data to a historical state.
- Recommendation: the current core status (`advise`, `shadow`, `denied`),
  success rate, sample counts, manual/automatic split, untagged failures and
  `noPositiveEvidence`. If host eligibility is unreported, show the ranking
  as evidence, without actionable advice.
- Outcomes: counts only; never the free-text reason. Per-device counts
  appear only in an expandable detail, labelled by installation fingerprint.
- Spend for this model: full/partial facts with basis split.
- Plan coverage: point to F4 for the provider's recorded episode and any
  applicable denominator; a missing denominator does not prove exclusion.

**States.** *Empty*: no applicable snapshot → price unknown and privacy
`UNK` with `no_snapshot` when that is the classifier's reason; no ranked
sample → "No outcomes", without a zero success rate. Host status remains
independent. *Partial*: a snapshot omits the model, attributes are missing,
or an alias is ambiguous; mark affected fields, preserving independent
data. *Stale*: mark the current catalog's age (`last_seen_at`, falling back
to `fetched_at`) against its freshness policy. A historical snapshot is
labelled with its date; its age today alone does not make the era unknown.
*Error*: unreadable sidecar or invalid snapshot data.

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

**Data and source.** `rule_assertion` (category, typed scope/value,
effective interval, recorded/accepted, `corrects`/`supersedes`, rule format,
interpreter stamp, evidence references, stored status). Show superseded,
in effect, outside interval and conflicting as derived audit states, not
stored statuses. Use `boundary_evidence` and the tariff report label for an
affected revision; do not show internal interval evidence verbatim.
Equal-authority conflicting values make the resolved value `unknown`.

**Sections.** Filterable list; rule detail rendered as labelled fields
(scope as a definition list, value as typed rows); supersession/correction
chain; evidence references (ids and kinds, not raw payloads); approval panel.

**Approval panel.** Shows the validated rule id and explicit command, e.g.
`modeltally tariff approve --rule <ULID> --sidecar <path> --db <path>`.
`--dry-run` is supported; optional `--as-of <ISO>` sets the acceptance
time, not the rule's effective date or the view's filter. With no override,
the CLI uses now. Approval is available only for a valid
`imported_unverified` rule without an active approval; the CLI rechecks and
appends a new active assertion. The GUI has no Run button.

**States.** *Empty*: no rules. *Partial*: unknown predicate, conflicting
rules, missing evidence → labelled. *Stale*: flag stale evidence sources
using their own freshness policy; supersession and effective dates are
separate, and an older evidence timestamp alone does not invalidate a rule.
*Error*: malformed supported rule data → invalid and no approval command;
an unsupported format yields only safe metadata and an unknown value.

**Permissions.** Read; approval is a separate server command.

**Where.** Standalone web app. The pill cannot show it.

**Navigation.** `#/rules?status=imported_unverified`, `#/rules/:id`; link to
the affected model card and to a fact's tariff report when a revision is known.

**Accessibility.** Use a definition list with stable ordering and a table
with a textual diff summary. Copy controls name the command template.

### F4. Plan, windows and limits

**Purpose.** Explain the subscription, its episodes, the windows and caps,
the denominators behind quota share, and era comparisons.

**Data and source.** `plan`, `plan_version` (price per month in its native
money kind, kind `subscription`/`free_period`, effective interval, tier,
windows JSON, denominators JSON), `residual_window`, `go_monthly_usage`,
and the `compare` era view (own share, labelled counterfactual share, list
USD equivalent, era price, devices included).

**Sections.** Plan card and episodes (`[from, to)`); use the fact's stamped
episode first, then resolve at message time if unstamped. Show unattributed
gaps; never assign them to an expired episode. Windows table: key, kind,
length or calendar basis, anchor and cap as a share of monthly allowance.
Use `windowPace` for computed percent of cap used and reset countdown on a
real or explicitly labelled derived grid. Show its constant-pace exhaustion
estimate only for a bounded window with sufficient attributable usage and
complete coverage; not a historical trend or an account-wide prediction.
Denominators follow the core: episode override, then the fact's Go catalog
snapshot for the selected tier (label an assumed tier in the absence of an
episode). Era comparison labels every counterfactual and excludes it from
quota totals. No balance source today. The
subscription card names provider, tier and episode; account scope is an
  opaque source scope, never an account name, and an owner label appears
  only for a locally declared association.

**States.** *Empty*: no recorded plan → use `derived_from_provider_resetsAt`
only with a stored usable reset, labeling any assumed grid inputs; otherwise
show `all_history_no_plan` for computed aggregation, with no reset or pace.
*Partial*: missing denominator means unknown share for that model; no
provider observation means no observed usage, even when computed usage is
available. *Stale*: show residual observation age and omit expired live
countdowns; plan effectiveness follows its interval. *Error*: invalid
windows JSON marks the affected window block invalid; do not turn it into
an empty plan or silently substitute an assumed grid.

**Permissions.** Read; `plan set` is a server command with authority.

**Where.** Standalone web app; the pill menu shows the compact windows.

**Navigation.** `/plan`; links to each episode's facts in `/spend`, to
`/status` for residual observations.

**Accessibility.** Timeline as an ordered list with dates in text; tables
with captions; "estimated" always a word, not a color.

### F5. Data status and audit

**Purpose.** Decide whether the numbers can be trusted and what is missing.

**Data and source.**

- Source: OpenCode DB presence and schema-gate result, with a generic
  source label; refer to the launch configuration for path details.
- Sidecar: layout marker (current), file size, `integrity_check`
  and `foreign_key_check` summaries, device id (opaque). Diagnostics are
  read-only and bounded; show "not checked" if unavailable or not run,
  never a fabricated pass or raw SQLite output.
- Installations and subscriptions: this installation's device fingerprint
  (short form, full id copyable), its local label or "no local label",
  subscriptions with provider/tier and opaque account scope, and a table of
  devices seen in the data (fingerprint, local label, origin where
  attributable, counts of revisions/facts/outcomes/launches, first and
  last recorded activity). Owner labels are local declarations. Do not
  associate observations to subscriptions merely by `account_scope`.
- Catalog: snapshots with source kind, fetched/last seen, stored counts,
  trusted/archived (trust marker from `meta`, not exported), stale flags.
- Ingest: last state update, last full resync, cursor, watermark, and
  allowlisted change flags. There is no complete run history.
- Observations/interpretations: timeline with kind, status, completeness,
  HTTP status, inventory/prices/attributes completeness; payload availability
  and retention expiry, never contents.
- Retention: payload max size, TTL/budget/expiry, raw-data days,
  committed observer marker cap. Distinguish missing, evicted and never
  retained bytes only where the stored state can support the distinction.
- Launches: run id, anchor/source, refresh status, heartbeat, closed or not,
  covered/uncovered.
- Generations: `normgen-*` and `pricegen-*` stamps with row counts. They are
  provenance, not "updates".
- Counts: revisions, selected priced/partial/unpriced records by provider,
  and pricing attempts separately. Describe the populations; attempts and
  immutable fact rows are not counts of distinct calls.

**States.** *Empty*: fresh sidecar → tables exist, zero rows, with hints;
missing `device_id` → "Installation not initialized", without creating one.
*Partial*: an observation `partial`/`unavailable`, a missing payload, an
interpretation incomplete. *Stale*: catalog stale by age; archived/trusted
is a separate status. *Error*: missing sidecar, unsupported layout, schema
gate failure, integrity or foreign-key failure, source missing. A missing
or incompatible source can leave the sidecar's stored data readable.

**Permissions.** Read-only. `backup --out <file>` and `delete-all --confirm`
are CLI commands; the latter requires the existing explicit flag. No
backup file or delete action is available in the GUI.

**Where.** Standalone web app.

**Navigation.** `#/status?section=…` for source, sidecar, identity, catalog,
ingest, observations (including residuals), retention, launches and
generations. Archived snapshot cards name `catalog trust --snapshot <id>`
as a separate CLI action.

**Accessibility.** Status table with text in every cell; long ids in
`<code>` that wraps; copy buttons; no auto-refresh that moves focus.

### F6. Export and import

**Purpose.** Show exactly what a transfer envelope contains, preview an
export, and read an import report, while keeping the actual operation in the
CLI.

**Data and source.** Existing export projection and envelope builder;
optionally an envelope file and a saved CLI success report explicitly
selected by the operator at launch on the server. These read-only inputs
are new forms plumbing. The browser never supplies a filesystem path,
uploads a file or receives envelope bytes or raw stdout/stderr. Link to
current archive/verification status in F5/F3; the CLI counts are not a
per-item trust report.

**Sections.** Export preview: build a candidate v3 envelope in memory from
one read snapshot. Show its device fingerprint, per-entity counts, cursor,
preview time and checksum. The checksum is for that candidate only; a
later CLI export can differ in time or data. The command template is
`modeltally export --out <file>` with the server's `--sidecar`/`--db`
placeholders. No download or file write.

Import preview: show the supplied envelope's allowlisted header and counts,
and verify supported version, shape and checksum without importing. This
does not validate conflicts against the sidecar or predict the result. Show
the `modeltally import --file <file>` template (there is no CLI dry-run).
For a supplied CLI success report, show source device, cursor, inserted
counts and any `_dropped_existing_snapshot` counts; do not infer missing
deduplication counts or tie the report to a preview solely by cursor or
device. Without a report, say "No import report supplied". Explain the
default archive and rule approval treatment (§1.5).

**States.** *Empty*: no transferable usage or facts → show actual counts
(an initialized sidecar still exports metadata); no supplied envelope or
report → name the missing input. *Partial*: report shows only the fields
actually known; list intentional redactions separately from incompleteness.
Without an initialized device id, counts can still be known but no
export candidate or checksum is available.
*Stale*: artifacts are point-in-time; label their time or show it unknown
and re-read to refresh the candidate, never imply that it matches a later
export. *Error*: unreadable or malformed artifact, bad checksum, unsupported
version or unsafe header timestamp are distinct. FK, timestamp and content
conflict failures from the actual import belong to the CLI; the preview
does not claim those checks passed.

**Permissions.** The GUI performs no file write and no import. Export and
import are server commands; import additionally has the trust warnings
above.

**Where.** Standalone web app.

**Navigation.** `/transfer`; links from `/status` and `/rules`.

**Accessibility.** Counts use a captioned table and a summary; checksum or
validation states have text, IDs wrap, and copy controls state what they copy.

---

## 4. Shared DTO contract

All endpoints and all view models use the same envelope and value rules.
The contract is versioned and dependency-free, in the spirit of
`packages/pill/src/contract.ts`.

### 4.1 Envelope

```ts
type Completeness = "known" | "partial" | "unknown";
type Freshness = "fresh" | "may_be_stale" | "stale" | "unknown" | "not_applicable";

interface ViewEnvelope<T> {
  readonly v: 1;
  readonly completeness: Completeness;
  readonly freshness: Freshness;
  readonly asOfMs: number;
  readonly generatedAtMs: number;
  readonly observedAtMs?: number;   // observation used by this summary, when uniform
  readonly staleAgeMs?: number;
  readonly ttlMs?: number;
  readonly hardStaleMs?: number;
  // Required on every view that aggregates device-scoped rows
  // (facts, outcomes, launches); configuration-only views omit it.
  readonly coverage?: {
    readonly scope: "selection" | "account";
    readonly devicesIncluded: readonly string[];
    readonly unattributed: boolean;
    readonly complete: boolean;
  };
  readonly notices: readonly Notice[];  // codes + severity + message key/params
  readonly provenance: Provenance;
  readonly data?: T;                    // required for known/partial; forbidden for unknown
  readonly unknown?: readonly UnknownDimension[]; // nonempty for partial/unknown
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

- Compose independent sections with the same envelope so an unknown price
  cannot hide a known host restriction. A `known` empty list is valid only
  after a successful scoped read. A `partial` result carries the usable
  projected fields plus nonempty missing dimensions (e.g. `rate`,
  `denominator`, `coverage`, `host_catalog`, `provider_window`); an `unknown`
  result omits `data` entirely. Missing fields are omitted, not encoded as
  zero, `false` or empty strings.
- Use closed error/notice/dimension codes and localized message keys. A
  failed whole read is `unknown` with a safe error (e.g. `sidecar_missing`,
  `unsupported_layout`, `busy`); an isolated failure belongs on its section
  and makes a containing result partial if other sections are usable.
  Staleness, absent inputs and source mismatch are distinct from I/O errors.
- Timestamps are safe integer UTC milliseconds. `asOfMs` is the view's
  reference time; `generatedAtMs` is when it was read. Label separate
  event/observed and record/accept times where applicable. Compute freshness
  from the relevant observation and source policy; never apply the newest
  timestamp to a mixed aggregate. Missing timestamp or policy gives
  `unknown`; immutable artifact metadata can be `not_applicable`. Stale
  data may still be a known historical observation, never known live quota.
- `coverage.complete` is relative to the named measurement scope.
  Account coverage is not proven by a device list, a plan episode, a
  matching `account_scope` string or the absence of an ingest error.
  Without independent coverage evidence v1 reconciliation is provisional.

### 4.2 Values

```ts
type ScaledInt = string; // /^(0|[1-9][0-9]*)$/ — never a JS number
type SignedScaledInt = string; // ScaledInt or /^-[1-9][0-9]*$/

type Amount =
  | { readonly unit: "subscription_USD_micros_per_month" | "balance_USD_micros" |
      "allowance_units" | "go_denominator_USD_micros"; readonly value: ScaledInt }
  | { readonly unit: "list_USD_micros_per_million"; readonly perUnit: TokenUnit;
      readonly value: ScaledInt }
  | { readonly unit: "exact_scaled_usd"; readonly value: ScaledInt };

interface Percent {
  readonly unit: "percent_scaled";
  readonly value: ScaledInt; // scale 1e6, 100% = "100000000"
}

interface PercentDelta {
  readonly unit: "percentage_points_scaled";
  readonly value: SignedScaledInt; // computed minus observed; same scale
}
```

Rules:

- Money and percentages are integer strings with an explicit unit. A form
  never receives a float for either.
- The native money kinds have distinct units. The Go denominator is a
  USD-micros equivalent for quota share, never spend or balance.
  `exact_scaled_usd` divides by 10^10 to give USD micros; display that
  conversion with the core's half-even rounding and keep the exact string
  copyable. List rates carry the exact `TokenUnit` from `domain/tokens.ts`.
  Allowance amounts belong to a specified plan; no implicit conversion or
  summing across plans. Derived quota share and list-USD equivalents keep
  their basis, never becoming stored spend.
- The server converts source percentage numbers (thresholds, caps,
  observations) to scaled strings using the respective core/source
  convention. Scope and meaning stay with the measure: used, remaining
  upper bound, cap, success rate or signed difference. Physical remaining
  bounds and thresholds are capped at 100%; computed use of a cap can
  exceed 100%. The browser only formats the projected values.

### 4.3 Provenance

```ts
interface Provenance {
  readonly sourceKinds?: readonly ("go" | "zen" | "modelsdev" | "host" |
    "gate" | "provider_usage" | "sidecar" | "local_config" |
    "transfer_preview" | "transfer_artifact")[];
  readonly snapshots?: readonly {
    readonly id: string;
    readonly sourceKind: "go" | "zen" | "modelsdev";
    readonly fetchedAtMs: number;
    readonly lastSeenAtMs?: number;
  }[];
  readonly planVersionIds?: readonly string[];
  readonly pricingBases?: readonly ("at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage")[];
  readonly priceGenerations?: readonly string[]; // pricegen-*
  readonly normGenerations?: readonly string[];  // normgen-*
  readonly ruleAssertionIds?: readonly string[];
  readonly factIds?: readonly string[];
  readonly devices?: readonly {
    readonly deviceId?: string; // absent when attribution is unknown
    readonly origin: "local" | "imported" | "mixed" | "unknown";
    readonly sourceDeviceId?: string; // when imported and known
  }[];
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly label?: { readonly date: string; readonly provenance: "official" | "event" | "launch" | "estimate"; readonly precision?: "date" };
}
```

Every displayed measure (including counts, rates, bounds and their dates)
has provenance. A measure may inherit its section's provenance only if it
applies in full; otherwise attach a measure-level `provenance` or a typed
reference to it. Aggregates carry the set of actual input stamps or link
to allowlisted input details, not a representative snapshot masquerading
as the only input. In mixed-time aggregates put observation/record/accept
times on the inputs rather than one arbitrary time on the total. Label
observed, computed and estimated values; keep core basis codes for
estimates and assumptions.

A view aggregating device-scoped rows sets both `coverage` and
`provenance.devices`, one entry per attributable installation, plus an
`unknown` entry without an id for unattributed contributions. Attribute a
fact through its revision and use explicit device columns where available.
A row with a different device from this sidecar is foreign/imported in
this view; preserve its original device id as `sourceDeviceId`. Do not
assign missing attribution or import lineage from the current device,
the transfer envelope's sender or an account label. A matching device id
establishes this installation, not that the individual row was never
re-imported. Use `mixed` only if evidence actually distinguishes both
origins for that device; otherwise do not infer a transport history.

### 4.4 Never known by accident

1. Absence is not zero. A missing rate, denominator, attribute or window is
   `unknown`, never a 0 or "free".
2. A partial sum is `knownSubtotal`, never `total`; the unknown dimensions
   are listed next to it.
3. Use `[lower, upper)` for Go observations known to be integer-floor
   readings, constrained to the physical `[0%, 100%]` range. Otherwise
   show the reported value at stored precision without inventing a floor
   interval. A stored scaled integer alone may not establish floor
   semantics. The indicator remaining value is an **upper bound**; the UI
   says "upper bound", not "exactly".
4. `host-limits` data is labelled as a display-only approximation and never
   presented as a gate decision.
5. A model outside the host catalog is shown as host-restricted before any
   ModelTally privacy or ranking information.
6. A snapshot that is untrusted/archived, or a rule that is
   `imported_unverified`, is never styled as active.
7. Fetch times locate snapshot eras. For a dated tariff boundary, let the
   resolver's evidence determine the date and provenance. Do not equate
   first observed with first effective or silently use a midpoint.
8. An unattributed plan gap is a gap. It is never assigned to the expired
   episode.
9. Counterfactuals are assumptions for comparison and never feed quota.
10. Generation stamps are shown as provenance, never as "migration
    available".
11. Display labels for an installation, subscription or owner are local
    declarations from config, separate from stored ids, provider/tier
    and plan episode data. An owner is never inferred from those fields.
12. Imported data is marked imported and keeps its source device id when
    present; missing attribution stays explicitly unknown. A restored backup
    is the same installation, not a second owner.

### 4.5 Redaction and permissions

- Project each response type from a field and value allowlist before
  serialization. Allow only the relevant provider/model/variant, validated
  structural task class, typed opaque ids, window/category/status/source
  codes, dates, typed measures and counts, transfer checksum/metadata,
  and explicitly configured short display labels marked local. Rules,
  priced lines, evidence and notice params have per-shape allowlists.
  Drop unexpected fields, invalid identifiers or unrecognized JSON shapes;
  include safe diagnostics instead of copying strings from exceptions.
- Never send prompt or response text, source session identifiers or
  titles, filesystem paths, raw JSON or payload bodies, reasons/reactions
  written as free text, credentials, cookies, HMAC data, auth headers or
  source URL query strings. Apply this also to command copy, links and
  diagnostics. Render labels as plain text; command strings come from fixed
  templates with validated ids and placeholders for private paths. Do not
  expose arbitrary filenames from imported metadata or server launch
  arguments.
- The v1 read API uses the `/api/v1` prefix with GET resources `quota`,
  `spend`, `models`, `models/:provider/:model`, `plan`, `rules`,
  `rules/:id`, `status`, and `transfer`. Lists can be queried by supported
  filter and bounded page; status and spend details use typed section/id
  selectors. Reject unknown or malformed selectors without echoing them.
  Missing entities are not-found, distinct from an empty collection;
  mismatched DTO major versions fail closed. No endpoint accepts a path,
  SQL, command/flags, or arbitrary export/import bytes.
- The API cannot run writes. Command templates direct the local operator
  to the CLI on the owning server, with explicit `--sidecar` and `--db`
  placeholders and existing command-specific checks.

---

## 5. Task statement

Deliver a read-only forms application with the DTO contract above:

1. Serve the nine routes in §2.3 for one sidecar, using read-only database
   access and the loopback transport in §2.2.
2. Reuse core contracts and helpers (`QuotaIndicatorState` for a passive
   feed when available, `computeHostRecommendations`, `buildTariffReport`,
   `reconcileWindows`, `windowPace`, `comparePlanEras`, the priced-facts,
   snapshot and export readers). Project them on the server without using
   a side-effecting RPC or command. No forms request fetches provider data,
   resolves keys, re-evaluates the gate or reprices stored facts.
3. Render every value through the §4 rules: strings for money/percent,
   explicit provenance, partial/unknown never known, no raw text/secrets.
4. Keep writes in the CLI: `tariff approve`, `catalog trust`, `plan set`,
   `import`, `export`, `backup`, `delete-all`. The GUI only displays
   command templates and preconditions.
5. Fail honestly: unsupported layout, missing sidecar or source, incomplete
   catalog and blind windows each produce their own state, not a generic
   spinner.

Non-goals: implementation in this issue; network-exposed or remote forms
in v1; migrations and legacy layouts; a second writer; enforcement
controls, model switching, editing OpenCode config, a task-class
classifier, a new burn-rate predictor, or charts that need uncollected
history. F4 only projects the existing labelled window pace estimate.

---

## 6. Acceptance criteria

Global:

- G1. Every DTO value of money or percent is a string with a unit; a test
  rejects `typeof value === "number"` for those fields.
- G2. Every partial response has nonempty `unknown` and no incomplete
  measure is named `total` (a fully known sample count may be).
  Every unknown response has a reason and no `data`; a successful empty
  list is distinguishable from either.
- G3. Each measure has explicit or applicable inherited provenance.
  Removing a required pricing snapshot makes a rate/share unknown, not
  zero; a stored exact cost can remain known with unavailable snapshot
  detail called out. Mixed aggregates do not claim one input's stamps.
- G4. DTOs, rendered pages and copied commands obey §4.5. A hostile
  fixture covers raw text, paths, credentials, source URL queries, nested
  JSON and unexpected identifiers/notice params, including error paths.
- G5. `host-limits` keeps its source and reason end to end; a renderer test
  asserts the approximation label.
- G6. When the relevant host catalog is supplied, a model outside it
  appears host-restricted even on an empty model card; ModelTally privacy
  never upgrades it. An unavailable catalog yields unreported.
- G7. Untrusted snapshots and unverified rules are never styled as active;
  an archived snapshot card says "archived".
- G8. Hard-stale or reset-expired windows never show a live remaining
  number. A passive indicator, if rendered, obeys the precedence in
  `pill-advisory-hint.md` and does not invent composer context.
- G9. The app binds to loopback only, rejects foreign Host/Origin and
  cannot trigger an outbound call, including through a recovery handler.
  A server switch in any host adapter cannot show late data from the old
  sidecar.
- G10. Unsupported database layout produces a clear error and no migration
  UI.
- G11. All routes are keyboard reachable, have one `h1`, landmark regions,
  visible focus, and pass WCAG 2.2 AA contrast; status is never color-only.
- G12. Read endpoints are GET only. Assert no write route exists and that
  reads cannot create/update a database, invoke commands or write files.
- G13. Every view that aggregates device-scoped rows carries `coverage` and
  `provenance.devices` with one entry per known contributing installation
  (unknown attribution is explicit); an attributable imported row keeps its
  original device id; account coverage is never inferred from a device
  list and local labels are marked separately from stored data.

Per form:

- F1: a partial fact shows `knownSubtotal` plus unknown dimensions and
  contributes no quota share. The reconciliation row shows a range only
  with floor evidence, and a ±2 pp verdict only for a comparable window
  with complete scope and share inputs; otherwise show a provisional or
  unavailable comparison. No live remainder after reset or hard staleness.
- F2: free/paid/unknown is evaluated at the as-of date from the snapshot in
  effect; missing privacy attributes are listed and the classifier's group is
  rendered with the applied level (`UNK` denied by default); an ambiguous
  alias is shown ambiguous.
- F3: only an eligible `imported_unverified` rule shows the approval
  command; approval appends one active assertion, and repeat approval is
  rejected. Equal-authority conflicts show `unknown`; unresolved or
  date-only boundaries preserve missing dates or date-only precision.
- F4: an unattributed gap stays a gap; a counterfactual share is labelled and
  excluded from quota totals; a missing denominator makes that model's share
  unknown. An all-history fallback does not show a countdown or pace.
- F5: every observation row shows completeness; payload contents are never
  rendered; retention expiry is shown as a date when recorded. The identity
  panel separates this installation from imported devices and marks local
  labels.
- F6: v3 preview shows fingerprint, counts, capture time and candidate
  checksum. The read-only verifier accepts a valid v2 or v3 artifact,
  refuses v4 and reports bad checksums without implying import success.
  A supplied report names the source device and reported counts; invoked
  separately, CLI import leaves new snapshots archived and newly imported
  active rules unverified.

---

## 7. Identity and deferred multi-installation exchange

Exchange between installations is deferred, but the identity model and the
few hooks that are expensive to add later are fixed now.

### 7.1 Three identity levels, never collapsed

1. **Installation** = one ModelTally identity (`meta.device_id`, an opaque
   ULID created with a timestamp and randomness). It is
   never derived from machine name, user name, MAC address or API key, and a
   backup restores it. A label such as "laptop" belongs to this level only.
2. **Subscription** = locally described by provider + tier + plan episode.
   That tuple describes terms and dates; it is not a globally unique
   subscription key or proof that two installations share an account.
   `residual_observation.account_scope` is an opaque source scope (today
   `opencode-go` on the CLI usage path), not an account identity. An owner
   can declare a subscription label locally without binding credentials.
3. **Owner** = a person or profile that owns one or more subscriptions. It is
   not a machine and not an account.

What exists today: level 1 explicitly, fragments of level 2 in `plan` /
`plan_version` / `account_scope`. An owner is absent from the data and is
never inferred from a device, a key or a catalog.

### 7.2 Lay in now

1. Keep `device_id` as the installation identity and `account_scope` as an
   opaque source scope. No owner or account table is added to the sidecar.
2. Fix a local-only `identity` config section (v1): installation labels
   keyed by `device_id`, and subscription/owner labels explicitly associated
   with a local plan and episode. An unmapped device or episode is unlabelled;
   this section lives in config, never in the sidecar or an export.
3. Require these DTO fields on every view that aggregates device-scoped
   rows: `provenance.devices` (per-device `origin` and, for imported data,
   `sourceDeviceId` when known) and `coverage`. Identifiers stay opaque
   strings; only the UI shortens them.
4. Labels never travel. Export carries the device id of the exporting
   sidecar in its envelope and may carry several original devices in
   rows. It already carries plan/version data and residual scopes, but
   no owner declarations or verified account identity.
5. Decide that any future exchange reuses the versioned envelope and the
   idempotent import, and never applies last-write-wins to immutable facts.

### 7.3 Deferred

Non-loopback listeners, authentication, TLS and sync; owner/account tables; a
global account registry; machine fingerprints; automatic trust of imported
data; a `device rotate` command; any new write command. A cloned sidecar
carries the same `device_id`, so a backup is restored rather than merged; the
rotate decision is the owner's.

These hooks avoid a storage change for the forms: `device_id` already
exists on revisions, sessions, user messages, outcomes and launches; facts
carry it through their revision and nullable rows can remain unattributed.
`account_scope` and `plan_version_id` keep scope and episode separate.
Version the local config, DTO and transfer envelope independently. Same-major
DTO consumers can ignore unknown optional fields for display without
passing them through; this does not relax the server's allowlist or change
the pill's stricter wire validator. Future sync or verified account identity
may require a separate design. The single-layout storage policy still
applies: no general migration or legacy-layout support.

Where it shows: F5 gets an "Installations and subscriptions" panel (device
fingerprint, local label or "no local label", this installation vs imported);
F1 shows coverage chips; F6 shows the envelope device fingerprint and the
import's `sourceDeviceId`. The HMAC secret and any API key are never shown.
