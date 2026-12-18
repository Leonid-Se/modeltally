# Partial pricing — design (session 2) + implementation (session 3)

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Status: IMPLEMENTED. Design written against HEAD `011a53a`; Savant gate
**APPROVE WITH CHANGES** (nine findings incorporated: §4.1 stamp-keyed
strict parsing, §5.1 basis-primary composite rank at both selection
stages, §7.1 discriminated `ShareFact`, §9 disjoint report buckets and
breakdown precedence, §10 semantic `lines_json` import compare and
token-partition validation); owner decisions Q1–Q7 resolved per the
recommendations in §13 (current layout unchanged, basis-primary
selection, envelope v3). Implemented generation stamp:
`pricegen-policy2-partial1`. No schema change was made.
Terminology follows
`AGENTS.md`: storage layout is the single current one (`SIDECAR_LAYOUT =
"current"`, no migrations); `pricegen-*` / `normgen-*` are calculation
generation stamps inside rows, not schema versions.

## TL;DR recommendation

1. **Storage: no schema change.** A partial result is a `msg_cost` row of
   the new price generation whose existing `lines_json` gains
   `completeness: "partial"`, the known `lines`, and an explicit
   `unknownLines` list (kind, unit, count, reason per unpriceable token
   kind). `exact_scaled_usd` on such a row is the sum of the known lines
   only — never a message total. This fits the current layout because
   `lines_json` is already free-form TEXT and `pricing_basis` already
   carries the provenance axis orthogonally. Anything needing a new
   column/table is a layout decision for the owner (question Q1), not a
   silent additive repair.
2. **Price generation bump is mandatory.** Partial-capable behaviour is a
   new `PRICE_GENERATION` stamp. Old-generation rows stay untouched and
   are read as full (the only thing they could ever be). Within the new
   generation a partial row is a *retryable* row, not a terminal priced
   row: it must not stop a later snapshot that can price the missing
   kind from writing a full row.
3. **Quota: partial sums never enter.** Partial facts are excluded from
   quota share, windows, pace and estimated residual exactly as
   `fallback_assumption` facts are today — and additionally counted and
   labelled, because their exclusion now becomes visible rather than
   hiding inside "unpriced".
4. **No Franken-prices.** Known lines come from the one pinned
   snapshot/model the current algorithm selects. Partial pricing never
   borrows a missing kind's rate from another snapshot, source or tier
   to "complete" a message.
5. **Unknown is listed, per row and per aggregate.** Every partial fact
   carries its unknown token kinds with counts; every aggregate that
   shows money also shows partial-fact counts, partial-known sums
   (separately labelled, never added to totals) and unknown-token
   totals per (kind, unit).

## 1. Problem and current behaviour

`priceMessage` (`src/core/pricing.ts`) iterates the positive token
counts, prices each line, and on the first kind with no applicable rate
returns `{status: "unknown", reason: "unknown_token_semantics"}`
discarding every line priced so far. `runPricing`
(`src/core/pricing-run.ts`) then stores only a `pricing_attempt` row.
Consequences today (known limitation №1):

- A message whose `cache_write` has no single rate (TTL-banded write
  prices are dropped by catalog normalization,
  `src/adapters/catalog/normalize.ts`) is entirely unknown even when
  input/output/cache_read price exactly.
- The known portion is recomputed but never recorded, so reports cannot
  show "we know $X of this message; cache_write (N tokens) is unknown".
- The unpriced reason (`unknown_token_semantics`) does not say *which*
  kind was missing.

Cases that must *not* become partial (no snapshot/model to price from):
`before_first_snapshot`, `unknown_model` (including a model removed
from the newest pinned snapshot — older snapshots are not consulted),
and norm-error revisions (no trusted token counts at all;
`runPricing` already short-circuits those to an attempt).

## 2. Principles

- **Partial is never full.** Not in totals, not in quota, not in era
  "actual spend", not in counterfactuals, not after rounding. The type
  system should enforce this where practical (discriminated fact type,
  §7), with runtime guards in the SQL/JSON readers as backstop.
- **Unknown is explicit, never zero.** A partial row is only produced
  when at least one line is genuinely known. "All kinds unknown" stays
  `unknown` (attempt), so a known-sum of 0 can never read as "free".
  A legitimately zero known sum (known lines priced at a 0 rate in a
  free era) is still partial, identified by its non-empty known lines,
  not by the sum.
- **Generations are immutable facts.** Opening a sidecar never deletes
  or rewrites price rows. A bump appends new-generation rows next to
  old ones; views filter/select by stamp.
- **Layout is one and current.** This design adds no tables, columns,
  indexes or CHECK constraints. If review concludes JSON-in-`lines_json`
  is insufficient (SQL-side aggregation, performance), that is an owner
  layout decision with rebuild-from-source consequences — recorded as
  Q1, not implemented by stealth.
- **Four dollars stay separate; rounding stays at presentation.**
  Partial-known sums use the same exact scaled-integer USD of the
  known lines, rounded only when a bucket is presented, and buckets
  are never pre-rounded then added (§12, I19).

## 3. Pricing result semantics

Proposed `PriceResult` (design sketch for session 3, not code):

