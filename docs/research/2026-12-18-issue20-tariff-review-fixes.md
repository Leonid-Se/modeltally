# Issue #20 tariff phases ii–iv — review fixes and verification report

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Date: 2026-12-18. Scope: review of the dated-tariff-rules implementation in
`main` (`1e1eb61`) and the fixes applied afterwards. The known Phase iv
plugin-lifecycle blocker is intentionally left to the owner (see §4).

## 1. Review rounds

1. Terra (GPT-6.1 Terra, medium): full read-only review of phases ii–iv on `1e1eb61`.
2. Main agent: independent re-check of every finding against code and contracts.
3. Fix round 1 (main agent): all confirmed, tractable findings + regression tests.
4. Terra re-review of the working tree: five residual findings confirmed.
5. Fix round 2 (main agent): residual findings + regressions.
6. Sol (GPT-6.2 Sol, low): semantic/contract review of the complete logic.
7. Fix round 3 (Sol): confirmed findings + regressions + audit-basis update.
8. Previous-audit reconciliation: six earlier audit/review documents checked
   against current code (`2026-12-16-deep-audit-deepseek-v4.1-flash-updated.md`,
   `audit-improvements-log.md`, `2026-12-16-pr6-pr8-deepseek-review.md`,
   `2026-12-16-terra-pr10-privacy-basket1-review.md`, ops-ready deep audits
   of 2026-12-15/16).

## 2. Fixes applied in this change

### Pricing, facts and corrections

- Explicit `factor: 0` multipliers survive catalog normalization, pricing,
  `lines_json`, storage, export and import; positive factors that round to a
  scaled zero still never become a free rule. `parseCostLinesJson` accepts
  `factorScaled: 0`.
- Dated `rule_assertion` execution wired into pricing through the bounded
  `modeltally.tariff-rule.v1` multiplier contract (`src/core/tariff-rules.ts`):
  provider/model/source scope, effective window, `when` predicate (unknown
  propagates), conflict/cycle/unsupported format → `unknown_tariff_rule`,
  provenance in `lines_json.ruleAssertionId`. Supersession is resolved only
  within the applicable scope/window; future unsupported rules cannot poison
  current pricing; rule limits apply to relevant rows only.
- Imported rule assertions are validated and stored as `imported_unverified`
  instead of being applied as active rules until locally approved; no local
  approval CLI was added.
- `--reprice` / unknown retraction: `pricing_attempt.supersedes_fact_id`
  append-only retraction for all unknown paths (including `normStatus=error`
  and retroactive/fallback bases); retracted facts remain in history but stop
  being active. Re-pricing a restored tariff creates a new fact that supersedes
  the retracted one. Repeated partial pricing compares the active head and
  supersedes instead of forking a second head.
- New DDL columns: `msg_cost.accepted_at` (separate local acceptance time;
  legacy rows without fact id fall back to `priced_at`), and
  `pricing_attempt.supersedes_fact_id`. Direct writes and imports validate that
  supersession/retraction targets exist, belong to the same revision and basis,
  and form a valid graph.
- Historical tariff report keeps the full fact chain, resolves `--as-of`
  against the correction graph, hides a retracted head after its retraction,
  and does not resurrect a superseded predecessor.

### Observations, provenance and 304

- Observation provenance values are field-validated (`method`, `httpDate`,
  `etag`, `lastModified`, `redirects`, `bytes`, `clockQuality`,
  `completenessSource`, `sourceVersion`, `requestDurationMs`); HTTP dates and
  identifiers have strict formats; ETag/Last-Modified validators are hashed
  before storage/export/import.
- 304 binding requires matching validators on a single previous locally
  validated `200` observation for the same source/URL/scope; imported
  observations cannot establish local validation; mismatched or missing
  validators stay `unavailable`.
- Observer lease fence increases on re-acquisition after expiry even for the
  same owner; committed attempts are immutable and duplicate attempt ids are
  rejected. Provenance/event validation is bounded for statuses and times.

### Tariff report and CLI

- `tariff report --as-of` scopes boundary evidence and launch to the cut-off;
  evidence scope rejects unknown restriction fields; launch fallback is limited
  to confirmed client launches of the same device; `started` is not treated as
  a confirmed refresh; `max(L, X)` uses `L` only when launch authority is
  established.
- CLI no longer claims `hiddenChangesPossible: false` without an exact official
  date.

## 3. Verification

Final command (PowerShell, Node not on PATH by default):

```powershell
$env:PATH = 'C:\Program Files\nodejs;' + $env:PATH
npm.cmd run verify
```

Result: **451 tests, 0 failures, exit 0** (typecheck, lint, tests, build, GUI
build, compiled plugin check). New/updated test suites:

- `tests/integration/tariff-phaseii.test.ts`
- `tests/integration/tariff-report.test.ts`
- `tests/unit/observer.test.ts`

No live dev DB, source DB or `.local/never-export` was touched. This change
introduces new DDL (`accepted_at`, `pricing_attempt.supersedes_fact_id`); a
fresh copy-first conversion plan (backup → verified copy in `Temp/opencode` →
separate live approval) is required before using an existing dev DB.

## 4. Deferred / known limits (not hidden)

1. Phase iv observer is still not wired into the OpenCode plugin lifecycle:
   public `@opencode/plugin` 2.5.1 `setup` is server lifecycle with no
   client-launch/launcher hook, and the plugin must not import the sidecar
   write adapter. Known blocker for the owner; see audit basis §5.1.
2. Minimal dated-rule contract only (`multiplier`, `modeltally.tariff-rule.v1`);
   full Phase iii DSL (schedules, rate/tier overrides, plans/windows/caps,
   descriptors for non-token rates) is not implemented. Non-token rates are
   stored/exported but not priced.
3. Retention defaults are core constants (4 MiB/blob, 90 days, 512 MiB budget);
   eviction does not prove removal from backups/WAL. `/usage` residual and
   billing history are not connected to the resolver.
4. Retraction has one timestamp (`attempted_at`) for both clocks; launch is not
   linked to a revision/run id and refresh confirmation time is not stored.
   Full B10 number precision/historical snapshot recalculation remains partial.
5. Missing catalog `unit` defaults to `tokens` for historical Go/Zen/models.dev
   profiles; an explicit unknown unit is dropped.
6. Categorical provenance values (`method`, `clockQuality`,
   `completenessSource`) are format-bounded but not a closed vocabulary;
   source vocabulary is not approved yet.
7. Launch fallback in `tariff report` is intentionally conservative; server
   setup never declares a client launch.

## 5. Remaining items from previous audits (owner decisions / candidates)

| Priority | Gap | Notes |
|---|---|---|
| P1 | Recommendations lack a common host-allowed input. | Both entry points return `UNK/host_allowed_unavailable`; SDK `model.list` returns available-model snapshots but its policy completeness and settlement are not established. See architecture for checked interfaces. |
| P1 | Imported snapshot children previously fed active snapshots. | New imports are archived locally by default; `catalog trust --snapshot <id>` activates a chosen snapshot. Existing pre-fix imports cannot be distinguished automatically. |
| P2 | Env Go key not bound to origin for custom HTTPS endpoints (D13). | Owner must define custom endpoint/env policy. |
| P2 | No measurable decision → outcome → recommendation loop (D9/B1/B4/B6/B14): manual marks without messageId, auto signals lack positive evidence/task class, cold-start ranking. | Needs decision identity/outcome contract first. |
| P2 | Partial `/usage` is dropped at the adapter boundary when a required window is absent; reconcile uses only Go denominators (B7/B8). | Medium/high cost. |
| P2 | Real-host activation of `warn/block` (TUI rendering, continuation/subagent, TS entrypoint) is not covered by CI; keep `observe` until §4.4 acceptance. | Owner matrix needed. |
| P3 | Storage/authority/load boundaries rely on conventions (broad read import, `raw_data` retention, full `lines_json` scans on large history). | Narrow read port / measurement follow-up. |

Closed from previous audits: D1/D2, D5/D6, D14/B2/B3, B9, alias-only round-trip
ambiguity, earlier Terra recovery/cache/GUI-bundle findings.

## 6. Cross-phase audit by Savant 1.4 max (independent pass)

