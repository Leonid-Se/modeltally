# Architecture

Design foundation, recorded 2026-12-14; phase-0 vertical slice
implemented afterwards (see README status). This document fixes the
decisions that are expensive to retrofit.

## Repository layout

```
src/
  domain/       money, identity, tokens, plans — pure types, no I/O
  core/         use-cases: ingest, price, reconcile, recommend
  adapters/
    opencode-db/  read-only reader for OpenCode V2 schema, schema-gate
    catalog/      Go / Zen / models.dev snapshots and diffs
    config/       configuration and pricing overrides
    fs/           path resolution (single pure function)
    sidecar/      SQLite storage (single current layout, no migrations)
  cli/          command line entry point
  index.ts      public API of the core
packages/
  opencode-plugin/   OpenCode server plugin for the Go quota gate
tests/
  unit/         domain rules (pure domain code; fixture-backed tests
                may read through adapters)
  integration/  generated SQLite databases (WAL, live writer, paths)
  fixtures/     code-generated schemas; truncated catalog JSON only
  helpers/
docs/
  architecture.md  this file
  research/        cleaned audits with sources and dates
config/modeltally.example.jsonc
scripts/*.mjs      Node scripts only, no bash
.github/workflows/ci.yml
```

Runtime data stays outside the repository: the sidecar database
(and the catalog snapshots stored inside it) defaults to the
standard user data directory — `~/.local/share/modeltally/` on
every OS, or `$XDG_DATA_HOME/modeltally/` when set, overridable
with `MODELTALLY_DATA_DIR` / `MODELTALLY_DB` / `--sidecar` / config.
A repo-local `./.data/modeltally.db` is used only when explicitly
pointed at. Only truncated catalog fixtures are
committed.

## Runtime pipeline

`discover -> snapshot -> ingest -> normalize -> price -> reconcile
-> plan/pace -> report/recommend`

1. **Discover** — resolve the OpenCode database path with one pure
   function and print the chosen source. Priority: explicit
   ModelTally setting, `opencode db path`, `OPENCODE_DB`, XDG data
   home, `~/.local/share`, Windows local-app-data candidates. The
   source database is never created if missing.
2. **Snapshot** — fetch Go, Zen and models.dev catalogs into
   timestamped snapshots with hashes; diff against the previous
   snapshot; stale snapshots are flagged, work continues offline.
3. **Ingest** — read the source in one transaction, record a source
   fingerprint (schema, file identity, header counters,
   `data_version`); append-only raw revisions, rowid cursor with
   tail recheck, full resync when the fingerprint changes.
4. **Normalize** — one OpenCode V2 token-shape adapter applied to
   all providers, with a norm version; provider differences live in
   pricing policy.
   Canonical token counts live in a child table
   `token_count(message_id, kind, count, unit)` so text, image,
   audio, PDF and tool-output kinds with different units
   (tokens, seconds, items) are representable from day one.
   Raw values and raw timestamps are stored as reported, with the
   parser version; nothing is clamped or converted silently.
5. **Price** — the newest snapshot of the billing source fetched
   no later than the message; if that snapshot no longer lists the
   model, the price is unknown (older same-source snapshots are not
   consulted).
   Cost rows are immutable and keyed by fact revision, norm
   version, algorithm version, snapshot and pricing basis
   (`plan_version_id` is provenance only, not part of cost identity).
   Anything before the first snapshot, or with unknown token
   semantics, is "price unknown", never zero. A message with some
   priceable and some unpriceable token kinds (e.g. TTL-banded
   cache-write) prices partially under the partial-capable
   generation: known lines are stored exactly, unknown kinds are
   listed on the row, and the known sum never enters quota or
   totals (see `docs/research/partial-pricing.md`).
6. **Reconcile** — compare against provider usage (`/usage` for Go)
   at account scope, with a coverage indicator naming which
   devices' data are included. Cost and quota share are separate
   concepts: stored cost stays in its native unit, and quota
   percentage is a derived view using the plan version effective
   for the window (or an explicitly labelled retroactive view).
