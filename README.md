# ModelTally

Model usage accounting and quota-aware model selection for OpenCode.

ModelTally records how local coding sessions actually spend model
allowances and money across providers (OpenCode Go subscription,
Console/Zen balance, BYOK API keys, other subscriptions, free and
local models), prices that usage from versioned catalog snapshots,
and turns the owner's own practice into per-task-class recommendations
for which model and variant to use next.

Status: phase-0 vertical slice implemented — domain money/token/
identity/plan types, storage port, OpenCode V2 schema-gated reader,
append-only ingest, catalog snapshots (Go/Zen/models.dev), pricing,
reconcile, plan windows/residual, entitlement eras (free period vs
paid subscription comparison via `compare`), versioned export
envelope and a CLI
(`doctor|ingest|catalog|price|plan|reconcile|report|compare|signals|sync|export|import|backup|delete-all|journal|outcome|recommend`).
Live `/usage` reconciliation needs a Go API key in
`MODELTALLY_GO_API_KEY`. No plugin or UI yet.

## Principles

- OpenCode's own database is a read-only source. ModelTally keeps a
  separate SQLite sidecar built from it. Derived data can be rebuilt
  from the source; historical snapshots, manual outcomes and residual
  observations are backed up and exported instead of being assumed
  disposable.
- Money is not one thing. Subscription price per month, Go allowance
  units, list prices per token and balance dollars are stored
  separately and never silently converted into each other.
- Prices are historical facts: every computed cost references the
  catalog snapshot, pricing generation (`pricegen-*`) and plan
  version in effect at message time. Recomputation appends new
  rows, never rewrites them. (The storage layout itself has exactly
  one current form — no schema versions or migrations.)
- Missing data stays visibly missing: unknown models, unknown prices
  and estimated (non-observed) subscription remainders are labelled
  as such instead of becoming zeroes.
- Recommendations are read-only by default. ModelTally does not write
  to the user's OpenCode configuration; applying a recommendation is
  an explicit owner action (a future plugin may assist, with consent).
- Quality profiles start small: external benchmarks are only priors;
  the owner's verified outcomes per task class are the main signal.
  Learning starts at 2 verified outcomes per key (shadow/advise
  first), with recency decay and a capped effective sample.

## Planned shape

- Core library (no OpenCode Plugin API imports): catalog snapshots,
  pricing engine, plan/window/residual model, decision journal.
- Adapters: OpenCode database reader, catalog fetchers, CLI.
  A plugin-facing adapter may come later for model switching.
- Fixed layout, pipeline and invariants: [docs/architecture.md](docs/architecture.md).

## Language and compatibility

- TypeScript for all product code: one language for the core, CLI
  and the future OpenCode plugin, so the plugin can import the core
  in-process instead of calling an external interpreter.
- Node 26 is pinned for development and CI (`engines`, `.nvmrc`).
  `node:sqlite` options (read-only, timeouts) are verified on
  Windows and Linux before coding against them.
- SQLite access sits behind a storage port; the domain never
  depends on a specific driver.
- Only OpenCode V2 APIs and schemas are supported; the reader
  fails explicitly on unknown schemas instead of returning zeroes.
- Python is welcome for ad-hoc analysis outside the product, but
  is not part of the shipped runtime.

## Known limitations (phase 0)

- A message with an unpriceable token kind (e.g. TTL-banded
  cache-write with no single rate) prices partially: known kinds
  are priced exactly, unknown kinds are listed explicitly, and the
  known sum never enters quota or totals as a message price (see
  `docs/research/partial-pricing.md`). Cache TTL split, batch flags,
  service tier and grounding charges are not recorded in the source
  database; interactive local messages are assumed non-batch /
  standard tier.
- Deleted source rows are revoked only on full-audit runs
  (`sync --full-audit` / identity resync); session reverts are not
  detected. Revoked rows stay in quota facts because the provider
  already billed them — revocation marks active-content divergence.
- Custom provider endpoints whose ID differs from the catalog key
  price as unknown until an explicit alias is configured
  (`providerAliases` in the config file).
- Automatic signals are failure-only in v1 (repeat request,
  rework marker, majority tool errors; auto_steps deferred pending
  calibration) and carry no task class yet; they can block
  `advise` but never enable it.
- Entitlement eras (free period vs paid): record episodes with
  `plan set --kind free_period --effective-from/--effective-to ...`;
  the pricing-time stamp wins, and reports resolve still-
  unattributed facts by timestamp+provider, so backdated episodes
  cover already-priced history. Facts priced before the first
  snapshot or outside every episode stay `unknown`.
- `raw_data` retention is unbounded (no rotation yet); back up the
  sidecar with `modeltally backup --out <file>` before experiments.

## License

MIT. See [LICENSE](LICENSE). Third-party components, if copied in
the future, keep their own notices; components without a license and
copyleft components are treated as specifications to reimplement,
not as code to copy.
