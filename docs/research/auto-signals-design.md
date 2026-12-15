# Auto-signals ingestion — design v1 (Savant: APPROVE WITH CHANGES, implemented)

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
(`--no-signals` to skip).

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
  `completed|error|running` (running is transient). Error states
  carry `error+input+status`, completed carry `content+input`.
  The reader already schema-gates `session_part` but never reads it.

## Turn model

A *turn* = one user message plus the assistant messages after it
(same session, seq order) up to the next user message. Outcomes
attach to assistant **message ids** (existing outcome semantics):
turn-level dissatisfaction signals (repeat/rework) attribute to
the **last assistant message of the previous turn**; step signals
to the turn's last assistant message; tool-error signals to the
message owning the error parts. Fork-guard: turns/messages inside
a forked session before its `time_created` are excluded, exactly
as in the facts view.

## Ingestion additions (sidecar only; source stays read-only)

1. `src_user_message(device_id, message_id, session_id, seq,
   time_created, text_hash, shingles_json, char_len, word_count,
   created_at)`, UNIQUE(device_id, message_id, text_hash).
   **No raw user text is stored**: `text_hash` = sha256 of the
   normalized text (trim, collapse whitespace, lowercase);
   shingles = sorted sha256(word-trigram) prefixes (for a future
   near-repeat v2; v1 uses exact hash equality only).
   Own rowid cursor (additive ingest_state column), same chunk +
   tail discipline as usage ingest.
2. `message_tool_stats(device_id, revision_id, tool_calls,
   tool_errors, parts_hash, updated_at)` aggregated from
   `session_part` per assistant message at ingest/tail-recheck
   time: counts of tool parts by final state (`running` ignored),
   upserted when `parts_hash` (sha256 over ordinal+status+tool
   name list) changes. Tool names are stored only inside the hash
   input, not as columns — signals need counts, not internals.
3. Unknown/future part types are ignored, never guessed.

## Signal definitions v1 (deterministic, pure function over facts)

Computed by a pure core use-case `computeAutoSignals` over stored
facts in seq order; appends via existing `recordOutcome`
(idempotent through the `(device,message,signal,verdict)` unique
index). Re-running is a no-op for already-recorded signals.

| Signal | Verdict | Rule (all conditions) |
|---|---|---|
| `auto_repeat_request` | failure | Current user message `text_hash` equals previous user message's hash in same session; previous turn has >=1 assistant message; gap between turns <= 2h. Attributed to previous turn's last assistant message. |
| `auto_rework` | failure | Current user message starts (first 40 chars, normalized) with a strong correction marker from the versioned v1 list (EN/RU: redo/fix it/try again/again/переделай/исправь/заново/ещё раз/не то…); previous turn ended <= 30 min before; previous turn has >=1 assistant message. Attributed as above. Not equal-hash (that is repeat). |
| `auto_tool_error` | failure | The attributed assistant message has `tool_errors >= 1` and `tool_errors >= tool_completed` (majority of finished tool calls failed). Single recovered errors stay silent. |
| `auto_steps` | failure | Turn total tool calls >= 40 (constant `AUTO_STEPS_TURN_THRESHOLD`, to be calibrated). Attributed to the turn's last assistant message. |

All rows: `source='automatic'`, `task_class=NULL` in v1 (no task
classifier exists yet; task-filtered `recommend` therefore
excludes automatic rows and says so), provider/model/variant
copied from the attributed message's latest revision.

## Recommend integration change

Manual correction must supersede automatic evidence for the same
message: in the effective-outcomes filter, if a `manual_mark`
outcome exists for `(device,message)`, automatic outcomes for that
message are dropped (any signal). Manual-vs-manual semantics are
unchanged (latest per device+message+signal). `recommend` output
`autoSignals` becomes `"collected"` once a compute run has
recorded its completion (`meta auto_signals_computed_at`), else
`"not_collected_yet"`, and groups gain per-source counts.

## Pipeline placement

`signals compute` CLI command (explicit), also run inside `sync`
after ingest+price unless `--no-signals`; skipped on dry-run.
Report counts per signal in both paths.

## Testing plan

- Unit: synthetic turn sequences — exact repeat inside/outside
  the 2h window, marker at start vs mid-text, tool-error ratios
  (1/10 silent, 2/3 fires), steps at/under/over threshold,
  zero-assistant previous turn, clock-skewed user time, forked
  session exclusion, idempotent recompute.
- Integration: generated V2 DB with user+assistant+part rows →
  ingest → compute → recommend counts; manual mark superseding an
  automatic failure; export/import round-trip of new tables.

## Open questions for the gate review

1. Thresholds: repeat window 2h, rework window 30 min and
   40-char marker prefix, steps threshold 40 — defensible defaults
   or arbitrary? Calibration path from stored stats?
2. Attribution to last assistant message vs introducing a
   turn-level message id (outcome.message_id semantics).
3. Failure-only v1 asymmetry: automatic evidence can block
   `advise` but never enable it — intended conservatism or does
   it distort groups that only ever get automatic outcomes?
4. `task_class=NULL` automatic rows in unfiltered recommend:
   label clearly, or exclude automatic rows from advise
   arithmetic until task classification exists?
5. Shingles stored now for v2 near-repeat, or defer entirely?
