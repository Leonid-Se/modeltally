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
    sidecar/      SQLite migrations and repositories
  cli/          command line entry point
  index.ts      public API of the core
packages/
  opencode-plugin/   added when the plugin implementation appears
tests/
  unit/         domain rules, no filesystem or network in the domain
  integration/  generated SQLite databases (WAL, live writer, paths)
  golden/       per-provider token vectors + pinned catalogs -> prices
  fixtures/     code-generated schemas; truncated catalog JSON only
  helpers/
docs/
  architecture.md  this file
  adr/             short decision records
  research/        cleaned audits with sources and dates
config/modeltally.example.jsonc
scripts/*.mjs      Node scripts only, no bash
.github/workflows/ci.yml
```

Runtime data stays outside the repository: a sidecar database and
catalog snapshots under `.data/` in development (gitignored) and in
platform data directories in production. Only truncated catalog
fixtures for golden tests are committed.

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
4. **Normalize** — per-provider token adapters with a norm version.
   Canonical token counts live in a child table
   `token_count(message_id, kind, count, unit)` so text, image,
   audio, PDF and tool-output kinds with different units
   (tokens, seconds, items) are representable from day one.
   Raw values and raw timestamps are stored as reported, with the
   parser version; nothing is clamped or converted silently.
5. **Price** — the last snapshot fetched no later than the message.
   Cost rows are immutable and keyed by fact revision, norm
   version, algorithm version, snapshot and plan version.
   Anything before the first snapshot, or with unknown token
   semantics, is "price unknown", never zero.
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

Exports are versioned envelopes (schema version, device id,
cursor, timestamp, checksum) with idempotent import and
de-duplication on merge; long-lived entities carry global ULIDs,
rowid stays an internal key. A dry-run mode previews ingest and
pricing changes without writing.

## Invariants

- Four different "dollars" stay separate: subscription price per
  month, allowance units of a plan, list price per token, and
  balance dollars. Conversion between them exists only as a
  labelled assumption in derived views.
- Money arithmetic uses scaled integers (no floating point);
  rounding happens only when presenting totals.
- The only writer of the sidecar database is ingest; a future
  plugin calls use-cases and never writes directly.
- The core has no OpenCode Plugin API imports; adapters and the
  plugin depend on the core, not the reverse.
- Recommendations never write the user's OpenCode configuration;
  applying one is an explicit owner action.
- Privacy is a managed model attribute (training use, retention,
  region): hard-deny per task class is configurable like any
  other attribute. The local database may hold session titles and
  paths; exports and fixtures are sanitized.

## Platforms, tests, release

- Development happens on the owner's Windows machine; CI runs a
  Windows+Ubuntu matrix on one pinned Node LTS (26) from the
  first code commit. Linux support is guarded by CI, not yet a
  support promise. A nightly job diffs the latest OpenCode
  schema and Plugin API surface against pinned snapshots.
- Domain unit/golden tests touch no filesystem or network
  (enforced by an import lint rule); integration tests build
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
