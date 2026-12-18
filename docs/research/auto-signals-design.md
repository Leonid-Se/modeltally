# Auto-signals ingestion — design v1 (Savant: APPROVE WITH CHANGES, implemented)

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Status: IMPLEMENTED as v1 with the gate changes: HMAC-SHA256 with a
device-local secret instead of bare sha256; shingles dropped;
tool-part stats aggregated in memory at compute time (no
revision-keyed stats table); repeat requires >=5 words or >=30
chars and a non-negative gap; rework markers narrowed;
tool-error requires errors>=2 and errors>completed; auto_steps
computed for calibration but NOT emitted in v1; automatic rows
carry the event time as recorded_at; manual supersede applies
before the recommend sample cap; per-group source counters and
`--manual-only` added. `signals compute` CLI + sync integration
(`--no-signals` to skip). Recompute retracts previous automatic
rows for in-scope messages before inserting fresh drafts, so
signals follow current evidence (e.g. tool parts completing after
first compute). The user cursor is bound to the source identity
(schema hash + file inode) and resets on mismatch or shrink.

## Goal and non-goals

Turn observable source events into `model_outcome` rows with
`source='automatic'` so `recommend` learns from practice, not only
manual marks. V1 is **negative-evidence only**: every automatic
signal below is a `failure`. Absence of a signal is never a
success, and automatic rows alone can never push a group to
`advise` (which requires >=2 successes). Success evidence stays
manual until calibration data justifies automatic positives.

## Source facts needed (measured on the real V2 source)

- **User messages** (`session_message.type='user'`, ~2.9k rows):
  `data.text` directly, `time_created`, `seq`. No parts array.
- **Assistant messages**: already ingested as revisions.
- **Tool parts** (`session_part.type='tool'`, ~28k rows): parent is
  always an assistant message; `data.state.status` is
  `completed|error|running` (running is transient). The reader
  schema-gates `session_part` and aggregates final-state counts
  in memory at compute time; running parts are excluded, so a
  part finishing later is picked up by the next compute.

## Turn model

A *turn* = one user message plus the assistant messages after it
(same session, seq order) up to the next user message. Outcomes
attach to assistant **message ids**: turn-level dissatisfaction
signals (repeat/rework) attribute to the **last assistant message
of the previous turn**; tool-error signals to the message owning
the error parts. Fork-guard: pre-fork copies excluded, exactly
as in the facts view.

## Ingestion additions (sidecar only; source stays read-only)

1. `src_user_message(device_id, message_id, session_id, seq,
   time_created, time_updated, text_hash, word_count, char_len,
   rework_marker, stop_continuation, created_at, updated_at)`,
   PK `(device_id, message_id)`, upserted latest per message.
   **No raw user text is stored**: `text_hash` = HMAC-SHA256
   (device-local secret in meta, never exported) of the normalized
   text (trim, collapse whitespace, lowercase). Length, marker
   and stop-continuation flags are computed at ingest from the
   raw text, which is then discarded. Own rowid cursor in meta,
   bound to the source identity, plus a 300-row tail recheck for
   prompt edits. The table is not part of the export surface.
2. Tool stats: aggregated in memory per compute run from
   `session_part` (completed/error counts per message). No stats
   table in v1.

## Signal definitions v1 (deterministic, pure function over facts)

| Signal | Verdict | Rule (all conditions) |
|---|---|---|
| `auto_repeat_request` | failure | Current user `text_hash` equals previous user message's in same session; not a stop-continuation; >=5 words or >=30 chars; previous turn has >=1 assistant; `0 <= gap <= 2h`. Attributed to previous turn's last assistant. |
| `auto_rework` | failure | Normalized text starts (first 40 chars) with a narrow versioned marker (`redo`, `fix it`, `try again`, `переделай`, `исправь`, `не то`); previous turn ended <=30min before (non-negative gap); hash differs from previous user message. |
| `auto_tool_error` | failure | Attributed message has `tool_errors >= 2` and `tool_errors > completed` among final-state tool parts. |
| `auto_steps` | — deferred | Turn tool totals are computed for calibration but no outcome is emitted in v1. |

All rows: `source='automatic'`, `task_class=NULL` in v1 (no task
classifier yet), `recorded_at` = event time (triggering user
message for repeat/rework, the message itself for tool errors),
provider/model/variant from the attributed message's latest
revision. Recompute deletes previous automatic rows for in-scope
messages before inserting fresh drafts (derived facts follow
current evidence); a compute with zero ingested assistant
revisions warns and writes nothing.

## Recommend integration

A `manual_mark` outcome for `(device,message)` supersedes all
automatic outcomes for that message, applied **before** the
per-group sample cap. Manual-vs-manual: latest per
`(device,message,manual_mark)` wins. Groups carry per-source
counters and `noPositiveEvidence` when only automatic failures
exist; `--manual-only` excludes automatic rows.
`autoSignals` in output is `"collected"` once a compute run has
completed (meta timestamp), else `"not_collected_yet"`.

## Pipeline placement

`signals compute` CLI command (explicit, `--dry-run` previews
drafts in memory without writing), also run inside `sync` after
ingest+price unless `--no-signals`; skipped on dry-run.
Best-effort inside sync: failures are reported on stderr progress
and sync continues.