| Case | Result | Stored as |
|---|---|---|
| No positive counts | `priced` full, basis `no_usage`, total 0 | `msg_cost`, `lines: []` (unchanged) |
| No eligible snapshot / model unresolvable in pinned source (fallback groups exhausted) | `unknown` (`before_first_snapshot` / `unknown_model`) | `pricing_attempt` (unchanged) |
| Model resolved; every positive kind priced | `priced` full | `msg_cost`, `completeness: "full"`, `unknownLines: []` |
| Model resolved; ≥1 kind priced, ≥1 not | **`partial`** | `msg_cost`, `completeness: "partial"`, known lines + `unknownLines` |
| Model resolved; 0 kinds priced, ≥1 positive | `unknown` (`unknown_token_semantics`, snapshot recorded) | `pricing_attempt` (unchanged) |
| Norm status `error` | `unknown` (pricing-run pre-check) | `pricing_attempt` (unchanged) |

A partial result carries: `snapshotId` (the chosen snapshot),
`pricingBasis` (`at_time` / `retroactive_estimate` /
`fallback_assumption` — provenance, orthogonal to completeness),
`knownLines`, `unknownLines`, and `knownExactScaledUsd` = exact sum of
the known lines (same `rate × count × factorScaled` per line, no
division, as today).

### Unknown lines

One entry per unpriceable (kind, unit), aggregated by (kind, unit) —
counts of different units are never summed (existing token rule):

```json
{
  "kind": "cache_write",
  "unit": "tokens",
  "count": "12345",
  "reason": "unknown_token_semantics",
  "triedRateKind": null
}
```

- `reason` reuses `UnknownPriceReason` (`src/domain/money.ts`). In v1
  every partial unknown line has reason `unknown_token_semantics`:
  pricing-time absence of a rate is the only partial-producing cause.
  (Snapshot-resolution failures produce whole-message `unknown`, §3
  table, never partial lines.)
- `triedRateKind` is recorded only for `reasoning`: `"output"` when
  policy attempted the output-rate fallback and no output rate existed,
  `null` when policy forbids the fallback; unknown reasoning lines
  also carry `reasoningStatus` (contract in §3 below). For other kinds
  it is absent/`null` (the kind itself was tried). No TTL sub-reason is
  encoded: the snapshot stores no TTL bands, so pricing cannot
  distinguish "TTL-banded prices dropped at normalization" from
  "kind simply unpublished" — both are honestly "no rate in the pinned
  snapshot". The TTL explanation lives in docs (this file,
  `pricing-terms.md`), not in fabricated per-line provenance.
- Unknown-line counts must be > 0, (kind, unit) unique within the row,
  and disjoint from known lines' (kind, unit) pairs (§12, I2).

### Known lines gain rate provenance

Existing `PricedLine` fields stay; two optional fields are added in
JSON (absent in legacy rows ⇒ defaults below):

- `rateKind`: the kind whose rate was actually used. Equals `kind`
  except reasoning priced via the output fallback (`kind: "reasoning"`,
  `rateKind: "output"`). Absent in legacy rows ⇒ `rateKind = kind`.
- `reasoningStatus`: `"confirmed" | "assumed"`, copied from provider
  policy *at pricing time* (`src/core/policy.ts`). One contract for
  known and unknown reasoning lines (gate finding 8): it is present
  whenever `kind` is `reasoning` and the output-fallback path was
  evaluated — known line priced via output, or unknown reasoning
  line (with `triedRateKind` per §3/§8.3). Explicit published
  reasoning rates carry no status (catalog fact, not an assumption).
  Policy may be reclassified later; the row must remember what was
  assumed when it was computed.

## 4. Storage in the current layout

### 4.1 `msg_cost.lines_json` schema (v-next content, same column)

```json
{
  "retroactive": false,
  "completeness": "partial",
  "lines": [ /* known PricedLine[], bigint fields as decimal strings */ ],
  "unknownLines": [ /* §3, counts as decimal strings */ ]
}
```

Rules:

- New-generation full rows write `completeness: "full"` and
  `unknownLines: []` explicitly — never rely on absence.
- Absent `completeness`/`unknownLines` (all pre-partial generations,
  and rows with `lines_json = NULL` inserted by tests/imports of old
  envelopes) reads as full with no unknowns. This is sound, not a
  guess: no pre-partial generation could write a partial row, because
  its algorithm aborted to `unknown` on the first unpriceable kind.
- **Strictness is keyed to the partial-capable generation, never
  applied to legacy rows** (gate finding 1). Today `listPricedFacts`
  does not read `lines_json` at all and import accepts arbitrary text
  there, so existing sidecars may hold non-current JSON shapes;
  making every non-null malformed `lines_json` a fatal read error
  would brick `report`/`doctor`/`compare` on legacy data. Rules:
  - Rows of the partial-capable generation (the running binary's
    `PRICE_GENERATION`) **must** carry valid `completeness` +
    `unknownLines`; malformed content (unparseable, wrong types,
    `partial` with empty `unknownLines`, `full` with non-empty
    `unknownLines`, known-line sum ≠ `exact_scaled_usd`, overlapping
    known/unknown kind+unit, non-positive unknown counts) is an
    explicit error naming the revision — never a silent downgrade.
  - Rows of any generation carrying an explicit `completeness`
    field are strict wherever they appear (this keeps older
    partial-capable generations correctly interpreted after future
    bumps, when they are no longer "current").
  - Pre-partial generation rows without the field are **opaque**:
    `lines_json` is not parsed for facts or counters, the row is
    full regardless of its content. Legacy-shape validation, if ever
    wanted, is a counted warning — not a fatal read. Session 3 pins
    a legacy-payload fixture (including malformed legacy
    `lines_json`) proving reads still succeed.
  A pure parser (`parseCostLinesJson`) in the pricing core,
  unit-tested, is shared by the sidecar adapter and by import
  validation; it takes the row's generation stamp into account per
  the rules above. Token-partition validation (§10) lives at
  write/import time, not in the read parser: the read path stays
  structural and does not need per-revision token loads.