7. **Plan/pace** — plans are entities from day one (price per
   month, period anchor, windows, covered models) with versions.
   Windows are a generic interval model (length, anchor, cap) in
   UTC; the UI shows percent and steps/minutes to reset. Residual
   is `observed | estimated | unknown` and is never used as
   observed when it is not.
8. **Report/recommend** — reports first. Decision events record
   what was shown, the reaction, the source (manual/automatic)
   and the reason; outcomes come from automatic signals plus an
   optional manual mark. Learning starts at 2 verified outcomes
   per key (shadow/advise only), recency decay, capped sample.
   Automatic signals v1 are negative-evidence only (repeat
   request, rework marker, majority tool errors; steps deferred
   pending calibration) computed from HMAC-only user-message
   features and final-state tool parts — raw user text never
   enters the sidecar, and a manual mark supersedes automatic
   outcomes for the same message. Automatic signals carry no task
   class yet: obtaining one (classifier or another source) is a
   later owner decision. Until then untagged automatic outcomes
   are surfaced as a separate per-(provider, model, variant)
   aggregate (failures, successes and total are counted; computed
   regardless of the task-class filter; empty under
   --manual-only). Without a task-class filter, untagged outcomes
   (manual and automatic) also form the ordinary untagged group
   in the ranked groups; the ranking rule alone can mark it
   advise, subject to the privacy eligibility rule below. With a
   filter, untagged outcomes are absent from the groups while the
   aggregate remains. By themselves untagged automatic outcomes do
   not create per-class advise groups; the aggregate is diagnostic,
   not an advise result.

Exports are versioned envelopes (schema version, device id,
cursor, timestamp, checksum) with idempotent import and
de-duplication on merge; long-lived entities carry global ULIDs,
rowid stays an internal key. Dry-run mode previews ingest and
signals changes without writing (`sync --dry-run` previews only
its ingest step: it skips catalog fetch, pricing and signals,
then proceeds to reconciliation). `price` itself has no dry-run
protection and may write — never treat it as a preview.

### Price calculation (exact arithmetic and dated rules)

Inputs to `priceMessage`: canonical counts per `(kind, unit)`, message time
`T`, provider and model, catalog snapshots and active dated rule assertions.
`runPricing` separately selects the plan version effective at `T` and stamps
its id on the cost fact for attribution and later denominator/quota views; it
is not a rate input.

1. **Snapshot.** Newest snapshot of the billing source with
   `fetchedAtMs <= T` (equal fetch times resolve by higher snapshot id).
   `latest` mode selects the newest snapshot of that source even when it is
   later than `T`, and the result is marked retroactive only in that case.
   `fallback_latest` tries the billing source first and other sources only
   when the model is absent there; only a cross-source result has basis
   `fallback_assumption`. If a model is absent from a source's newest
   eligible snapshot, older snapshots of that source are not consulted: in
   pinned mode this yields unknown, while `fallback_latest` may still resolve
   the model from another source.
2. **Context.** `contextTokens` sums only `unit === "tokens"` counts for the
   kinds in the provider's context-tier definition (default
   `input+cache_read+cache_write`).
3. **Catalog factor.** Date rules supersede by start time; two date rules
   with the same start and different factors are unknown rather than
   ordered arbitrarily. UTC day/hour rules multiply. The product is rounded
   once, half-up, at ×10,000. Provider policy may disable catalog time
   multipliers. Unsupported or unrepresentable conditions make the price
   unknown; numeric factors are rounded to that scale.
