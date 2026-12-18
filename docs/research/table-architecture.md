# Table architecture: what links to what (2026-12-15)

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

> **Historical.** Written against the v1-era design. Where this
> document mentions transactional migrations, `schema_version`
> bumps or planned tables, `AGENTS.md` and `docs/architecture.md`
> govern instead: one current layout (`SIDECAR_LAYOUT = "current"`),
> no migrations or legacy compatibility — an incompatible database
> is rebuilt from source, never migrated. Generation stamps
> (`pricegen-*`/`normgen-*`) on rows are calculation facts, not
> layout versions.

Principle: link by identity only where a row cannot exist without
its parent; share *keys* (composite natural identities) where the
referenced fact may be produced later, come from another device,
or must not block the write path. Money kinds never link to each
other — joins between them happen only in derived views with a
named basis.

## Link map (sidecar v1)

| Child | Parent / key | Nature | Why |
|---|---|---|---|
| `token_count` | `src_message_revision.revision_id` | hard FK, cascade conceptually | counts are meaningless without the raw revision they were normalized from; one revision may be re-normalized under a new norm version into a *new* revision row? No — norm version is on the revision, token rows belong to exactly that revision. |
| `msg_cost` | revision + (norm, algo, snapshot, plan_version, basis) | provenance key, no FK to tokens | a cost row is an immutable derivation; token rows may later be superseded by a new revision (mid-stream update) without invalidating history. Facts view picks latest revision per message + best basis. |
| `price_rate`, `model_alias`, `go_monthly_usage`, multipliers, `model_privacy` | `price_snapshot.id` | snapshot-scoped terms | prices are historical facts of a snapshot; the same (provider, model) legitimately has different terms in different snapshots. There is deliberately **no global model table**: model identity = (provider_id, model_id-or-canonical) resolved within a snapshot. |
| `plan_version` | `plan.id` | version chain | windows_json embedded: windows are versioned with the plan version and are small; a windows table would only add join noise. |
| `residual_window` (planned) | `residual_observation.id` | child rows | observed percents over time must be queryable (percent history, resetsAt drift); a payload blob cannot be. Observation header keeps account scope + captured_at; windows are rows. |
| `decision_journal` | (device_id, message_id) nullable, **no FK** | loose composite reference | a decision is recorded *before* the message exists; the outcome link is attached later. FK to revision would invert causality. Keys are the exportable composite identity, not rowids/ULIDs of revisions. |
| `src_message_revision.session_id` | `src_session (device_id, id)` | loose composite, indexed | sessions are upserted in the same ingest transaction after revisions; an immediate FK would fail mid-transaction. The composite is the identity. |
| `ingest_state` | per-device singleton | cursor + watermark + fingerprint JSON | fingerprint mixes identity and change-signal fields in one blob; semantics are split in code (identity change ⇒ resync, change signal ⇒ cursor retained). |

## Deliberately NOT linked

- **Money kinds.** Subscription price (`plan_version.monthly_price`),
  Go denominators (`go_monthly_usage`), list prices (`price_rate`),
  and balance spend (derived from the same list rates under Zen) are
  separate tables with separate units. No column ever converts one
  into another; quota share is a derived view over list cost ÷
  model denominator, never stored.
- **Revisions ↔ snapshots.** Ingest must work fully offline with no
  catalog fetched; pricing links a snapshot only at price time
  (possibly retroactively). No FK from revision to snapshot.
- **Token kinds ↔ price kinds.** A token row with no matching rate
  is `unknown`, not a constraint violation. The join happens at
  pricing time on (kind, unit, tier-by-context).
- **Rowids.** `src_rowid` is an internal cursor, exported only as
  diagnostics. Cross-device identity is (device_id, message_id);
  entity identity is ULID. Nothing outside the reader depends on
  source rowid stability (VACUUM renumbering handled by resync).
- **Journal ↔ recommendations content.** `recommendation_json` is a
  snapshot of what was shown; it must not join live catalog tables
  (the shown text is a historical fact even if the catalog moves).

## Known smells to fix next

1. `peak_multiplier` overloads time rules and date rules in one
   table distinguished only by NULL `date_from` + empty strings.
   Add explicit `rule_kind` (`time` | `date`) via the transactional
   migration, backfilled from `date_from` presence.
2. `residual_observation.payload_json` duplicates what
   `residual_window` rows should own; implement the child table and
   keep payload only as the raw provider snapshot for audit.
3. `msg_cost` PK includes nullable snapshot/plan columns; SQLite
   treats NULLs as distinct, so uniqueness rests on the COALESCE
   index + manual check. Acceptable single-writer, but any future
   multi-writer must revisit (sentinel values instead of NULLs).
4. `meta` is key/value for exactly two keys; fine at this scale,
   do not grow it into a config table (config lives in files/env).

## Implementer's positions (recorded before Savant's ruling, 2026-12-15)

Pre-release: no external users, schema_version may bump to 2 with
one transactional 1→2 migration; owner's real sidecars are temp
copies, but migration must still be lossless-tested on synthetic v1.

- **peak_multiplier:** keep one table, add explicit `rule_kind`
  (`time`|`date`), all PK parts NOT NULL (`date_from` sentinel 0 for
  time rules). Two tables would double save/list code for ≤49 rows
  per snapshot — discriminator column is the honest middle.
- **msg_cost PK:** rebuild with sentinel `''` for absent
  snapshot/plan version (not a valid ULID, so unambiguous) inside
  the PK; drop the manual pre-check. The natural key
  (revision, norm, algo, snapshot, plan, basis) *is* the derivation
  identity — a surrogate ULID would add nothing.
- **Model dimension:** none. (provider, model) per snapshot is the
  identity; the same string across providers/catalogs is a
  different billing identity. Privacy/terms are snapshot facts.
- **token_count:** the weak point today. `norm_version` sits on the
  revision, so re-normalizing the same raw row under a future
  go-tokens-v2 would collide with `UNIQUE(device,message,raw_hash)`.
  Move norm to the child: `token_count(revision, norm_version,
  kind, unit)` + norm status per (revision, norm). Revisions revert
  to pure raw facts; derivations (tokens, costs) version beside them.
- **Snapshot fetches:** keep `fetched_at` (first seen, in-effect key)
  + `last_seen_at` for now; a separate fetch-event log is cleaner
  audit but additive-later without migration pain. Defer.
- **Plan windows:** keep `windows_json` embedded in the version
  (versioned with it, never queried independently). `plan_version_id`
  in msg_cost becomes sentinel `''` when no plan was in effect.
- **Residual:** implement `residual_window` child now; payload stays
  as raw audit. Percent history must be queryable SQL, not JSON carve-ups.
- **Journal:** keep loose (device,message,session) composite
  columns, add them explicitly (today linkage hides inside
  recommendation_json). No FK — decisions precede messages.
- **Foreign keys:** enable `PRAGMA foreign_keys` only where the
  write order guarantees parents (token_count→revision will hold;
  msg_cost→snapshot deliberately loose for zero-usage rows).
  Currently FKs are declared but unenforced — either enforce or
  it is documentation theatre; decide in migration.
- **ingest_state:** split identity fields into real columns
  (schema_hash, user_version, inode, cookie, watermark); change
  signals (WAL hash etc.) need not be stored at all.
- **Export:** keep sanitized revision identity + `raw_data=''`
  sentinel on import (documented: derived facts restore, raw
  payloads never travel). Import order by FK layers.