- `exact_scaled_usd` keeps its column and meaning *conditional on
  completeness*: full ⇒ message total; partial ⇒ known-lines sum.
  The in-memory fact type (§7) is responsible for never exposing the
  partial meaning under a total's name.
- `pricing_basis` values are unchanged (`at_time`,
  `retroactive_estimate`, `fallback_assumption`, `no_usage`); there is
  no `CHECK` on it today and none is added. Completeness is *not*
  encoded as a basis suffix (rejected, §4.3).
- The PK `(revision_id, norm_version, algo_version, snapshot_id,
  pricing_basis)` needs no change: a later full row for the same
  revision necessarily differs in snapshot and/or basis (a rate that
  was missing cannot appear under the identical snapshot+basis —
  pricing is deterministic on those inputs).

### 4.2 What this deliberately does not change

`SCHEMA` in `src/adapters/sidecar/sidecar.ts` is byte-identical:
no new table (`msg_cost_partial`, …), no new column
(`completeness`), no migration, no additive repair on open.
`deleteAllData` table order, `exportTables` table list and backup
(`VACUUM INTO`) are untouched. Compatibility on open is therefore
trivially preserved for every existing sidecar.

### 4.3 Alternatives considered and rejected (for the gate)

| Option | Why rejected as the v1 recommendation |
|---|---|
| New column `msg_cost.completeness` / new partial table | `CREATE TABLE IF NOT EXISTS` would not add a column to existing tables; a new table would be absent in read-only opens of existing sidecars until a create-open runs `SCHEMA`. Either way it is a layout change (rebuild-from-source per owner rule) or a disguised migration. Only if owner approves (Q1). |
| Encode partiality in `pricing_basis` suffix (e.g. `at_time+partial`) | Makes SQL counting easy but creates two encodings that must agree with `lines_json.unknownLines`; basis-equality checks across `reconcile.ts`/CLI (`=== "retroactive_estimate"`, `=== "fallback_assumption"`) would silently miss suffixed values. JSON is authoritative; counts are computed in JS (§9). |
| Store partial sums only in `pricing_attempt` | No amount/lines columns exist there; stuffing JSON into `reason` corrupts the reason enum and doctor reason grouping. |
| Mix per-kind rates across snapshots/sources to complete a message | Franken-price: lines from different tariff eras/sources summed as one fact. Violates snapshot pinning, the core honesty rule of the pricing engine. |
| Count partial-known sums in quota as a lower bound | Provider billed the unknown kinds too; a known-only share is not a quota share. Task requirement: partial sums do not enter quota (they behave like today's fallback estimates: excluded, counted, labelled). |
| Demote assumed reasoning→output to an unknown line | Reopens an accepted decision (Zen/BYOK `assumed` by output rate, `policy.ts`). Would flip large volumes of currently-full Zen facts to partial. Preserve behaviour; add per-line provenance instead (§8.3). Requires owner word to revisit (Q5). |

## 5. Generations: `pricegen-*` / `normgen-*`

- **Bump `PRICE_GENERATION`** (exact string is session 3's choice, e.g.
  `pricegen-policy2-partial1` — a *generation* stamp, not a layout
  version). Rationale: same stamp + new semantics would let old rows
  be mistaken for new ones and would break repricing skip logic.
  `NORM_GENERATION` does **not** bump: token-count semantics are
  unchanged; unknown lines are derived from the same norm counts.
- **Retry semantics within the new generation (critical).** A partial
  row is retryable, like today's unknown attempts and unlike full
  rows. `pricedRevisionKeys` (the pricing-run skip set) must return
  revisions having a **full** row of an acceptable basis — partial
  rows do not skip. Consequences, all intended:
  - Re-running with no new snapshot re-attempts partials and writes
    nothing new (`INSERT OR IGNORE` on the PK; counted in
    `partialAlreadyPresent`, §9) — idempotent.
  - A new snapshot publishing the missing rate lets the next run write
    a **full** row alongside the partial one (different `snapshot_id`).
    The facts view then displays full when the full row's basis is
    equal or better (§5.1). Old partial row remains as immutable
    history of its generation moment.
  - Strict (`at_time`) runs supersede partial retroactive/fallback
    rows; fallback runs may attempt to complete a partial with a full
    cross-source row (basis `fallback_assumption`) — completeness is
    orthogonal to basis.
- **Old generations are never rewritten or deleted** on open, on
  reprice, or on doctor/report (existing invariant, unchanged).
  Repricing under the new stamp appends rows; `countUnpriced*`
  already filter by current stamp, so legacy full rows from a prior
  stamp simply stop counting as "current priced" — views that need
  history select by stamp explicitly.

### 5.1 Representative selection (`listPricedFacts`)

Current rule per revision: per generation pick best-basis row
(`at_time` > `retroactive_estimate` > other), then across generations
filter to representatives at the best basis rank and pick the
earliest generation among them (latest if retroactive-only). The
gate (findings 3–4) requires the extension to be specified at **both**
stages, and reverses this document's first draft: **basis stays
primary, completeness is secondary** — the existing quality
semantics are preserved bit-for-bit on full-only datasets, provenance
is never outranked by completeness, and completeness decides only
between rows of equal basis quality.

Specification (composite key `(basisRank, completenessRank)`):

1. *Per-generation representative:* sort by `basisRank` asc, then
   `completenessRank` asc (full < partial), then `priced_at` desc,
   `cost_rowid` desc (existing tie-breaks unchanged).
2. *Cross-generation filter:* `bestBasis = min(basisRank)` over
   representatives; candidates are representatives with
   `basisRank === bestBasis` only. (Adding completeness merely to
   the final sort comparator would let a partial `at_time` slip
   through this filter past a full `retroactive_estimate` —
   gate finding 3.)
3. *Candidate sort:* `completenessRank` asc first, then the existing
   generation preference (earliest `firstPricedAt`, except
   retroactive-only where latest wins), then existing tie-breaks.

Worked consequences:

- Partial `at_time` beats full `retroactive_estimate` and full
  `fallback_assumption` in the default view. In particular a
  cross-source fallback full row never outranks an exact at-time
  partial from the billing source (gate finding 4): the fallback
  estimate is stored and counted by doctor, but the default view
  shows the at-time known sum labelled partial with its unknowns —
  provenance over completeness. (Owner confirms under Q2.)
- Within one basis, full beats partial at both stages (§5 retry
  upgrade path: a same-generation full row of the same basis
  displaces the partial; a full row of a *worse* basis does not
  displace an at-time partial in the default view, though doctor's
  current-generation full bucket still counts it — the same
  view-vs-storage distinction the basis system already has.)
- Full-only datasets select exactly as today (all
  `completenessRank` equal) — regression-safe by construction.
- Two partials (e.g. `at_time` strict and `fallback_assumption`):
  basis rank decides; the known-sum shown is that row's, labelled
  partial with its own unknown list. Never merge the two rows'
  known/unknown lines.

### 5.2 Explicit generation selection and comparison

`--algo-version/--norm-version` filtering (CLI `generationFilter`)
already restricts `listPricedFacts` to one generation. Under partial
pricing a filtered view may legitimately return partial facts;
report/compare must handle them per §7 and must label counts, so a
side-by-side comparison of generation A (all full) vs generation B
(some partial) never presents B's known-only sums as totals.
Generation comparison is between *labelled* generations — full totals
compared with full totals, partial-known sums reported in their own
bucket with unknown kinds named.

- **18.12.2026: `pricegen-policy3-rules1`.** Датированные правила
  получили точные `rateOverrides` (включая non-token единицы), поэтому
  факты этого поколения могут отличаться от `pricegen-policy2-partial1`
  при непустом наборе активных правил. Штампы `msg_cost` и
  `pricing_attempt` в dev DB переведены разовой конвертацией
  (backup → проверка копии → dev DB) только при пустом наборе активных
  правил, поэтому исторические суммы не изменились. Это смена
  поколения расчёта, не layout-версия и не общий migration path.

## 6. Quota, pace, residual, reconcile

Settled requirement: **partial sums do not enter quota** — same
treatment as `fallback_assumption` estimates today.

- `factQuotaShareScaled` / `shareWithDenominator`
  (`src/core/reconcile.ts`): completeness `partial` ⇒ `undefined`
  share, checked before/alongside the existing fallback guard. This
  automatically excludes partials from `computedModelShares`,
  `totalComputedShare`, window percents (`windowPercentFromMonthlyShare`),
  `windowPace` points, and both era counterfactuals.
- `countExcludedFromQuota` keeps counting them as excluded; era rows
  additionally split out `quotaFactsExcludedPartial` (§7) so the
  exclusion is attributable, not buried.
- **Residual:** `residualEstimated` is fed only by full-fact shares
  (unchanged plumbing). The "no priced facts available" suppression
  in the report CLI must be redefined in full-only terms: suppress
  estimated residual and warn when there are **no full facts**
  contributing share while partial and/or unpriced revisions exist
  (§9). A window with full facts *plus* partials keeps its estimated
  residual, but the pricing summary must state that partial facts in
  the window were excluded from the computed share (computed share
  therefore understates true consumption by an unknown amount — the
  same honesty caveat unpriced revisions already carry today).
- **Reconcile verdicts:** device-coverage `provisional` logic is
  unchanged in v1. Partial exclusion can make computed-vs-provider
  drift look worse; surfaced counts explain it. Whether partial
  presence should force `provisional` like incomplete device coverage
  is gate question Q4 — recommendation: no, keep the existing
  coverage semantics; add the label in `pricingSummary` text.

## 7. Facts, aggregates and display

### 7.1 Fact type (session 3 target shape)

`PricedFact` (`src/core/ports.ts`) becomes a discriminated union so
that summing code cannot accept a partial by accident:

```ts
type PricedFact =
  | { completeness: "full";    exactScaledUsd: bigint; unknownLines: readonly [] }
  | { completeness: "partial"; knownExactScaledUsd: bigint;
      unknownLines: readonly UnknownTokenLine[] /* non-empty */ }
// shared: revision/device/message, provider/model, timestampMs,
// snapshotId?, pricingBasis, algoVersion, normVersion, planVersionId?
```

`ShareFact` (`reconcile.ts`, the structural subset consumers actually
sum) must be discriminated **the same way** (gate finding 2):
`{completeness: "full"; exactScaledUsd}` vs
`{completeness: "partial"; knownExactScaledUsd; unknownLines}`.
Putting a partial known sum into the existing required
`exactScaledUsd` field and relying on a quota-only guard would still
let `comparePlanEras`/`compareModelEras` add it into list totals and
actual/estimated spend. Session 3 therefore narrows before every
sum: quota functions accept the union and return `undefined` for
partial; total-summing loops (`exactTotal`, `exactEstimated`,
`exactActual`, list-by-provider) accumulate the full variant only
and route partials to the partial buckets (§7.2). `EraFact` /
`ModelEraFact` extend the union accordingly. Absent `completeness`
in synthetic/test `ShareFact` literals (pre-discriminated code)
⇒ treated as full for literal compatibility; stored-data facts
from the adapter always carry the field.

### 7.2 Aggregate rules

Every money aggregate in `report` / `compare` splits into:

- **full totals** (existing fields, full facts only — meaning
  unchanged for full-only datasets),
- **`partialKnown*` fields** (known-lines sums of partial facts,
  rounded at presentation from the exact sum),
- **unknown token totals**: per (kind, unit) summed counts across the
  partial facts in scope, plus the partial fact count. Counts are
  bigint-exact and unit-segregated; a helper
  `summarizeUnknownLines(facts)` in the pricing/reconcile core
  produces `{kind, unit, count, facts}` rows deterministically
  sorted.

Concrete surfaces:

| Surface | Full-only behaviour preserved | Partial addition |
|---|---|---|
| Report `listUsdByProvider` | `usdMicrosRounded` = full sum; `pricedFacts` = full facts; `freePricedFacts` ⊆ full | `partialPricedFacts`, `partialKnownUsdMicrosRounded`, `unknownTokens[]` per provider |
| Report `pricingSummary` | existing fields | `partialRevisions` (current-gen headline, §9), monthly-window `partialFacts`, `partialKnownUsdMicrosRounded`, `unknownTokens[]`; basis counts stay basis-only |
| `comparePlanEras` rows | `listUsdMicrosRounded`, estimated portion, `quotaSharePercentScaled` from full facts only | `partialFacts`, `partialKnownListUsdMicrosRounded`, `unknownTokens[]`, `quotaFactsExcludedPartial`; counterfactual excludes partials (counted in its `factsExcluded`) |
| `compareModelEras` rows | `actualListUsdMicrosRounded` (at-time full), `estimatedListUsdMicrosRounded` (retro/fallback full), token totals (all facts — partial facts' tokens are real consumption and stay) | `partialActualListUsdMicrosRounded` (at-time partial known), `partialEstimatedListUsdMicrosRounded` (retro/fallback partial known), `unknownTokens[]`; free-era counterfactual counts a partial `priceMessage` result as excluded, never adds its known sum |
| Per-fact consumers (future plugin/report detail) | full fact renders as today | partial fact renders known sum + explicit unknown list; UI string must say partial (session 3 tests pin output shape, not prose) |

Era classification notes: a partial fact's model era still comes from
its snapshot (snapshot-level property, existing rule); a
`fallback_assumption` partial is era `unknown` like its full sibling.
Plan-era attribution (stamp wins, else timestamp+provider) is
unchanged; partial rows get the same `plan_version_id` stamp at
pricing time as full rows (provenance for a later full upgrade is
recomputed then, not inherited).

## 8. Interactions with catalog/policy semantics

### 8.1 TTL-banded cache-write (the motivating case)

Go/Zen TTL-object write prices yield no `cache_write` rate at
normalization; models.dev may publish a single `cache_write` number.
Aggregated OpenCode counts have no TTL split, so any positive
`cache_write` against a TTL-banded (or unpublished) snapshot model
becomes an unknown line `{kind: "cache_write", reason:
"unknown_token_semantics"}` while input/output/cache_read price
normally. No band is guessed, no neighbouring band borrowed.

### 8.2 Context tiers use all counts

Tier selection (`contextTokensOf`, `input+cache_read+cache_write`
definition) is computed from **all** positive counts, including kinds
that turn out unpriceable — context size is a token fact independent
of priceability, exactly as today. A known line's chosen tier may
therefore depend on an unknown kind's count; this is documented, not
hidden, and the unknown line's count is stored so the choice is
auditable. An uninterpretable tier bound still clears all rates for
the model at normalization ⇒ zero known lines ⇒ whole-message
`unknown`, never partial at base rates.

### 8.3 Reasoning: confirmed vs assumed

| Situation | Treatment |
|---|---|
| Explicit reasoning rate in snapshot | Known line, `rateKind: "reasoning"`, no status (catalog fact). |
| No reasoning rate; policy `reasoningUsesOutputRate` (confirmed: anthropic/openai/google/opencode-go; assumed: zen, default BYOK) and output rate exists | Known line, `rateKind: "output"`, `reasoningStatus` copied from policy at pricing time. Completeness can still be full. Quota unaffected (no denominators outside Go; Go is confirmed). Provider-level `reasoningPolicyStatus` in report output stays. |
| No reasoning rate; policy forbids fallback, or no output rate either | Unknown line `{kind: "reasoning", triedRateKind: "output" \| null, reasoningStatus}`. The message can be partial on exactly this line. |
| Output kind itself unpriceable but explicit reasoning rate exists | Reasoning known, output unknown — partial; lines are independent. |

### 8.4 Other dimensions

- **Units/modalities:** unknown lines for `image/audio/pdf/...` work
  identically per (kind, unit); counts never cross units.
- **Time/date multipliers:** the model's factor applies to known
  lines as today; unknown lines carry no factor and no money. (The
  separate ×0 date-multiplier limitation is out of scope; partial
  pricing neither needs nor fixes it.)
- **Fallback (`fallback_latest`):** snapshot-group selection is
  unchanged — first resolving group wins, then partial is computed
  *within that one model*. Own-source resolution stays labelled
  `at_time`, cross-source `fallback_assumption`, each × full/partial.
- **Zero-priced known lines:** rate 0 ⇒ known line with exact 0.
  All-known ⇒ full free fact (unchanged). Mixed with an unknown kind
  ⇒ partial with `knownExactScaledUsd = 0n` — displayed as
  "$0 known + unknown kinds", never as a free *message*.

## 9. Doctor counters and pricing-run report

Definitions (current generation = current `PRICE_GENERATION` +
`NORM_GENERATION`, as existing counters already filter):

| Counter | Definition (disjoint buckets) |
|---|---|
| `pricedRevisions` (doctor, existing name) | Revisions with ≥1 **full** current-gen `msg_cost` row. Meaning preserved: "priced as totals". |
| `unpricedRevisions` (existing name) | Revisions with **no full** current-gen row = partial-only + never/failed. Headline invariant `pricedRevisions + unpricedRevisions = revisions` preserved. |
| `partialRevisions` (new) | Subset of unpriced: ≥1 partial current-gen row and no full current-gen row. Never overlaps `pricedRevisions`. |
| `unknownRevisions` (new, optional derivation) | `unpricedRevisions − partialRevisions`. |

Scopes must not be conflated (existing asymmetry, kept explicit):
headline *Revisions counters count **all** revisions (as
`countUnpricedRevisions` does — no latest-per-message filter);
`*ByProvider` breakdowns count the **latest revision per message**
(as `countUnpricedByProvider` does). New
`partialByProvider` follows the by-provider scope at **provider
level** (one row per provider, revisions counted once), carrying
`unknownTokens[]` totals and — when the revision also has
`pricing_attempt` rows — those attempt reasons as a sub-field.

**Breakdown precedence per latest revision (gate finding 9):**
full current-gen row > partial current-gen row > attempt/no-row.
A revision with both a partial row and a later unknown attempt
lands in the partial bucket (attempt reasons retained as the
sub-field above), never double-counted in `unpricedByProvider`;
attempt rows stay stored for audit. `unpricedByProvider` scope is
redefined to true unknowns (neither full nor partial latest
revision). At revision level the by-provider buckets are disjoint:
`unpricedByProvider` counts + `partialByProvider` counts = latest
revisions without a full current-gen row. (Token-total rows inside
`unknownTokens[]` may of course repeat a provider; revision counts
may not.)

Implementation consequence of JSON-authoritative storage: the
SQL-only `NOT EXISTS (SELECT 1 FROM msg_cost …)` counters cannot
distinguish full from partial. Session 3 implements the current-gen
classification by scanning current-gen `msg_cost` rows and parsing
`lines_json` in the adapter (same in-memory pattern
`listPricedFacts` already uses over all rows; ~30k rows is the
working scale). `countCostRows(tx, "priced")` is redefined as
**full rows only** — this matters beyond doctor:
`sync` uses `countCostRows("priced") === 0` to decide retroactive
bootstrap pricing; counting partial rows there would suppress
bootstrap for an all-partial history. Add `countCostRows(tx,
"partial")`. `generationBreakdown` gains per-(algo, norm)
`fullRows`/`partialRows` (existing `rows` = all `msg_cost` rows
kept; `revisions` kept, plus partial revision count).

`PricingRunReport` buckets are **disjoint** (gate finding 5): each
revision the run attempts lands in exactly one of `priced` (new
**full** rows only — the existing field name keeps its meaning, it
must not also count partial inserts), `partial` (new partial rows),
`partialAlreadyPresent` (retry of a partial whose PK already
exists; deterministic re-pricing, nothing written),
`unknown` (attempt rows), or `skippedAlreadyPriced` (full-row skip
set hit, existing semantics; the legacy norm-error duplicate path
keeps its current skipped++ behaviour). Plus
`partialUnknownByKind` (`"kind:unit"` → revision count; a revision
with two unknown kinds counts in both — labelled as such, this is a
kind histogram, not a revision bucket). `plansPriced` counts full
rows only. Session 3 pins the disjointness, including a
five-partial run reporting `priced: 0, partial: 5` and an unchanged
rerun reporting `partialAlreadyPresent: 5, partial: 0`. CLI `price`
prints the report object unchanged — new fields flow through.

## 10. Export / import / backup

- **Backup** (`VACUUM INTO`): byte copy, no change.
- **Export**: `msg_cost` rows export via `SELECT *` already,
  including `lines_json`; partial rows travel with no table-list
  change. **Envelope version bumps 2 → 3**: new code always writes
  v3 and accepts v2 (full-only payloads — v2 cannot contain partial
  semantics) and v3. Rationale: an old binary verifies
  `schemaVersion === 2` and would otherwise ingest a partial row and
  present its known sum as a full total (old `listPricedFacts`
  ignores `lines_json`). Failing closed on version is the only
  protection available across downgrades; there is no guarantee for
  an old binary opening a *database* containing new-generation
  partial rows — same caveat as any previous generation-semantics
  bump, recorded here explicitly.
- **Import validation** (untrusted envelopes, existing strict
  posture): strictness follows §4.1 — rows of the importing
  binary's partial-capable generation must carry `completeness`;
  any row carrying the field is parser-validated (known-line sum
  equals `exact_scaled_usd`; completeness ⇔ unknownLines emptiness;
  counts positive decimal strings; valid kinds/units; no
  known/unknown overlap). Pre-partial legacy rows are imported
  opaquely, as today. Violations are explicit import errors, like
  generation-row conflicts today.
- **Token partition (gate finding 7):** for strict rows, known and
  unknown lines together must **partition** the revision's positive
  `token_count` rows under the row's norm version: every positive
  (kind, unit) appears exactly once across known ∪ unknown (per
  (kind, unit), summing multiple known lines if any) with equal
  count; zero-count token rows are ignored. An envelope that prices
  `input` and silently omits `output` is rejected — the unknown-line
  check alone would hide a real token kind. The check runs at
  import (envelopes are self-contained; `token_count` imports
  before `msg_cost`) and holds by construction for locally priced
  rows; the read path does not re-verify partition (§4.1).
- **Semantic conflict compare (gate finding 6):** the existing
  generation-table conflict check compares columns as raw strings,
  which would flag semantically identical `lines_json` with
  different key order/whitespace as a conflict. Inconsistent with
  the canonical-JSON compare already used for `plan_version` JSON
  columns, extend that treatment to `lines_json`: parse +
  stable-stringify on both sides when both parse (legacy opaque
  rows that do not parse fall back to raw-string compare). Writer
  side still emits deterministic JSON (stable key order,
  bigint-as-string); the compare must not *depend* on it.
- **Downgrade/legacy rows inside a new DB:** pre-partial generation
  rows (absent completeness) import and read as full, per §4.1.

## 11. Implementation map for session 3 (no code in this session)

| File | Change sketch |
|---|---|
| `src/core/pricing.ts` | `priceMessage` returns partial variant; unknown-line aggregation; `rateKind`/`reasoningStatus` on lines; `parseCostLinesJson` + `UnknownTokenLine` type; generation stamp bump |
| `src/core/pricing-run.ts` | Partial branch → `insertCostRow`; skip set = full-only; report fields (§9) |
| `src/core/ports.ts` | `PricedFact` union; `CostRowInput` unchanged shape (JSON content changes); new counter signatures (`countCostRows "partial"`, partial buckets, breakdown fields) |
| `src/adapters/sidecar/sidecar.ts` | **SCHEMA unchanged.** `listPricedFacts` selects+parses `lines_json`, completeness-aware representative ordering (§5.1); `pricedRevisionKeys` full-only; counters per §9 (JS scan); import validation per §10 |
| `src/core/reconcile.ts` | `ShareFact.completeness` guard; era rows split partial fields; `summarizeUnknownLines` (or pricing core) |
| `src/core/export.ts` | Envelope v3 write, v2+v3 accept |
| `src/cli/main.ts` | Doctor fields; report `pricingSummary`/`listUsdByProvider` split + full-only residual-suppression trigger; compare output passthrough of new fields |
| `tests/` | §12 invariants (unit: pricing/parser/quota; integration: storage/retry/doctor/import round-trip) |

`npm.cmd run verify` must be green; fixes in session 3 need
regression tests per project rules. Threshold changes are out of
scope (none exist here).

## 12. Invariant tests for the future implementation

Session 3 implements these; wording is the contract.

1. **Partial never shows as full.** A partial fact contributes to no
   total field (`listUsd`, quota share, actual/estimated spend,
   counterfactual) in any view; only `partialKnown*` fields carry
   its known sum. Type-level: total-summing functions do not accept
   the partial variant.
2. **Unknowns are explicit and consistent.** Every partial row/fact:
   `unknownLines` non-empty, counts > 0, (kind, unit) unique and
   disjoint from known lines; known lines exist (≥1).
3. **Known-sum integrity.** Σ known lines' `exactScaledUsd` =
   `knownExactScaledUsd` = stored `exact_scaled_usd` (partial); same
   equality for full totals. Poisoned JSON **in a partial-capable
   generation row** (sum mismatch, overlap, empty/non-empty
   completeness mismatch) errors loudly; the same payloads in
   pre-partial legacy rows are read opaquely as full and never
   throw (legacy fixture pinned).
4. **Quota untouched.** Adding partial facts (Go, `at_time`, valid
   denominator present) to a fact set changes no share, window
   percent, pace point or estimated residual; excluded-from-quota
   counts increase and split out the partial subset. A partial
   passed as a discriminated `ShareFact` contributes its known sum
   to **no** list-total loop either (era rows, list-by-provider).
5. **Generations never mix; composite rank at both stages.**
   Explicit generation filter returns only that generation's rows;
   legacy rows without completeness read as full. Selection:
   partial `at_time` beats full `retroactive_estimate` and full
   `fallback_assumption`; full beats partial within equal basis at
   per-generation *and* cross-generation stages; full-only datasets
   select exactly as before the change. Old rows are never modified
   by a new-generation run (row-for-row comparison).
6. **Retry upgrades partial → full.** Partial row, then a snapshot
   publishing the missing rate, then a rerun (same generation):
   full row written, facts view shows full, doctor partial bucket
   decrements. Rerun without new snapshots writes nothing.
7. **No Franken-price.** All known lines (and the snapshot id on the
   row) come from the single selected snapshot/model, including in
   fallback mode; a kind missing there stays unknown even if another
   snapshot prices it.
8. **All-unknown stays unknown.** Model resolved but zero known
   lines ⇒ attempt row, no partial row, no zero presented as price.
   Unknown model / before-first-snapshot ⇒ attempt, no partial.
9. **Doctor buckets are disjoint and complete.**
   `priced + unpriced = revisions`, `partial ⊆ unpriced`,
   `countCostRows("priced")` excludes partials (sync bootstrap
   trigger unaffected by partial-only history). By-provider
   precedence full > partial > attempt: a revision with a partial
   row and a later unknown attempt is counted once, in partial,
   with the attempt reason retained as sub-field. Pricing-run
   report buckets are disjoint (`priced` counts full inserts only;
   unchanged partial retries land in `partialAlreadyPresent`).
10. **Export/import round-trip.** Partial rows survive export→import
    (idempotent re-import), conflicts error explicitly, malformed
    strict `lines_json` payloads and non-partitioning envelopes
    (a positive token kind missing from known ∪ unknown) are
    rejected (§10), semantically equal `lines_json` with different
    key order does not conflict, v2 envelopes still import, v3
    envelopes are written by new code.
11. **Reasoning provenance.** Explicit rate ⇒ `rateKind: reasoning`,
    no `reasoningStatus`; output fallback (known) ⇒ `rateKind:
    output` + policy status snapshot (confirmed and assumed cases);
    missing ⇒ unknown reasoning line carrying `reasoningStatus` +
    correct `triedRateKind`, under both policy settings.
12. **TTL case.** Snapshot model without `cache_write` rate +
    positive cache_write + priced input/output ⇒ partial with
    exactly that one unknown line and exact known sum.
13. **Tier context includes unknown-kind counts** (§8.2): a known
    line above a tier threshold prices at the tier rate even when
    the counts pushing it over threshold belong to an unknown kind.
14. **Zero cases.** Zero-usage ⇒ full `no_usage` (unchanged);
    zero-rate known lines + unknown kind ⇒ partial with known sum
    0, not full-free.
15. **Norm error ⇒ attempt only**, no partial row, doctor unknown
    bucket (not partial).
16. **Era surfaces.** Plan-era quota/counterfactual exclude
    partials; model-era actual/estimated exclude partial known sums
    (they appear only in partial fields); token totals include
    partial facts' tokens; fallback partials classify era `unknown`.
17. **Fork/latest guards unchanged.** Partial facts obey the same
    fork-copy and latest-revision selection in `listPricedFacts`
    (doctor all-revision buckets remain the documented exception).
18. **Rounding discipline.** Partial-known micros are rounded once
    from the exact bucket sum at presentation; never
    rounded-then-added into any total.
19. **Units never cross-sum** in known lines or unknown totals.
20. **Idempotent pricing runs:** second identical run inserts zero
    rows and reports stable counters (partial included).

## 13. Open questions

For the owner / Savant gate. Recommendations above; implementation
(session 3) must not silently override a rejected recommendation —
deviation = stop and ask.

- **Q1 (layout):** Accept JSON-authoritative completeness in
  `lines_json` within the current layout (recommended), or require
  an explicit column/table — accepting a layout change and
  rebuild-from-source for existing sidecars? The design fits the
  current layout; SQL-side partial aggregation is the only known
  loss.
- **Q2 (selection):** Gate findings 3–4 reversed the first draft.
  Current recommendation (§5.1): **basis primary, completeness
  secondary** — partial `at_time` beats full `fallback_assumption`/
  `retroactive_estimate`; a fallback full row never outranks an
  exact at-time partial. Owner to confirm; if default totals are
  valued over provenance, completeness-primary is the alternative
  (at the cost of hiding partials behind estimates in default
  aggregates).
- **Q3 (export envelope):** Bump to v3, accept v2+v3 on import
  (§10). Any consumer pinning envelope=2?
- **Q4 (reconcile provisional):** Keep device-coverage provisional
  semantics unchanged and only label partial exclusion (§6), or
  also mark windows provisional when partials are present?
  Recommendation: label only.
- **Q5 (reasoning assumed):** Preserve assumed reasoning→output as
  a known line with per-line provenance (§8.3), per the accepted
  policy decision — or demote assumed to unknown lines? Any change
  needs owner word; this design does not reopen it.
- **Q6 (all-unknown):** Zero known lines ⇒ whole-message `unknown`
  attempt, not a zero-sum partial (§3). Confirm.
- **Q7 (presentation):** Partial-known sums are shown as their own
  labelled bucket everywhere money appears (§7.2). Is there any
  surface where the owner wants partial-known *suppressed* entirely
  (counts only)? Default: shown, labelled.

## References

- `src/core/pricing.ts` — `priceMessage`, `pickRate`,
  `contextTokensOf`, `quotaSharePercentScaled`, `PricedLine`.
- `src/core/pricing-run.ts` — skip logic, attempt vs cost rows.
- `src/core/policy.ts` — reasoning confirmed/assumed registry.
- `src/core/catalog.ts`, `src/adapters/catalog/normalize.ts` —
  snapshot rates, TTL-object handling.
- `src/adapters/sidecar/sidecar.ts` — `SCHEMA` (`msg_cost`,
  `pricing_attempt`), `listPricedFacts`, counters, export/import.
- `src/core/reconcile.ts` — quota shares, `comparePlanEras`,
  `compareModelEras`.
- `src/cli/main.ts` — doctor, report/reconcile, compare, sync
  bootstrap trigger, residual suppression.
- `docs/research/pricing-terms.md`, `docs/research/tariff-evolution.md`
  — tariff heterogeneity background (TTL bands, reasoning billing).
- `docs/architecture.md` — layout-vs-generations distinction,
  entitlement/model era rules.