4. **Dated rules.** Bounded, data-only AST with optional provider/model/
   source scope and optional `[from, to)` bounds (start inclusive, end
   exclusive) and a three-valued predicate. After supersession and
   predicate resolution, explicit multiplier assertions must agree:
   differing factors conflict, equal factors resolve to one applied factor,
   and rate-only assertions are neutral. The resolved factor is composed
   once with the catalog factor (same half-up ×10,000). An unknown
   predicate or conflicting rules are unknown. Rate overrides supply exact
   per-million rates for `(kind, unit, tier)`.
5. **Rate choice.** For one `(kind, unit)`, catalog rates with
   `unit === "tokens"` and applicable rate overrides form one tier ladder:
   the highest `tierMinContextTokens <= contextTokens` wins; on equal tier
   the explicit override wins; two overrides on the same tier with
   different rates are unknown. A less specific override never replaces a
   more specific catalog tier. Catalog rates of other units are kept but
   not priced; an explicit override can price them. No applicable rate
   means an unknown line. The reasoning→output fallback runs only when no
   applicable reasoning rate or override exists and provider policy
   enables `reasoningUsesOutputRate`.
6. **Exact value.** `rateUsdMicrosPerMillionTokens * count * factorScaled`
   is the integer `exactScaledUsd` numerator per line; no division happens
   there. Converting it to USD micros divides by 10^10 and rounds half-even
   at presentation. The total is the exact bigint sum.
7. **Result.** `full` only when every positive count is priced; zero-usage
   messages are recorded as full `no_usage` facts (even without a
   snapshot). `partial` keeps known lines and lists unknown `(kind, unit)`
   dimensions (the known sum is never a total and never enters quota);
   `unknown` means no price.
8. **Provenance.** A line records the selected rate, its tier, the applied
   factor, the rate kind and the selected optional tariff-rule ids
   (multiplier and rate separately); it does not record every applicable
   assertion. Snapshot, pricing basis and plan version are fact-level
   provenance. `reasoningStatus` is recorded when reasoning uses the output
   fallback.
9. **Immutability.** Active full facts in the run's accepted pricing basis
   are skipped by default. A strict run can add an `at_time` fact alongside a
   prior estimate. Recomputing a same-basis fact requires `reprice`; if the
   result differs, it appends a superseding fact rather than rewriting the
   old one.

Worked example for `input/tokens`, context 250k: catalog tier 0 = $1/M,
tier 200k = $2/M, override tier 0 = $1.5/M. The ladder picks $2/M; the
tier-0 override cannot lower a more specific catalog tier. At context
1000 the 200k tier is not applicable, so catalog tier 0 and the override
tie at tier 0 and the override wins.

### Plugin product surface

The ModelTally plugin's declared surface is observation: the composer pill
(remaining bounds per window, reset date and time, threshold tone, advisory
hint) and the read-only `modeltally_status` tool. The hint's strategy design
is in `docs/research/pill-advisory-hint.md`. Enforcement (`warn`/
`block`), observer collection and recommend/outcome learning are
experimental and off by default; `warn`/`block` require
`experimentalEnforcement: true` and otherwise resolve to `observe` with
`forcedObserve` in status. The §4.4 activation stop-point remains open.

### Entitlement eras: free period vs paid subscription

Comparing limit consumption between a free period (the owner's
subscription trial/promo) and the paid subscription — for OpenCode
Go and, by the same structures, other providers — needs these
structures, all of which now exist. (This is the subscription-side
free; the catalog-side free launch of a model itself is the next
section.)

- **Episode** = a plan version with `kind`
  (`subscription` | `free_period`), an inclusive/exclusive interval
  `[effectiveFromMs, effectiveToMs)` (`effectiveToMs` absent =
  open-ended), price per month in its native money kind (0 for free
  periods), `tierKey`, and window specs (caps). Episodes are
  recorded with `plan set --kind/--effective-from/--effective-to`
  (backdatable: a trial that already happened can be recorded with
  its real bounds).