Source: session `ses_d788dbcf1ffepkfqSe6hJj3Ckb`, audited state `6299c67`
(merge of PR #31), before PRs #32–#35 and the later fixes. Verdict
**pass-with-findings**: no P1 survived re-checking, 8 P2, 14 P3. Reproduced
here so it sits next to the Sol review; the status is against current `main`
(18.12.2026).

### P2 findings

1. **Import accepts untrusted envelope values without validating time/numeric/privacy columns** (`sidecar.ts` `INTEGER_COLS`, `utc_windows` JSON, `toBool`). A malformed `training` value coerced to `false` (permissive, ZDR+ advise), `NaN` timestamps made a snapshot silently ineligible. **Status: closed (#32).**
2. **Import silently drops rows colliding on a non-primary UNIQUE index** (`msg_cost.fact_id`, `pricing_attempt.attempt_id`, `launch(device_id, run_id)`) because the conflict check queried only the PK after `INSERT OR IGNORE`. **Status: closed (#32).**
3. **Plugin observer holds the full sidecar write adapter**, owns the transaction and reads `meta` directly, contrary to the narrow append-only port and the no-sidecar-import boundary; no dependency guard. **Status: closed (#34).**
4. **Recommendations no longer return `UNK/host_allowed_unavailable`** while the host-allowed set was still unavailable; docs asserted the old behaviour. **Status: host-allowed input implemented from the host catalog (`e9e5d5c`); the residual catalog-completeness caveat is classified by the owner as documented behaviour, not an open defect.**
5. **Launch authority can never be established from production-written launches**: `appendLaunch` wrote `anchor:"setup"`, no `device_id`, `refresh_status:"started"`; nothing wrote `confirmed/completed`; a launch losing the lease was not retried. **Status: closed (#33).**
6. **Catalog multiplier parsing silently drops or inverts conditions** (`when.context.gte` skipped, negated UTC window ignored, `all` ignoring non-time operands, date-only `Date.parse`). **Status: closed (#33).**
7. **Official tariff boundary cannot represent date-only precision; clock reliability hardcoded** (`claimed_effective_at` single integer, `clockReliable: true`). **Status: closed (#34).**
8. **Coverage names only the local device while facts from every device are summed** (`coverage.devicesIncluded` hardcoded). **Status: closed (#33).**

### P3 findings

The verdict says 14 P3, but the recovered text lists 12 numbered items
(1–6 and 9–14); 7–8 are absent from the source text itself. The items below
keep the source order.

1. **§4.4 vs default `warn`**: options default `warn`, while docs say §4.4 closed and plugin `observe`. **Status: open (owner policy).**
2. **Retention TTL only runs on blob insert/restore**, no sweep on open/timer/CLI. **Status: partial** — limits are now configurable (`09905f4`), no periodic sweep yet.
3. **No owner-only file permissions** for the sidecar/state/cache/journal (umask only). **Status: open.**
4. **Export re-emits unvalidated JSON/free text** (`boundary_evidence.evidence_json`, rule evidence/scope/value, launch provenance, residual payload; outcome `reaction`/`task_class`/`recommendation_json`). **Status: open.**
5. **Unbounded observer bookkeeping in `meta`**: one `observer_attempt:*` key per heartbeat, never pruned, not cleared by `delete-all`. **Status: open.**
6. **GUI observer half untested and no host-support check** in the GUI. **Status: partial** — the Psychoscript GUI harness now covers pill, observer launch and close-on-dispose; the GUI host-version inert check is still absent.
7. **Plan version tie**: first plan with max `effectiveFromMs` wins, no version/tier tie-break. **Status: open.**
8. **Snapshot ordering details**: no id tie-break on equal `fetchedAtMs`; archived-content refetch refusal; `countSnapshots`/`countStaleSnapshots` include archived while `listSnapshots` excludes. **Status: open.**
9. **Derived percent truncation** in `windowPercentFromMonthlyShare` / `windowPace`: small positive usage can display as 0% used. **Status: open.**
10. **Catalog fetch has no timeout, size cap or redirect policy.** **Status: open.**
11. **Dead code / stale contracts** (`readLastUserMessages`, test-only helpers, stale `acceptedAtMs` comment, `@opencode/plugin` pin). **Status: partial / unverified in this pass.**
12. **Doc drift** (README host version and "writes nothing", `dated-tariff-rules.md` "not started", audit-basis B10 note). **Status: partial** — architecture host-allowed text was updated; other items may remain.

### Verified as correct by that audit

One current layout with no migration path; scaled-integer money and fact identity; supersede/retraction graph rules; tariff `T >= max(L, X)` equality and launch authority rules; bounded data-only rule AST with three-valued logic; explicit ×0 survival; catalog/B10 unit and price-lexeme handling; privacy/retention/304 binding; trust separation for imported snapshots and rules; observer/gate isolation and lease fencing.

### Status delta for §5 of this report

- Host-allowed input: implemented (`e9e5d5c`); residual catalog completeness is documented behaviour.
- Partial `/usage`: the whole snapshot is no longer dropped on an absent required window (`54c005a`); only malformed or empty payloads remain errors. Reconcile denominators (B7/B8) are still Go-only.
- Storage/load boundaries: superseded-fact filtering no longer rescans `pricing_attempt` per row (`bd15b43`; `countCostRows` 185 s → 0.28 s on the dev DB); payload retention is configurable (`09905f4`); the plugin reaches the sidecar only through `plugin-runtime.ts`, and `retention.rawDataDays` implements an opt-in raw-data policy (default: keep forever) in `f4ec869`. The narrow read port and the raw-data policy knob are therefore implemented; only the owner's chosen value remains.
