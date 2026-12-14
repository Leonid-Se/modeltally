# ModelTally

Model usage accounting and quota-aware model selection for OpenCode.

ModelTally records how local coding sessions actually spend model
allowances and money across providers (OpenCode Go subscription,
Console/Zen balance, BYOK API keys, other subscriptions, free and
local models), prices that usage from versioned catalog snapshots,
and turns the owner's own practice into per-task-class recommendations
for which model and variant to use next.

Status: design foundation. No runtime code yet.

## Principles

- OpenCode's own database is a read-only source. ModelTally keeps a
  separate, disposable SQLite sidecar built from it; the sidecar can
  always be rebuilt.
- Money is not one thing. Subscription price per month, Go allowance
  units, list prices per token and balance dollars are stored
  separately and never silently converted into each other.
- Prices are historical facts: every computed cost references the
  catalog snapshot, algorithm version and plan version in effect at
  message time. Recomputation appends new rows, never rewrites them.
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

## License

MIT. See [LICENSE](LICENSE). Third-party components, if copied in
the future, keep their own notices; components without a license and
copyleft components are treated as specifications to reimplement,
not as code to copy.