- **Per-fact attribution**: pricing stamps `plan_version_id` from
  the episode covering the message time. Facts in an unattributed
  gap (trial expired, paid not yet started) stay unattributed —
  never assigned to the expired episode. The stored stamp wins at
  report time; when it is absent (fact priced before any episode
  was recorded), reports resolve attribution from the fact's
  timestamp and provider, so a backdated episode recorded later
  still covers already-priced history without rewriting immutable
  cost rows.
- **Denominator resolution order** for quota share: the episode's
  operator-recorded per-model denominator
  (`--denominators model=USD,...`, for trial tiers the catalog does
  not publish) wins; otherwise the catalog snapshot denominator for
  the episode tier; otherwise the caller's fallback tier. Only
  Go-source facts carry quota denominators; Zen/BYOK compare by
  balance/list-USD spend instead, never by fabricated shares.
- **Free catalog eras**: snapshots capture per-era rates (0 for
  free models) and date-effective multipliers; snapshot selection
  by `fetched_at` keeps each era priced with its own terms.
- **Provider-observed era usage**: residual observations (structured
  windows + raw payload) exist only for eras during which
  sync/reconcile actually ran — historical provider percents are
  not reconstructible after the fact.
- **Comparison view**: `comparePlanEras` (CLI `compare`) groups
  priced facts per (provider, model, era) with the era's own-share,
  a labelled **counterfactual** share of the same facts under the
  opposite era's denominator, the list-USD equivalent, era
  price/month and devices included. Counterfactuals are explicit
  assumptions for comparison; they never feed quota totals.
  Fallback-priced facts never contribute to any share.

Known gaps in this area: an episode-total cap is expressed as a
fixed window whose length is the episode length (CLI `plan set`
defaults to the Go rolling/weekly/monthly shapes; caps and the
rolling/weekly lengths are flag-configurable).

### Model launch eras: free model vs paid model

A different "free" exists on the catalog side: a model is free for
everyone during its launch window (e.g. a "Free" variant at market
entry) and paid afterwards. That is a property of the model's
snapshot terms, not of the owner's subscription. Structures:

- **Catalog era per fact**: the snapshot that priced the fact
  (`snapshot_id` on the cost row, pinned by source). Era kind is
  resolved against that snapshot at fact time: all-zero rates (or
  a zero time factor) = `free`, any positive rate = `paid`,
  unresolvable = `unknown`. Two provenance refinements:
  `retroactive_estimate` facts (priced by the newest snapshot
  overall) classify by the snapshot in effect at the message's
  own timestamp, and `fallback_assumption` facts are `unknown`
  (another source's terms say nothing about this model's era).
  Era is a snapshot-level property: a model with some zero and
  some positive rates is `paid` even for facts that only spent
  the zero-rated kind. Era boundaries are snapshot fetch
  times — the true launch/end instants between fetches are
  unobserved and labelled as such (snapshot ids + fetched_at are
  carried on every row).
- **Token totals per era** are the consumption metric: a free
  era's quota share is structurally 0, so limits are compared by
  tokens per kind/unit (joined from `token_count` for exactly the
  revisions the facts view selected, guards included), fact counts
  and time spans.
- **Counterfactual spend**: free-era tokens priced at the latest
  paid snapshot's base rates (no time/date multipliers), labelled
  as an estimate. It never becomes stored spend. Actual spend in
  era rows counts at-time/priced facts only; retroactive and
  fallback estimates are reported in a separate estimated portion,
  never as actual spend of the era they are classified into.
- Coverage honesty: only priced facts enter model eras. Usage that
  priced `unknown` during a free era (e.g. a token kind the free
  snapshot did not publish) stays in the unpriced counts.

Known gap: a catalog date multiplier of ×0 ("free from this date
onward") is still dropped at normalization (`factor_scaled > 0` +
DB CHECK) — launch-free models today arrive as 0 base rates in
snapshots, or as a future ×2 expiry of a discount; both are
captured by snapshot eras. Supporting ×0 needs a layout change
for `peak_multiplier` (separate decision, with partial pricing).

## Раскладка против поколений расчёта (различение)

- **Раскладка хранения (layout) — одна, текущая.** У базы нет
  версий раскладки, миграций и legacy-совместимости;
  несовместимая база не мигрирует, а пересобирается из
  источника. Раскладка — всегда только текущая, пока владелец
  не скажет, что была другая установка.
- **Поколения расчётов (`pricegen-*`, `normgen-*`) — полезная
  вещь, это не раскладка.** Строка цены/нормы — неизменяемый
  исторический факт со штампом поколения, посчитавшего её.
  Разные тарифные системы и периоды провайдеров legitimately
  считаются разными поколениями; факт отображается системой
  своего периода, поколения можно сравнивать и сопоставлять
  между собой. Смена алгоритма не удаляет и не переписывает
  старые строки: новые строки пишутся рядом с новым штампом.
- **Env-имена — только `MODELTALLY_*`.** Двойная «Т»
  (`MODELTTALLY_*`) больше нигде не читается: установок не было,
  обратной совместимости не существует.
- **История коммитов — не источник эпох и не хранилище.**
  Эпохи тарифов живут в снимках каталогов и штампах строк
  самой базы, а не в датах коммитов кода.

## Invariants

- Four different "dollars" stay separate: subscription price per
  month, allowance units of a plan, list price per token, and
  balance dollars. Conversion between them exists only as a
  labelled assumption in derived views.
- Money arithmetic uses scaled integers (no floating point in cost
  computation); rounding to integer micros happens only when
  presenting totals. (Time-factor composition rounds the
  intermediate scaled factor itself.)
- Sidecar writes go through core use-cases (ingest, pricing, plans,
  signals, journal/outcome, import); a future plugin calls
  use-cases and never writes directly.
- Derived pricing/norm rows are immutable per generation in normal
  operation (`pricegen`/`normgen` stamps): opening a sidecar never
  deletes generations, and views display a fact under its own
  period's system (see «Раскладка против поколений расчёта» above).
  The owner-approved one-time dev-DB conversion described in
  `docs/research/generation-package.md` may convert/re-stamp known
  legacy formats only while preserving historical prices, tariffs,
  periods and provenance; it is not routine backfill or general
  compatibility.
- The core has no OpenCode Plugin API imports; adapters and the
  plugin depend on the core, not the reverse.
- Recommendations never write the user's OpenCode configuration;
  applying one is an explicit owner action.
- Privacy is a managed model attribute (training use, retention,
  region): hard-deny per task class is configurable by the owner
  like any other attribute, and is a core eligibility rule — a
  model denied for a task class must not be presented as a
  candidate or an advise result for that class. Catalog snapshots
  carry training/ZDR/limited-region flags only where the
  Go/OpenAI-style normalizer finds a model's `go` block (currently
  Go); models.dev and other sources may omit them. The eligibility
  seam reads the snapshot attributes and applies the owner's
  per-class deny policy; it does not re-fetch or reinterpret the
  catalog facts, and it treats a missing attribute as
  unknown/denied by default, never as permission, unless the owner
  explicitly sets that group's level otherwise (retention is the
  boolean ZDR flag today; "region" is the boolean limited-region
  flag, surfaced on groups but not yet an eligibility selector, and
  per-task-class policy keys do not exist yet — layers are
  default/groups only). An untagged
  group has no task class to evaluate against: it must not advise
  unless an explicit owner privacy setting (a per-group level or
  the default) provides the applicable rules (missing attributes
  remain unknown/denied). The untagged
  aggregate remains diagnostic and is not an advise result. The
  local database may hold session titles and paths; exports and
  fixtures are sanitized.
- Host restrictions come first; ModelTally never duplicates them.
  OpenCode already restricts which models a recommendation may
  even consider, at several levels (owner decision, 2026-12-16):
  workspace Privacy settings in the Console (owner/admin toggles
  for training endpoints — paid and free separately — and for
  regions incl. Global/China placement; defaults block
  training-on-data paid endpoints and limit regions to Europe &
  US), per-user app settings (per-model enable/disable plus the
  same training/region toggles), `OPENCODE_DISABLE_FREE_MODELS`
  and the enterprise free-tier policy (paid-only catalogs),
  `provider.use` policies (whole providers denied; managed/
  Console policy outranks project config), and per-model
  `disabled: true`. ModelTally eligibility applies only within
  the host-allowed set: sources are the OpenCode docs — Go
  restricted models and Go privacy tables
  (https://opencode.ai/docs/console/go/), Models incl. free
  models and availability rules (https://opencode.ai/docs/models/),
  Policies (https://opencode.ai/docs/policies/), Enterprise
  free-model blocking (https://opencode.ai/docs/enterprise/), and
  config locations/precedence (https://opencode.ai/docs/config/).
  Recommend inputs carry that host-allowed set only when the caller has
  it (owner decision 18.12.2026): the plugin reads the host's own model
  catalog (`ctx.model.list`); the CLI accepts an explicit
  `--host-models provider/model,...` list. Models the host does not list
  are moved to `deniedGroups` with `hostRestriction:
  "not_in_host_catalog"`. Without such an input no `hostAllowed` claim
  is emitted and host eligibility stays unreported; it is never inferred
  from a price catalog or alias. The owner's explicit UNK policy still
  applies, and applying any recommendation is manual.
  Evidence checked in the installed 2.6.1 SDK: `ctx.model.list` is
  `ModelApi.list` (`@opencode/plugin/dist/promise/model.d.ts`), backed by
  `GET /api/model` (`@opencode/protocol/dist/groups/model.js`). The
  endpoint describes a snapshot of available models but explicitly
  permits a snapshot from before plugin settlement; it does not specify
  whether account, workspace and enterprise policy are all enforced in
  that list. `ctx.provider` exposes source definitions, including inactive
  providers (`promise/provider.d.ts`), not an allowlist. The GUI
  `Models.List` describes the host catalog, not authorization
  (`gui-experimental/opencode.d.ts`); the TUI location collection is
  optional cached data (`dist/tui/context.d.ts`). Config includes
  `provider.use` policies (`@opencode/schema/dist/config.d.ts`), but
  independently reconstructing the host's effective policy would be
  guessing. `ctx.permission.assert` may prompt and requires session
  context, so it is not a read-only list API. The standalone CLI also
  has no selected host connection or session. These declarations do not
  prove that the host has no other authoritative source; a settled
  policy-aware contract and a shared connection remain unverified.
- Privacy groups (owner decision, 2026-12-16) classify each model
  by two axes — retention and training use — with our own short
  labels (not industry terms; ZDR alone covers retention only):
  `ZDR+` (retained 0 days, does not train), `ZDR<n>` (retained
  n days, does not train; needs a retention-days attribute the
  catalogs do not carry yet — today only the boolean exists, so
  `ZDR<n>`/`ZDR30` config keys are accepted and reserved but
  currently inert),
  `ZDR-` (retained, does not train, period unknown), `TRN`
  (trains on request data; retention as the provider states,
  e.g. "Not ZDR" contributor tiers), `UNK` (attributes unknown;
  the model.dev/Zen majority today). Region placement stays a
  separate attribute already gated upstream by the host. The
  owner configures, per group, whether models may be advised,
  only shown, or denied — scoped global default → project/
  workspace → session (session scope deferred in v1: the CLI
  reads its config-file layer, the plugin its host-resolved
  options layer; neither re-implements host config discovery),
  with task class as an additional dimension once a classifier
  exists; unset settings fall back to the policy of the most
  numerous explicitly configured group (the host restrictions above
  remain the hard backstop a conservative user sets there, not
  here). Built-in levels when nothing is configured: `ZDR+`
  advise, `ZDR<n>`/`ZDR-` shadow, `TRN`/`UNK` deny; inference
  from the most numerous explicitly configured group may only
  tighten past these (so `UNK` stays denied unless set
  explicitly). Denied groups are returned separately from the
  ranked groups, with their ranking status preserved. Today
  advise ranks only models from the owner's own
  used history; recommending never-used models is a separate
  candidate mechanism (catalog/price/prior inputs), designed
  later — the two must not be conflated. Price is orthogonal to
  grouping: a model's zero-price state is a dated snapshot fact
  (free under its provider subscription at snapshot time; a model
  free today may be paid tomorrow), always evaluated as of the
  snapshot/fact date, never as current-state truth.

## Platforms, tests, release

- Development happens on the owner's Windows machine; CI runs a
  Windows+Ubuntu matrix on one pinned Node LTS (26) from the
  first code commit. Linux support is guarded by CI, not yet a
  support promise. A nightly schema-check workflow
  (`.github/workflows/schema-nightly.yml`) diffs the latest
  OpenCode database schema against the pinned snapshot. The plugin
  pins the supported host version and reports version drift as inert.
- Domain code is pure (no filesystem or network; an import lint
  rule restricts `src/domain` imports); unit tests may still read
  fixture files through adapters. Integration tests build
  temporary databases in code, including WAL, a live writer,
  paths with spaces or non-ASCII names, repeated ingest
  idempotence and clock-skew fixtures.
- Releases are manual and installer-free for the first
  versions: a dry-run script verifies version/tag
  agreement, a clean install, package contents and a smoke
  test before tagging. Installation for the owner (assisted by
  an AI) is: place the plugin package, add one config entry,
  run `doctor`.

## Effort guidance for coding sessions

For Muse Ember 1.1 in OpenCode, set the effort explicitly:
"Default" means `max` for this model family, which spends
2-3x more reasoning tokens than lower levels for no proven
quality gain on scoped, test-driven steps.

- **Start at Medium** for phase-0 coding. It has headroom for
  subtle invariants without the latency/token cost of max,
  and it avoids switching levels between routine steps.
  Low is fine for purely mechanical work (scaffolding,
  documentation, test parametrization).
- **Raise to High for one step** (then return to Medium)
  approximately at these points:
  - first implementation of money/pricing arithmetic and of
    the quota-share view (silent errors are most expensive);
  - ingest cursor, tail-recheck and source-fingerprint logic
    if Medium fails the relevant tests twice;
  - reconcile discrepancies against provider usage that stay
    unexplained after Medium, or account-coverage logic;
  - schema-gate or rebuild behaviour after an OpenCode
    schema change.
  Write the failing test first, then raise the level for
  that step. Two consecutive failed iterations at Medium are
  the general trigger; a green run returns to Medium.
- Xhigh/Max are not used on the routine phase-0 loop.

## Review gates with other models

External reviews use two critic models only (Savant and Beam)
and happen at gates, not per commit. Terra was consulted once
for the whole-project review and is reused only with a fresh
owner permission.

1. **After the skeleton** (money/token types, storage port,
   schema-gate reader, first fixtures): Savant reviews the
   contracts before ingest and pricing grow on top of them.
2. **After the vertical slice** (pricing reconciles with
   provider usage within about 2 percentage points on 2-3
   models): independent review of pricing/reconcile code and
   tests (Savant), plus Beam's simple-path check whether the
   report already beats a hand-written script.
3. **Before expansion**: new providers (Zen/BYOK token
   normalization with golden fixtures) and before the plugin /
   switching layer (enforce modes, cache guard). These are
   the expensive-to-revert decisions and get both critics.

Inside the product, probing new models follows the same
discipline: when a catalog snapshot diff shows a new or changed
model, candidates enter shadow runs on the owner's fixed tasks;
with at least 2 verified outcomes they may advise, and enforce
only much later after confirmed advice without overrides.
