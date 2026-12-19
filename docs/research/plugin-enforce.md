# Plugin / enforce — spike + design (session 4)

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Status: implemented and merged (PR #2/#4 fix rounds, synthetic notice PR #5, quota indicator PR #8/#10); the §4.4 activation stop-point remains open.

## Product surface (owner decision 18.12.2026)

The declared product surface is **observation and an advisory hint in the
composer**: the quota pill (remaining bounds, reset date/time, threshold
tone, short hint) and the read-only `modeltally_status` tool.

**Experimental, off by default:** `warn`/`block` enforcement (§4.4),
observer collection (`observationEnabled`) and recommend/outcome learning.
`warn`/`block` are accepted only with `experimentalEnforcement: true`;
without it the plugin runs in `observe` and status reports
`forcedObserve`. This section describes the experimental design; the
product promise is the pill and read-only observation.
Written against HEAD `c65b9c7`. Spike ran 2026-12-15 in a throwaway
worktree under `Temp/opencode/`; no spike code lands in `main`.
Fresh-reviewer gate (Terra, §10): **NEEDS FIXES** — all nine
findings verified by the main session against code/doc and folded
into this revision (§§4–9 amendments cited per finding in §10).
**Stop-point disposition:** the owner delegated Q1 to the main
session (2026-12-15: "decide yourself"). **Decision: warn-first** —
the install-time default mode is warn-only; block remains an
explicit opt-in (`mode: "block"` in plugin options), not the
default. Rationale in §8. By owner request (2026-12-15) a third
mode **`observe`** was added: full gate evaluation with no session
actions (§4.1); the default above is unchanged.

Terminology follows `AGENTS.md`: storage layout is the single current
one; `pricegen-*`/`normgen-*` are calculation generation stamps, not
schema versions. This design changes **no layout**: the v1 plugin
writes nothing to the sidecar at all (§6).

## TL;DR recommendation

1. **Server-part plugin only**, in `packages/opencode-plugin/`. It is the only
   new consumer of the OpenCode Plugin API; the core keeps zero
   Plugin-API imports (architectural invariant, unchanged).
2. **The plugin calls core use-cases, never writes the sidecar.**
   v1 gate path reads **no sidecar rows at all**: the decision input
   is the provider-observed `/usage` snapshot (rolling/weekly/monthly
   percents) obtained through a core use-case with two ports the
   plugin implements — a usage fetcher and a usage cache (§5). The
   sidecar is opened read-only only by the on-demand status tool.
3. **New pure core use-case `quota-gate`** (§6.1): given a cached or
   freshly fetched `ProviderUsageSnapshot`, the current time, and
   resolved thresholds, it returns `allow | warn | block` with the
   per-window remaining percents, staleness labelling, and a
   machine-readable reason. Pure and unit-testable without OpenCode.
4. **Enforce point is the model call, not the prompt and not tools.**
   Spike-proven (§2): throwing in the `session.hook("context")`
   primary hook aborts the request *before* dispatch — the model
   spends nothing, and the thrown message reaches the user as the
   run error (CLI-proven; TUI presentation unprobed). That is the
   **block** mechanism. **Warn** is a keyed session instruction
   entry (`modeltally-quota`) plus a short system push, both
   spike-proven visible **to the model**; user visibility of the
   entry is **not established** (gate HIGH-3) and is a
   pre-activation verification prerequisite (§4.4). The entry is
   replaced on change and removed on recovery/exit paths (§4.2).
   **Observe** mode (owner-requested addition) evaluates identically
   but takes **no session action at all** (§4.1); the evaluation
   journal is appended in every armed mode (§4.1).
5. **Fail-open on unknown data in both modes** (recommended; part of
   the owner's Q1 choice description): missing sidecar/token, fetch
   failure, or cache past hard staleness ⇒ the call proceeds, and in
   block mode an "enforcement blind" entry records it (model-visible;
   user visibility subject to the §4.4 prerequisite). Block mode
   blocks only on *known*-low quota (fresh or stale-within-limit
   observed percents), never on absence of data (§4.3). A *partially*
   known snapshot (some required window blind) is labelled
   `partial_blind`, never presented as complete (§4.2 decision table).
6. **Recommend/outcomes are NOT an enforce input in v1** — stated
   explicitly per the session plan. On live data every recommend
   group is currently `shadow`/`noPositiveEvidence` (failure-only
   signals), so enforcing on it would enforce on empty advice. The
   plugin status tool may surface `advise` groups via an extracted
   pure `computeRecommendations` (§6.2) shared with the CLI, but
   shadow/advise never block or warn by themselves. Because enforce
   does not lean on Savant's recommend-rules context, the gate is a
   **fresh Terra session only**; no old reviewer session is continued.
7. **Cache lives outside the sidecar**: a plugin-owned JSON file in
   the XDG state dir (`~/.local/state/modeltally/usage-cache.json`),
   behind a core cache port, bound to a cache **identity** (endpoint
   URL + key-source context, §5.2 rule 0 — never a token or token
   derivative), with TTL + hard-staleness + window-reset + clock-skew
   guards and monotonic ordering (§5). Dead cache must degrade to
   `unknown`, never to a fabricated percent. A window without a
   usable reset time is usable only while fresh (§5.2 rule 3).

## 1. Problem and current state

Today ModelTally is CLI-only. `report`/`reconcile` fetch Go `/usage`
(account-scope window percents, floored integers) and save a residual
observation; `recommend` ranks outcomes shadow/advise from the CLI
inline code. Nothing stops an agent loop from spending the last
percent of a window: the user finds out from the provider's 429.

The plugin/enforce step (architecture.md, "before the plugin /
switching layer (enforce modes, cache guard)") should, inside
OpenCode itself:

- know the remaining quota before a model call spends it;
- either **warn** (visible, non-blocking) or **block** (abort the
  call before dispatch) when remaining quota crosses a threshold;
- never bypass the core: no direct sidecar writes, no Plugin-API
  imports in the core, no tokens printed or persisted.

Constraints carried in from the existing code:

- `/usage` percents are account-scope and floored (`reconcile.ts`
  models the true value as `[percent, percent+1)` percentage
  points). There is no per-model provider split.
- Locally computed shares (`listPricedFacts` over ~30k facts) are
  estimates with device-coverage caveats; running them per model
  call is the wrong cost/accuracy trade for a gate (§6.1).
- The CLI bootstrap opens the sidecar with `create: true` and
  `ensureDevice` may write (§6.3). A plugin must never reuse it:
  read-only opens only, and in v1 the gate path opens nothing.
- Residual semantics are already typed (`observed | estimated |
  unknown`, never presenting estimated as observed). The gate
  extends that honesty rule to a live decision: `unknown` is a
  distinct outcome, never a zero.

## 2. Spike: what the installed Plugin API actually gives

Method: a throwaway worktree in
`Temp/opencode/modeltally-plugin-spike-20261215/` (branch
`spike/plugin-enforce-20261215`, never committed to `main`), two
probe plugins under its `.opencode/plugins/`, a temporary spike
sidecar created there, and short `--standalone --archived` runs on
`opencode-go/muse-ember-1.1-free` (plus one same-provider switch
probe). The live sidecar was never opened; no Go token was read —
the usage fetch probe used an injected fake `fetchFn` and a fixture
payload. All spike files are deleted with the worktree at session
end (§9). Dates below are 2026-12-15; version is empirical, not
from memory.

### 2.1 Environment facts

| Fact | Evidence |
|---|---|
| OpenCode version | `2.5.1` (`opencode --version`, `/api/info`) |
| `@opencode/plugin` npm `latest` | `2.5.1` — exactly the installed server version (`npm view`) |
| Server runtime | Bun-based (`B:/~BUN/root/...` chunks in server log), but `node:sqlite` imports from the built core worked inside a plugin (probe §2.3) |
| A real local plugin already runs on this machine | `auto-compact` (`~/.config/opencode/plugins/auto-compact/index.js`, listed by `opencode plugin list`): plain default export `{id, setup(ctx)}` with **no** `@opencode/plugin` import; uses `session.hook("context"/"compaction")`, `tool.transform`, `event.subscribe` with `session.*` types, `session.compact/get/context`, `model.list/default`, and its own state files |
| Models measured (`/api/model`, 165 models) | `opencode-go/subq-savant-1.4-free` cost all `0`, variants low/high/max; `opencode-go/beam-contributor` cost all `0`, variants up to max; `openai/gpt-6.1-terra` cost `[]` (unpublished — not proven free) |

### 2.2 Loading (spike-proven)

- **Project-local directory**: `.opencode/plugins/<name>/index.js`
  auto-discovered. Both spike plugins loaded this way; the worktree
  location's `ctx.location.directory` was the worktree, with
  `project.canonical` pointing at the main checkout (normal git
  worktree behaviour).
- **Global directory**: `~/.config/opencode/plugins/<name>/`
  (auto-compact precedent).
- **Config entries**: `plugins` in `opencode.json(c)` accepts
  package names, versions, local directories (relative to the
  config file), absolute paths, `file://` URLs, and the
  `{package, options}` object form (docs; not all forms re-probed —
  the implementation session installs via an absolute local path,
  §7). A single file path is skipped; directories are required.
- **Package parts**: with `package.json` `name`+`exports`, parts
  load through exports (`./server`/`.` , `./tui`, `./rpc`, …);
  without it, root file names `server` (else `index`), `tui`, `rpc`
  are used. v1 needs only the server part.
- **`@opencode/plugin` import**: spike2 (`Plugin.define`, no local
  install) resolved and ran setup + prompt hook on this server —
  the host provides the package at plugin runtime on 2.5.1.
  Declaring it as a dependency is still required for typechecking
  and for any published build; installing it locally in the spike
  pulled 220 packages, which argues for keeping runtime imports to
  the host-provided surface and types at build time (§7).
- **Plain-object export also works** (spike1 and auto-compact):
  `{id, async setup(ctx) { … return cleanup }}`.
- **Reload**: config/plugin changes reload live (docs `/reload`);
  `opencode plugin list` shows local plugins with source paths.
  Caveat observed: during `setup`, `ctx.plugin.list()` returned 0
  entries, and the first `plugin list` call after adding spike1
  transiently printed "No plugins found" before the location
  activated. Load is asynchronous per location — the plugin must
  not depend on seeing peers during setup.

### 2.3 Plugin context and core access (spike1 probe, in-process)

`setup(ctx)` ran in the server and enumerated top-level keys:
`app, location, options, agent, aisdk, command, credential, event,
experimental, generate, model, provider, integration, mcp,
permission, plugin, reference, rpc, skill, storage, tool, vcs,
websearch, worktree, session, shell`.

In-process core probe (dynamic `import()` of the repo's built
`dist/src/index.js` from the plugin file) **succeeded**:

- pure exports present: `residualFromProvider`, `residualEstimated`,
  `windowPercentFromMonthlyShare`, `quotaSharePercentScaled`;
  **no `recommend*` export exists** — recommend logic is CLI-inline
  today (§6.2 must extract it before any plugin use);
- `parseGoUsagePayload` parsed a fixture; `fetchGoUsage` ran
  against an injected fake `fetchFn` (no network, no real token);
- `openSidecar(tempPath, {create:false, readOnly:true})` opened the
  spike sidecar and read plans/outcomes = 0/0 inside the server
  process — `node:sqlite` works in this runtime;
- `ctx.model.list()` returned 165 models; `ctx.model.default()`
  returned the session model (value varied between standalone runs —
  do not depend on it);
- `ctx.storage.set/get` round-trip worked. Persistence scope across
  restarts/locations was **not** probed (hence the file cache, §5).

### 2.4 Hooks: registered vs actually fired

All of these registrations were accepted: `session.hook("prompt")`,
`session.hook("context")`, `session.hook("experimental.model.resolve")`,
`session.hook("http.request")`, `tool.hook("execute.before"/"execute.after")`,
`permission.hook("evaluate")`, `shell.hook("create.before")`,
`tool.transform`, `event.subscribe`. Fired in live runs:
prompt, context, experimental.model.resolve (kinds `title` and
`primary`), http.request (kind `title`), tool.execute.before,
permission.evaluate, session events. Not fired (no occasion):
tool.execute.after, shell.create.before.

Live enforce-mechanism results (each a minimal archived run):

| Mechanism | Result | Verdict for enforce |
|---|---|---|
| Throw in `tool.hook("execute.before")` on a `read` of a marked file | Tool never executed (secret line unread); model received the error text and continued, reporting the block | Clean **tool-level** block, but wrong granularity for quota: the model call that issued the tool already spent tokens |
| Set `effect="deny"` + `message` in `permission.hook("evaluate")` (was `allow`) | Read denied as `permission.rejected` carrying the hook message; model saw the reason and stopped | Cleanest typed block, still tool-action-scoped; configured `deny` rules bypass the hook (final) |
| Throw in `session.hook("prompt")` | Admission failed as HTTP 500 `UnexpectedStatus`; no typed rejection reaches the user/model; prompt hook also cannot see the resolved model/provider | **Rejected** as the block point: crude UX, blind to model, and synthetic/compaction/shell admissions bypass it |
| Throw in `session.hook("context")` (primary) | Request aborted **before dispatch**; the thrown message reached the CLI user verbatim as the run error; no model spend | **Block mechanism for v1** (§4.1). TUI presentation of hook errors is unprobed — listed as an implementation smoke check |
| `session.hook("context")` system push (warn text) | Push executed (logged); model refused to quote system instructions verbatim | Warn channel exists but user visibility is indirect — never the only warn surface |
| `ctx.session.instructions.entry.put({key, value})` from the context hook | Model quoted the entry value verbatim on request; entry is keyed (replaceable). **User visibility was not observed** (docs say updates are announced at the next step boundary; TUI/CLI transcript presentation unprobed) | **Warn surface candidate for v1**, conditional on the §4.4 user-visibility verification; lifecycle duties in §4.2 |
| Mutate `event.model` in `experimental.model.resolve` | Primary request ran on the switched same-provider model (run header changed); session's selected model unchanged; hook also fires for `title` (title resolved to a different default model) | Works, but marked **experimental** in docs and silently changes the effective model — deferred as an optional future "redirect" mode (§8, Q7), not v1 |

### 2.5 Events and other observations

- `ctx.event.subscribe({types:[...]})` delivered `session.model.selected`,
  `session.tool.called`, `session.step.ended`,
  `session.execution.succeeded`, etc. Event `data` carries
  `sessionID` but **no location**; via the shared service the spike
  plugin (worktree location) also received events from sessions in
  other locations. A plugin must filter by session IDs it owns or
  accept that its subscription is server-global. v1 gate does not
  need the event stream at all.
- `model.resolve` fires per request kind (`primary`, `title`,
  `compaction`, `generate`). Any future redirect logic must skip
  non-primary kinds (title generation even resolves to a different
  provider's model).
- The global `auto-compact` plugin coexists and registers its own
  `context` hook; hook order is plugin order and later hooks see
  earlier mutations (docs). ModelTally's hooks must tolerate
  neighbours (e.g. not assume `event.system` is untouched).
- Context/compaction/title/generate requests are separate hooks;
  a `context`-only registration sees the agent loop including
  tool-driven continuations — exactly the spend that matters.
- Not probed (explicitly out of spike scope): Effect plugin API,
  V1 `server()` compatibility (target is the installed V2 only),
  TUI/GUI/RPC parts, real `/usage` fetch from inside a plugin
  (token handling stayed untouched), `ctx.storage` cross-restart
  persistence, TS entry loading (spike entries were JS; docs
  examples are TS — §7 records the fallback if TS loading of the
  core import graph misbehaves).

## 3. Capability map (design inputs)

| Need | Mechanism (installed 2.5.1) | Confidence |
|---|---|---|
| Know remaining quota pre-call | Core gate use-case over `/usage` snapshot + cache (§5, §6) | High (adapter exists; spike-proven import) |
| Block a model call before spend | Throw in `session.hook("context")` primary | Spike-proven (CLI); TUI unprobed |
| Warn, non-blocking | Keyed instruction entry + brief system push | Spike-proven visible **to the model**; user-visible announcement **unverified** — pre-activation prerequisite (§4.4), incl. a synthetic-message fallback probe |
| Block a tool action with reason | `permission.evaluate` → `deny`+message, or throw in `tool.execute.before` | Spike-proven; not quota granularity |
| Redirect to another model | `experimental.model.resolve` (same provider only) | Spike-proven; experimental — deferred |
| Show quota/recommend status on demand | Plugin tool via `tool.transform` calling core use-cases | Registration spike-proven; execution path = same core probe |
| Ask the user mid-run | `ctx.permission.assert` / `ctx.session.form` | Documented; not needed in v1 |
| Persist cache | Plugin file under XDG state behind a core port | Auto-compact precedent on this machine |

## 4. Enforce behaviour design

### 4.1 What is blocked / warned, and where

- **Subject: primary model requests to the `opencode-go` provider**
  (the only provider with a `/usage` adapter). Registration uses
  the documented provider scoping (`session.hook("context", cb,
  {providerID: "opencode-go"})`) so other providers' calls are
  untouched even if their quota is unknown to ModelTally.
  Limitation stated plainly: Zen/BYOK spend is not gated in v1.
  The gating subject is policy data (§6.1 `QuotaSourcePolicy`), not
  hard-coded Go window keys in the decision function: v1 registers
  only the Go policy, and adding a provider later means a new
  policy/adapter, not a gate rewrite. Extra windows in a payload
  are preserved in the snapshot and reported as unhandled by the
  policy, never silently dropped; a missing required window
  currently fails the whole parse (→ `quota_unknown`, not
  `partial_blind` — partial snapshots are a later question, §9.2).
  Coverage claims are bounded to what the spike observed (CLI
  primary runs): tool-continuation coverage follows from the docs
  ("including tool-driven continuations") but was not separately
  observed, and **child/subagent sessions were not probed** — both
  are pre-activation smoke items (§4.4), not asserted facts.
- **Block (mode `block`)**: in the `context` hook, evaluate the
  gate (§6.1). On `block`, first replace the session's quota entry
  with a "blocked" entry (bounded wait, best-effort — a prior warn
  entry must not survive a block transition), then throw a
  dedicated plugin error whose message names the window, remaining
  bound, reset time, and the way out: **switch to a model outside
  `opencode-go`** (another Go model shares the same account quota
  and stays gated), wait for reset, or disable via `-modeltally`.
  The request is never dispatched.
  Title/compaction/generate requests are **not** blocked in v1
  (separate hooks; compaction spend bypass is a stated limitation —
  Q6 in the gate list).
- **Warn (mode `warn`)**: never throw. Put/replace the keyed entry
  `modeltally-quota` with window, remaining bound, reset time, and
  staleness age if stale; also push one short system line so the
  model itself knows. The entry is the model-visible surface whose
  user visibility must be verified before activation (§4.4); the
  system line is model-facing context only.
- **Evaluation journal (all armed modes)**: every gate evaluation
  in `warn`, `block` and `observe` appends one record to the
  plugin-owned evaluation journal (below); `off` evaluates and
  journals nothing. The record holds the would-be decision input in
  observe and the actual decision input in warn/block — same shape,
  distinguished by the recorded `mode`. This is what makes the §8
  warn-first rationale ("collects real threshold/visibility
  experience") true in the default mode and not only under observe:
  without it, warn/block decisions would persist nowhere and no
  calibration or replay would be possible from real usage.
  - **Observe (mode `observe`)**: evaluate exactly as above, but take
  **no session action** — no entry put/remove, no system push, no
  throw — whatever the hypothetical decision. No session is
  mutated, marked, or cleaned up. The journal record (below) is its
  only output. The journal itself is a plugin-owned append-only
  JSONL at `~/.local/state/modeltally/gate-evaluations.jsonl`
  (XDG state dir, §6.3; 4 MB rotation to `.1`, the auto-compact
  pattern). It is plugin
  state, **not** sidecar data (§6.4); the sidecar remains untouched
  by every mode in v1.
  **Write criteria (owner, 2026-12-15): record only what
  (a) may later be used by the plugin itself, and (b) is not
  already written to any store.** Known consumers of the journal
  include: (1)
  calibration counts — how often warn/block *would* have fired,
  per model/window; (2) replay — re-deciding past episodes under
  alternative thresholds from the frozen inputs (§6.1), without
  refetching the provider; (3) data-quality shares — blind/stale/
  unknown evaluations, without which calibration is meaningless.
  Recorded, per evaluated primary call (§6.1 shape): evaluation
  time, provider/model attempted, `mode`, gate decision
  (hypothetical in observe, planned session action in warn/block) + reason
  code, thresholds in force, and per window only its key, window
  state (§4.2), and remaining bound when usable; plus `partialBlind`
  and stale age when served stale. That frozen decision input is
  recorded **nowhere** today — the cache holds only the latest
  snapshot, overwritten. Explicitly **not** recorded: raw window
  percent/`resetsAt`/status strings (snapshot domain — cache and
  `residual_observation`; the bound is the sufficient, non-
  duplicating input for replay), token counts/costs/outcomes/
  signals (sidecar facts), prompts/message/tool text, credentials
  or error payloads, and **sessionID** (no later plugin use
  identified for it in the consumers above; omitted by
  minimisation — design choice, revisited if a use appears). The status tool aggregates the
  journal via the core summarizer (§6.1); a journal write failure
  is best-effort, swallowed, and never affects the hook.
- **Allow**: remove a stale warn/block-blind entry for the session
  if one is present (§4.2 lifecycle), then proceed silently.
- **No tool-level or prompt-level enforcement in v1** (rejected
  alternatives, §2.4). `permission.evaluate` remains available for
  a future per-action policy, which is a different feature.

### 4.2 Thresholds, decision table, and entry lifecycle

Thresholds are plugin options (resolved and validated in the
plugin, passed as plain config to the pure core decision):

- `warnRemainingPercent` (proposal: **20**) — warn when the tightest
  usable window's remaining bound ≤ this.
- `blockRemainingPercent` (proposal: **5**) — block when ≤ this
  (block mode only). Must be `< warnRemainingPercent`; invalid
  config ⇒ plugin refuses to arm enforcement (log + status tool
  reports misconfiguration; calls fail open).
- **Remaining is an upper bound, never an exact amount** (gate LOW).
  Provider percents are floored integers upstream: used ∈
  `[percent, percent+1)` percentage points, so true remaining ∈
  `(99 − percent, 100 − percent]`. The gate compares the optimistic
  bound `100 − percent` against thresholds — a declared policy,
  labelled "≤ X% remaining (provider-floored bound)" in every user-
  and model-facing text, never "X% remaining". Non-integer percents
  (the parser accepts them) use the same bound arithmetic on the
  given number; tests pin the boundary just above each threshold
  (e.g. percent 94.9 ⇒ bound 5.1 ⇒ no block at threshold 5).
  At the 1e-6 scale, round used down (remaining bound up) and
  thresholds down so rounding never triggers an early warn or block.
  Core represents this once, as `RemainingBound`/`FlooredPercent`
  (§6.1), shared by reconcile, residual computation and the gate —
  the same number must never be an exact observed remainder in one
  path and an upper bound in another.
  Between observations (TTL), further spend only lowers the true
  remaining — bound wording must not imply otherwise.
- Custom plan-window caps are ignored in v1: provider percents are
  already account-actuals per provider window. Limitation noted.

**Window states and the single decision table** (gate MED: partial
windows). The adapter requires `rolling`+`weekly` and tolerates a
missing `monthly` (`go-usage.ts`). Per window, the core resolves:

| Window state | Meaning |
|---|---|
| `usable` | Present, percent valid, `resetsAtMs` valid and in the future (fresh fetch or cached within hard staleness) |
| `fresh_no_reset` | Present and percent-valid, but `resetsAtMs` missing/invalid — usable **only while the snapshot is within TTL** (§5.2 rule 3) |
| `blind` | Required window absent/invalid, reset already passed, or stale past TTL without a reset time. (Optional `monthly` absent/invalid ⇒ ignored entirely, never `blind`.) |

Decision (first matching row wins; `partial_blind` is a flag on the
result, carried into entry/status text, never silent):

| # | Condition | Decision |
|---|---|---|
| 1 | Any `usable`/`fresh_no_reset` window at/below block bound | `block` in block mode; strong `warn` in warn mode (± `partial_blind` if some required window is also blind) |
| 2 | Any `usable`/`fresh_no_reset` window at/below warn bound | `warn` (± `partial_blind`) |
| 3 | No trigger, but ≥1 required window `blind` | `allow` + `partial_blind` (entry records partial blindness; never presented as complete quota knowledge) |
| 4 | No trigger, no blind required window | `allow`, silent |

Known-low evidence on one window blocks even if another window is
blind — spend would hit the known-low window regardless. Blinded
windows only ever *downgrade completeness*, never fabricate safety.

**Entry lifecycle** (gate MED): keyed put is idempotent per session,
so repeated model calls do not spam. The plugin removes/replaces
the entry on: crossing back above warn; transition to `block`
(replaced by the blocked entry before the throw, §4.1); transition
to `unknown`/`partial_blind` (replaced accordingly, not silently
dropped after a warn). **Provider-switch exit**: the provider-
scoped hook may not fire after switching away from Go, so the
plugin also registers one lightweight *unscoped* context hook that
does nothing except, for sessions it has marked, remove the entry
when the event model is no longer gated (in-memory marked-session
set; removal errors are swallowed). **Reload/disable**: the
`setup` cleanup function removes entries for all marked sessions
best-effort. Entries carry an explicit validity line ("observed
<time>, resets <time>; historical after <hard-stale instant>") so a
surviving entry can never pose as live. In `observe` mode no entry
is ever created, so lifecycle actions are no-ops; reloading a
plugin from warn/block into observe still runs the setup-cleanup
removal for previously marked sessions. Session-end behaviour of
entries is a §4.4 verification item — not assumed. Sessions are
independent server-side; the cache is global (§5).

### 4.3 Fail-open / fail-closed matrix (recommended)

| Situation | warn mode | block mode |
|---|---|---|
| Known remaining > warn threshold | allow, silent | allow, silent |
| warn ≥ remaining > block | entry + system line, allow | entry + system line, allow |
| remaining ≤ block, data fresh or stale-within-hard-limit | entry (strong wording), allow | **throw before dispatch** |
| No token / fetch error / no cache, no usable window | allow; silent without a prior warning, otherwise replace it with a blind entry | allow + "enforcement blind" entry (model-visible; user visibility per §4.4) |
| Cache older than hard staleness, or cited window already reset, no usable window | allow; silent without a prior warning, otherwise replace it with a blind entry | allow + blind entry |
| Some required window blind, no known-low trigger (table row 3) | allow + `partial_blind` entry | allow + `partial_blind` entry — never silent-complete |
| Sidecar missing/locked (status tool only; gate path reads none) | n/a | n/a |
| Plugin-internal exception (not the deliberate block throw) | catch, log, allow | catch, log, allow — accidental throws must never masquerade as blocks |
| Hook time budget exceeded (fetch slow) | use cache/`unknown` per above | same |

**Observe mode** collapses every row above to: allow, silent — no
entry, no throw, no system push; the evaluation is still appended
to the evaluation journal (§4.1) exactly as in warn/block —
"silent" means no session action, not "unrecorded".

Rationale: fail-closed on *unknown* would brick every Go session
during an outage or a token hiccup — a cure worse than the quota
spend it prevents, and it would punish exactly the reliability the
plugin is supposed to add. Fail-open on unknown is therefore part
of the **block** option the owner chooses or rejects at the
stop-point (§8); if the owner wants fail-closed-on-unknown, that
is a different decision and must be said explicitly — the design
does not recommend it.

### 4.4 Pre-activation verification prerequisites (gate HIGH-3/MED)

Warn-mode promises are **conditional** until the implementation
session verifies, on the owner's actual clients, and records in
the implementation commit message:

1. **User visibility of the quota entry** in CLI and in the owner's
   TUI: normal warn, `partial_blind`, blind-on-unknown, and on
   repeated steps (no per-step spam, entry updates in place).
   Fallback probe if entry announcement is not user-visible: a
   `session.synthetic` notice as the user-facing surface (also
   unverified — same probe discipline). If neither surface is
   reliably user-visible, activation documentation must say warn
   is model-visible only, and the owner re-confirms mode choice
   with that limitation known (§8 wording reflects this).

   Probe results (2026-12-16, host 2.5.1): CLI `run` transcript
   shows no entry text. Desktop TUI shows a one-time collapsed
   «Инструкции обновлены api/modeltally-quota» announcement when
   the entry is created (model switch/first call) — key only, no
   warning text, nothing to expand, absent afterwards. The
   synthetic fallback was then probed and implemented: on a warn
   state transition the plugin admits one synthetic notice with
   the full warning text (`delivery:"queue"`, `resume:false`),
   deduplicated per distinct warning state per session and
   re-armed on recovery. The notice is stored as a synthetic
   session message (desktop transcripts render synthetic
   messages; CLI print mode does not show it) and wakes one extra
   model step in the same execution — the dedup key prevents a
   notice loop (probed: exactly one synthetic, two hook
   evaluations, then idle). `observe`/`off` never send notices;
   in block mode the warn/blind transitions notify the same way,
   only the block action itself relies on its thrown error. Dedup
   is in-memory per plugin instance (a reload may repeat a notice
   for the same state) and excludes observed/validity timestamps
   (a new reset time does notify). A rejected admission retries
   on the next step; a timed-out admission is treated as possibly
   admitted and is not retried for the same state.
2. **Block error presentation** in TUI (CLI-proven in spike).
3. **Coverage**: tool-driven continuations still pass the context
   hook; a child/subagent session is gated identically; switching
   provider away and back (entry cleanup per §4.2); switching
   model within `opencode-go` remains gated.
4. **Entry lifecycle on the host**: session end/archive, plugin
   reload/disable (cleanup function), and behaviour when the
   plugin is removed while sessions persist.

Enforcement must not be *enabled* for the owner (beyond the
implementation smoke) until 1–3 pass or their limits are accepted
in writing by the owner at the §8 stop-point.

## 5. `/usage` fetching and cache (dead-cache protection)

### 5.1 Fetch path

- Reuse `fetchGoUsage` (`src/adapters/usage/go-usage.ts`) via a
  core `UsageFetcher` port; the plugin supplies the API key using
  the **same resolution rules as the CLI**, extracted into a shared
  adapter helper in the implementation session (§6.3): configured
  env name (`MODELTALLY_GO_API_KEY` default, double-T never read)
  first; credential-store token only for the default official URL;
  token held in memory only, never logged/printed/persisted.
  Spike did not touch a real token; the implementation smoke test
  verifies resolution returns *presence*, never the value.
- `fetchGoUsage` gains an optional `signal` (adapter change) so the
  plugin can enforce a hook time budget (proposal: 3 s end-to-end,
  see rule 8). Today its `FetchFunction` type cannot carry a signal
  — implementation must extend it without breaking CLI callers/tests.
- **Structured errors** (gate MED): `GoUsageError` gains a
  machine-readable `kind` (`unauthorized|forbidden|rate_limited|
   http_<status>|network|timeout|invalid_payload|invalid_url|invalid_key`) alongside the
  existing message (CLI behaviour/tests unchanged). Negative caching
  (§5.2 rule 6) and status reporting key on `kind`, never on parsing
  message text. Logging uses `kind` + sanitised fields only — never
  URLs with query/userinfo, headers, or error objects wholesale.
- HTTPS-only / loopback URL guard already exists in the adapter
  and is reused unchanged.

### 5.2 Cache port and freshness rules

Core defines the port; the plugin implements it with a JSON file
`~/.local/state/modeltally/usage-cache.json` (XDG state mirror per
`AGENTS.md`; `MODELTALLY_STATE_DIR`/`XDG_STATE_HOME` honoured by
the path helper). Atomic replace (temp file + rename, the
auto-compact precedent). In-memory snapshot is primary per plugin
instance; the file is cross-instance/cross-restart persistence.
Entry shape:

```json
{ "identity": { "endpointUrl": "https://…/usage",
                "keySource": "env:MODELTALLY_GO_API_KEY | credential-store",
                "sourceDbPath": "…", "credentialLabel": "Personal" },
  "snapshot": { "capturedAtMs": 0, "windows": [/* ProviderWindowUsage */] },
  "fetchedAtMs": 0, "expiresAtMs": 0,
  "lastError": { "kind": "rate_limited", "atMs": 0 } }
```

Freshness/death rules (core-enforced, unit-tested):

0. **Cache identity** (gate HIGH-1): an entry — positive *and*
   negative, file *and* in-memory — is usable only when its
   `identity` matches the current resolution context exactly:
   normalised, sanitised endpoint URL (no query string, no
   userinfo — a custom `goUrl` must never write credentials into
   the state file), key-source kind (the configured env
   **name**, or `credential-store`), source DB path and credential
   label when the store path is used. Mismatch ⇒ discard and
   refetch; never serve another account's/endpoint's snapshot
   (account A's 96% must not block B, nor clear B). The identity
   contains **no token and no token derivative** (no hash of the
   secret is stored — that would persist credential material).
   Residual risk stated honestly: in-place token rotation under
   the same source/label keeps the same identity; exposure is
   bounded by TTL/hard-staleness (rules 1–2) and accepted.
   Cross-location instances share the file but each enforces
   identity + ordering (rule 7) on every load/save.
1. **TTL** (proposal 300 s, option `usageTtlSeconds`): within TTL,
   serve cache, no fetch. Single-flight: concurrent hook calls
   share one in-flight fetch per instance.
2. **Hard staleness** (proposal 3600 s, `usageHardStaleSeconds`;
   validation requires `hard > ttl`, §7): past it, the snapshot is
   `unknown` for gating regardless of content. Between TTL and
   hard limit on fetch failure, serve stale **labelled stale with
   age** (warn entry shows age; block on stale-low is allowed —
   §4.3).
3. **Window-reset guard, incl. missing resets** (gate HIGH-2): the
   parser omits `resetsAtMs` when absent/invalid
   (`go-usage.ts`), so the guard must not assume it exists.
   - `resetsAtMs` present and `nowMs ≥ resetsAtMs`: window dead
     (rolled) ⇒ refetch; on failure that window is `blind` (§4.2).
   - `resetsAtMs` missing/invalid: window is `fresh_no_reset` —
     usable only while snapshot age < TTL (a just-fetched percent
     is a current observation even without a reset stamp); past
     TTL it becomes `blind`, and stale serving (rule 2) never
     applies to it. This applies identically to fresh responses
     and loaded cache entries (the evaluate step resolves window
     states, §4.2; the cache layer does not pre-filter).
   - `resetsAtMs ≤ capturedAtMs` on a fresh response: provider
     inconsistency ⇒ that window is `blind` immediately.
4. **Clock guard**: `fetchedAtMs > nowMs + small skew` (clock
   jumped backwards) ⇒ discard to `unknown`; `capturedAtMs` must
   equal fetch time from the same clock reading.
5. **Validation on load**: cached payload re-validated (windows
   present, percents finite in [0,100], identity shape valid)
   before use; discard a malformed file entry. A separately validated
   memory entry remains usable under the same identity and freshness
   rules. Refetch when neither supplies usable data.
6. **Negative caching**: failures cache only the structured error
   `kind` (§5.1) for a short interval (proposal 60 s, identity-
   bound per rule 0) to avoid a fetch storm per model call; an
   error never becomes percents. `unauthorized`/`forbidden`
   surface in the status tool as misconfiguration.
7. **Ordering / reconciliation** (gate MED): saves are monotonic —
   an entry overwrites only if its `fetchedAtMs` ≥ the stored
   entry's (a slow older fetch completing late must not clobber a
   newer observation); for negative-only entries use `lastError.atMs`.
   Compare only matching identities. A plugin-owned SQLite lock file
   serializes the file read, comparison and rename across processes.
   At TTL expiry, reconcile the separately validated disk and memory entries
   without replacing newer memory with older disk state.
8. **End-to-end deadline + best-effort I/O** (gate MED): one
   plugin hook deadline (default 3 s) covers key resolution, cache,
   fetch/body read, journal and entry operations. On expiry use
   already available matching cache state or `quota_unknown` (§4.3);
   no second disk read or deadline. A timed-out fetch cannot replace
   the cache later. Credential-store reads and state writes run off the
   hook thread; a pending journal/entry operation may finish after the
   hook returns. Late entry mutations are reconciled to the latest
   requested entry state. Cache and journal I/O failures remain best-effort.
9. **Offline**: with no network, rules 1–3 degrade snapshot →
   stale-labelled → `unknown`; gating follows §4.3. No fabricated
   zeros anywhere (parser already refuses missing windows).
10. Cross-instance races (multiple locations): ordering is governed
   by rule 7 (monotonic `fetchedAtMs`); duplicate fetches within
   one TTL across instances are possible and harmless.

`ctx.storage` was considered for the cache and rejected as primary:
spike proved round-trip only, not its scoping/persistence across
locations and restarts, whereas the file pattern is proven on this
machine by auto-compact and is inspectable/deletable by the owner.
The port keeps a future swap cheap.

## 6. Core changes

Order is binding (deep-audit P0): the §6.1–§6.3 core types and
extractions land first, with their §9 tests, before
`packages/opencode-plugin/` is created. The plugin session consumes
them through the ports; it must not reimplement key resolution,
recommend logic or gate decisions inline.

### 6.1 New pure use-case: quota gate (`src/core/quota-gate.ts`)

- Ports (in core, implemented by plugin adapters):
  `UsageFetcherPort.fetch(nowMs, signal?) → ProviderUsageSnapshot`;
  `UsageCachePort.load(identity, nowMs, ttlMs, negativeCacheMs)
  → CacheEntry | undefined`,
  `save(entry) → void` (entry types in core; file JSON shaping is
  the adapter's).
- `getGateSnapshot({fetcher, cache, identity, nowMs, ttlMs,
  hardStaleMs, negativeCacheMs, signal?})` — async orchestration
  implementing §5.2 rules 0–9 (identity check, TTL/stale serving,
  negative caching, monotonic save; single-flight and the deadline
  race live in the plugin instance, not core). Fetcher errors are
  returned as structured `kind`s (§5.1), never thrown raw messages.
- `QuotaSourcePolicy` (core type): per-provider required/optional
  window keys and which windows a provider's spend consumes; v1
  registers only Go (required `rolling`/`weekly`, optional
  `monthly`, §4.1). The decision function reads windows through
  the policy — no Go window key is hard-coded in it.
- `FlooredPercent` / `RemainingBound` (core types): one
  representation of a floored provider percent (value, `[lower,
  upper)` interval, remaining bound `100 − percent`, §4.2) shared
  by `reconcileWindows`, residual computation and the gate. The
  implementation session must align `residualFromProvider` to it:
  an observed residual carries the bound/interval, never an
  exact-looking remainder, and `report` labels the window it
  shows (tightest, or explicitly monthly). Two pins: for
  non-integer provider percents (the parser accepts them) the
  interval degenerates to the point value — bound arithmetic
  only, mirroring `reconcileWindows`' integer-only interval
  fields; and CLI alignment is **additive** — existing
  `remainingPercentScaled` report fields stay (documented as the
  bound's upper edge) while bound/interval fields are added, so
  no consumer silently breaks.
- `evaluateUsageGate({snapshot?, nowMs, thresholds,
   policy, ttlMs, staleAgeMs?})` — **pure**: resolves per-window states (§4.2) and
  returns `{decision: "allow"|"warn"|"block", tightestWindow?,
  remainingBoundsByWindow, windowStates, partialBlind,
   reason (stable string code), observedAtMs?, staleAgeMs?}`.
  `unknown` data ⇒ decision `allow` with reason `quota_unknown`
  (the plugin layers the §4.3 blind-entry behaviour by mode). The
   `gateActionFor` maps the pure decision to a session action. The
   plugin journals the pure decision in `observe`, with no session action (§4.1).
- `GateEvaluationRecord` (core type, journal `v: 1`): exactly the
  §4.1 field set plus `mode` (which distinguishes hypothetical
  observe decisions from actual warn/block ones) — nothing more.
  A pure builder stamps it from an evaluation result; the plugin's
  file writer only serialises it.
  `summarizeGateEvaluations(records)` (pure, status tool consumer):
  counts by mode/decision/reason, per-(provider, model) would-warn /
  would-block counts, minimum remaining bound per window,
  blind/stale/unknown shares, first/last timestamps.
  `replayWouldDecisions(records, {warn, block})` (pure): reapplies
  alternative thresholds to each record's stored bounds/states —
  window states are historical facts of the evaluation moment and
  replay varies thresholds only; no fetch, no sidecar read.
- Exported via `src/index.ts`. No Plugin-API types anywhere in
  `src/core`/`src/domain` (invariant test §9).

### 6.2 Recommend extraction (status tool only; not a gate input)

`computeRecommendations(outcomes, nowMs, {taskClass?, manualOnly?})`
moves verbatim from `src/cli/main.ts` (today lines ~1416–1525:
per-message-signal dedup, manual-supersedes-automatic, cap 50,
90d half-life, `advise` iff ≥2 successes and ≥50% effective weight
and `effTotal>0`) into `src/core/recommend.ts`; the CLI calls it and
existing CLI tests must pass unchanged. The plugin status tool may
then show groups with their `shadow`/`advise` labels intact.
Extraction is not purely verbatim: it must also fix the known
task-class defect (deep audit D5). Automatic outcomes carry
`taskClass: null`, so a `--task-class` filter currently drops
automatic failures entirely, and "can block advise" holds only
for the unlabelled group. The extracted core function must
therefore (a) keep untagged automatic outcomes visible as a
separate per-(provider, model, variant) aggregate across classes
(failures, successes and total counted; `untaggedFailures`),
never silently filtered away, and (b) the
CLI/status tool link them to groups by exact `providerId`, `modelId`
and `variant` in each group's optional `untaggedFailures` field.
This is evidence, not a change to the group's `advise` calculation.
Giving automatic signals a real task class
(classifier/source) remains an owner decision (deep-audit open
question 3) and is out of scope here; until then the README and
auto-signals design must not claim per-class blocking.
**No enforce decision reads this in v1** (§TL;DR 6). If a future
session wants recommend-driven redirect via `model.resolve`, that
is a new design gate (and the point where the plan permits a
targeted Savant old-session check).

### 6.3 Adapter/plumbing extractions

- `resolveGoUsageApiKey({config, env, sourceDbPath})` extracted
  from CLI inline resolution (~lines 960–986) into
  `src/adapters/usage/key.ts`, shared by CLI and plugin, semantics
  unchanged (env-first; store token only for the default URL;
  double-T normalised, never read). It returns the key for
  in-memory use plus identity metadata (`keySource`,
  `credentialLabel?`, sanitised `endpointUrl`, §5.2 rule 0) so the
  plugin cache identity can be built without persisting secrets;
  the credential-store reader must be extended to expose the
  label it selects (today it returns only the token). Status and
  logging paths receive presence/kind metadata only, never the
  secret value (§9.4).
- `fetchGoUsage` optional `signal` passthrough (back-compatible),
  and `GoUsageError.kind` structured classification (§5.1) with
  messages unchanged.
- **Plugin-side resolution (v1, explicit)**: the plugin does **not**
  read `modeltally.jsonc`. Usage URL and key-env name are plugin
  options (`goUrl?`, `apiKeyEnv?`, §7) defaulting to the CLI's
  defaults, so the shared `resolveGoUsageApiKey` helper takes those
  two values as its config input. Source-DB path for the credential
  store and status tool is resolved with the existing pure
  `resolvePaths` (env/XDG candidates from the plugin process
  environment + location directory as cwd); the CLI-only
  `opencode db path` subprocess step is **not** reproduced in the
  plugin (a `dbPath?` option overrides). Divergence from CLI config
  is possible by design in v1 and documented in the install notes.
- Path helper for the XDG **state** dir alongside the existing
  data-dir resolution in `src/adapters/fs/path.ts`
  (`MODELTALLY_STATE_DIR`/`XDG_STATE_HOME`/`~/.local/state`),
  pure-function style like its siblings.
- Plugin opens the sidecar **only** for the status tool, always
  `{create:false, readOnly:true}`; missing sidecar ⇒ tool reports
  `sidecar unavailable`, gating unaffected.

### 6.4 Explicit non-changes

No schema/layout change; no new sidecar tables; plugin writes
**nothing** to sidecar in v1 (including no `decision_journal`
events and no residual observations — a future
`recordEnforcementDecision` core use-case is out of scope; Q5 is
resolved for v1 by the plugin evaluation journal below).
The evaluation journal (§4.1, appended in warn/block/observe) is
a plugin-owned state file, not sidecar data: no layout change,
deletable without consequence, and its record shape/aggregator
live in core (§6.1) while IO stays in the plugin. It is the v1
record of enforcement decisions (actual in warn/block,
hypothetical in observe) — the only calibration/audit trail the
gate path has. Journal contents obey the §4.1 write criteria —
plugin-consumable evaluation inputs nowhere else persisted,
never a copy of sidecar/cache contents;
no config-file (`modeltally.jsonc`) changes required (plugin
options live in OpenCode config, §7); thresholds are options, and
changing shipped defaults later follows the project rule
(separate commit). **Host-version policy**: the plugin supports
the spike-tested host `2.5.1`; at `setup` it checks
`ctx.app.version` and, on mismatch, loads **inert** (no hooks,
status tool reports the version drift, calls fail open) rather
than guessing API compatibility. Supporting a new host version
requires re-running the §4.4 smoke and bumping the supported
version explicitly.

## 7. Package shape and installation (implementation session)

```
packages/opencode-plugin/
  package.json          # name: modeltally-opencode-plugin (private),
                        # exports: { ".": "./src/index.ts" },
                        #   devDep: @opencode/plugin (types/define),
                        #   peer-ish runtime: host-provided on 2.5.1 (spike2)
  src/index.ts          # Plugin.define (or plain export), setup():
                        #   resolve+validate options, build ports
                        #   (file cache, fetcher+key, status-tool reads),
                        #   register context hook + status tool, cleanup
  src/file-cache.ts     # UsageCachePort impl (atomic JSON file, §5.2)
  src/state-writer.ts   # serialized file writes off the hook thread
  src/credential-worker.ts # read-only credential fallback off the hook thread
```

- **Core imports**: plugin TypeScript imports the repo core by
  relative path (`../../../src/index.js`,
  `../../../src/adapters/usage/go-usage.js`, …) exactly as the
  spike proved at runtime against `dist/`; at typecheck time the
  root `tsconfig.json` gains `packages/opencode-plugin/src/**` so
  `npm run verify` typechecks the plugin, and the `lint` script is
  extended from `eslint src tests` to include
  `packages/opencode-plugin/src` (today's script would silently
  skip it). Runtime entry is the TS
  source (OpenCode's loader transpiles `.ts`, per docs examples);
  **fallback recorded**: if TS-entry loading of the core import
  graph misbehaves in the implementation spike, fall back to the
  spike1-proven shape — a compiled JS entry (`npm run build`
  output under `dist/packages/opencode-plugin/...`) pointed to by
  `exports`, with its relative imports resolved and **tested from
  the actual installed package directory** (clean build → point
  OpenCode at `packages/opencode-plugin` → plugin loads and hooks
  fire; acceptance test, §9). This is implementation step 1, not a
  design fork — but whichever entry ships, the clean-install load
  manual smoke remains the acceptance check. Separately, after
  `npm.cmd run build`, `npm.cmd run verify:plugin-compiled` imports
  and checks the compiled server entry; it does not exercise the
  installed TS entry or the OpenCode loader.
- **Options** (OpenCode config object form), validated before any
  hook registers; invalid ⇒ plugin loads inert (status tool reports
  why), calls fail open. No `providers` option in v1 — gating is
  fixed via the core-registered Go `QuotaSourcePolicy` (§6.1);
  a later provider is a new policy/adapter behind the same gate,
  not a gate rewrite. Missing options select defaults; invalid
  containers and unknown options are rejected.

  | Option | Rule |
  |---|---|
  | `mode` | required-ish: `"warn"` default; enum `warn\|block\|observe\|off` |
  | `warnRemainingPercent` | finite, `0 < warn ≤ 100` (default 20) |
  | `blockRemainingPercent` | finite, `0 ≤ block < warn` (default 5) |
  | `usageTtlSeconds` | integer, `10 ≤ ttl ≤ 86400` (default 300) |
  | `usageHardStaleSeconds` | integer, `ttl < hard ≤ 604800` (default 3600) |
  | `hookBudgetMs` | integer, `100 ≤ budget ≤ 30000` (default 3000) |
  | `goUrl?`, `apiKeyEnv?`, `dbPath?` | §6.3 resolution inputs; passed through the shared helpers' own validation (HTTPS guard reused) |

  Default mode when the plugin is installed: **`warn`** (safe
  rollout) unless the owner explicitly installs `{mode:"block"}`
  after the §8 decision.
- **Install for the owner** (architecture.md flow): build the repo,
  add one entry to global `~/.config/opencode/opencode.jsonc`:

  ```jsonc
  { "plugins": [{
      "package": "C:/path/to/modeltally/packages/opencode-plugin",
      "options": { "mode": "observe" } }] }
  ```

  Verify with `opencode plugin list` (shows `modeltally` local) and
  a smoke `run`. Disable/rollback: remove the entry or add
  `"-modeltally"`; delete the cache file to reset state. Nothing
  else is touched; the plugin never edits OpenCode config itself.
- **Plugin id**: `modeltally`. Server part only in v1 (no TUI/GUI/
  RPC parts); a future status panel would be a separate part.

## 8. Stop-point: the owner's one decision

Q1 was resolved below; activation still requires the §4.4 checks.
The two alternatives, exactly as they would ship:

- **(A) Block** — in block mode, when the known remaining bound on
  the tightest Go window is ≤ the block threshold, the next primary
  model call is aborted before dispatch with a clear quota error
  (window, remaining bound, reset time, how to proceed: switch to a
  model **outside `opencode-go`**, wait for reset, or disable).
  Warn band still warns first. Unknown data (no token, fetch
  failure, cache too old) **fails open** with an "enforcement
  blind" entry (model-visible; user-visible subject to §4.4) —
  block mode never bricks sessions on an outage. Risk: a wrong
  threshold or a provider percent surprise stops work mid-task
  until the owner switches model or disables the plugin.
- **(B) Warn only** — calls are never aborted. Crossing the warn
  threshold puts a keyed quota entry in the session (remaining
  bound, reset, staleness) and tells the model; the entry
  disappears when quota recovers. Honest limitation (gate HIGH-3):
  spike proved the entry reaches the **model**; that the **user**
  sees it in CLI/TUI must be verified before activation (§4.4) —
  if no reliable user surface exists, warn may be model-visible
  only, and that limitation is part of choosing (B). Risk: an
  inattentive loop can still spend the window dry — the provider's
  own limit is then the only backstop.

- **(C) Observe (added by owner request, 2026-12-15)** — no actions
  at all in the session: the gate evaluates every primary Go call
  and journals the hypothetical decision (plugin state only,
  §4.1 write criteria), but never writes an
  entry, never prompts the model, and never throws. The status
  tool shows what *would* have fired. Intended use: calibrate
  thresholds/visibility on real usage before arming (B) or (A);
  also the safe first install step. It is a config choice like
  (A)/(B); the recorded default below remains (B).

Recommendation recorded for the gate to challenge: ship (B) first
with the status tool, gather real threshold experience, then enable
(A) by config if teeth are wanted.

**Decision (Q1, resolved 2026-12-15):** the owner delegated this
choice to the main session. **Chosen: (B) warn-only as the default
install mode; (A) block retained as opt-in config.** Grounds:
(a) block's blow-up is irreversible mid-task while warn visibility
is being verified (§4.4) — a wrong threshold in block mode stops
work until manual intervention; (b) fail-open-on-unknown (§4.3)
already limits block's teeth exactly when data is bad, so the
default buys little hard protection for its risk; (c) warn-first
collects real threshold/visibility experience on the owner's own
clients, after which enabling block is a one-line config change
with evidence. That evidence exists only because the evaluation
journal (§4.1, all armed modes) persists every warn/block
decision input for counting and replay; an earlier §4.3 wording
("retained only in memory") contradicted this and is corrected. Block-mode machinery is still designed and tested
in the implementation session (§9) — it is simply not armed by
default.

## 9. Tests the implementation session must add

Pure/core (no OpenCode process):

1. `evaluateUsageGate`: allow/warn/block boundaries per window;
   tightest-window selection; **the full §4.2 decision table** pinned
   (usable / fresh_no_reset / blind × required/optional monthly,
   mixed known-low+blind, `partial_blind` labelling, all-blind ⇒
   `quota_unknown`); floored-bound semantics (`remaining bound =
   100 − percent`, incl. non-integer percents and just-above-
   threshold cases); invalid thresholds rejected. Core alignment
   pins (§6.1): `residualFromProvider` carries the bound/interval,
   never an exact-looking remainder, and `report` labels the
   window it shows (tightest, or explicitly monthly). Non-integer
   percents pin to a degenerate interval (bound arithmetic only);
   CLI report fields are additive (`remainingPercentScaled`
   retained, documented as the upper edge).
2. `getGateSnapshot` with fake fetcher/cache: TTL hit (no fetch),
   TTL miss refetch, fetch-failure stale serving within hard limit
   (labelled), past-hard-limit ⇒ `unknown`, window-reset death,
   **missing/invalid `resetsAtMs` on fresh and cached entries**
   (fresh-only usability), `resetsAtMs ≤ capturedAtMs` blind,
   clock-backwards discard, malformed cache discard, **identity
   mismatch discard (endpoint/key-source/source-db/label switch,
   incl. negative entries)**, **monotonic save (late older fetch
   cannot clobber newer)**, negative cache on structured
   unauthorized/rate-limited kinds (no percents fabricated, no
   fetch storm), cache I/O failure preserving a valid fetch.
3. `computeRecommendations` extraction: existing CLI recommend
   tests unchanged and green; unit pins for dedup/supersede/cap/
   decay/`effTotal>0` carried over, plus pins for the §6.2
   untagged-failure aggregate: automatic failures are not dropped
   by a task-class filter and are reported per
   (provider, model, variant).
4. Key resolution extraction: env-first, store-only-default-URL,
   double-T normalised, custom URL never receives store token.
5. Invariant: no `@opencode/plugin` import anywhere under
   `src/core` or `src/domain` (source scan test).
6. Sidecar untouched: gate path with a temp sidecar present/absent
   creates/writes nothing (file hash/mtime + read-only open proof).
6a. Evaluation journal core: `GateEvaluationRecord` shape pinned
   to exactly the §4.1 fields plus `mode` (no sessionID, no
   percent/`resetsAt`/status strings, no token counts, no text
   fields); `summarizeGateEvaluations` counts by
   mode/decision, minima and shares;
   `replayWouldDecisions` under shifted thresholds incl. blind
   records (replay varies thresholds only).

Plugin wiring (fake ctx, no server):

7. Fake `PluginContext` capturing registrations: context hook
   registers scoped to `opencode-go` only, plus the lightweight
   unscoped cleanup hook (§4.2); mode `off` registers no gate hook;
   invalid options (incl. unknown keys, `hard ≤ ttl`, out-of-range
   numbers) ⇒ inert + reported; host-version mismatch ⇒ inert.
8. Hook behaviour with temp cache + fake fetcher: warn ⇒ entry
   put with keyed content + no throw; block ⇒ blocked entry put
   then throw with window/remaining-bound/reset in message;
   allow-after-warn ⇒ entry removed; **provider-switch-away ⇒
   unscoped hook removes entry; setup cleanup ⇒ removes marked
   entries**; unknown in block mode ⇒ blind entry + no throw;
   internal port exception ⇒ caught, logged (kind-only), allowed;
   **`observe` mode ⇒ no entry put/remove, no system push, no
   throw at any hypothetical decision** (one journal record
   appended per §4.1, as in warn/block; journal write failure
   swallowed, hook unaffected); **warn/block ⇒ one journal
   record per evaluation** (actual decision + `mode` recorded;
   write failure swallowed, entry/throw behaviour unaffected);
   **journal rotation** at the size cap keeps the newest records
   and never blocks the hook; **hung fetcher ⇒ deadline race proceeds
   fail-open** and a late
   completion cannot regress the cache (rule 7).
9. Status tool returns a cache-only quota evaluation + recommend
   groups (or `quota_unknown`/`sidecarUnavailable`) and writes nothing.
   It exposes the pure `wouldDecision` and the selected mode's
   `decision`; in
   `observe` mode it additionally returns the journal summary
   (`summarizeGateEvaluations`: would-warn/block counts per model,
   minimum remaining bounds, blind/stale shares) plus the last
   hypothetical decision (`lastHypotheticalDecision`, null with no
   observe records). With an empty journal the current evaluation
   still uses only the cache, with no network fetch.

Manual smoke (implementation session, Temp worktree only, archived
sessions): **clean build → configure the plugin by its installed
package path → `opencode plugin list` shows it loaded and hooks
fire** (the §7 acceptance test for whichever entry shape ships);
tiny runs prove block-before-dispatch in CLI; the full §4.4
prerequisites (user visibility CLI+TUI, continuations, subagent,
provider switch, entry lifecycle, TUI error presentation) checked
and recorded — or their limits explicitly accepted by the owner.
`npm.cmd run verify` green before commit; threshold-default
changes, if any, separate commit.

Spike artefacts (worktree, probe logs, temp sidecar, installed
spike2 `node_modules`) are deleted at the end of **this** design
session; the branch `spike/plugin-enforce-20261215` is removed with
the worktree. Nothing from the spike is committed.

## 10. Gate record

- Reviewer: **fresh Terra session `ses_d8601ba47ffedbXI1Gt0TsFDm0`**,
  exact model+effort **`openai/gpt-6.1-terra#high`**, 2026-12-15.
  **Verdict: NEEDS FIXES** (3 HIGH, 5 MED, 1 LOW). Model
  re-measured 2026-12-15 before the gate (§2.1): Savant/Beam
  `opencode-go` entries cost `$0`; Terra's `openai` entry publishes
  no cost (`cost: []`). The task names Terra explicitly for this
  gate; effort `#high` per project rule (no xhigh/max for a routine
  gate). Luna/Beam are not pulled into the plugin topic; Savant's
  old session is not continued because v1 enforce does not depend
  on recommend/outcomes (§6.2).
- Disposition (each finding reproduced by the main session against
  code/doc before editing — all nine confirmed real):
  HIGH cache identity → §5.2 rule 0 (identity tuple, no token
  derivative, residual rotation risk stated);
  HIGH missing `resetsAt` → §5.2 rule 3 + §4.2 window states
  (`fresh_no_reset` usable only within TTL, else `blind`);
  HIGH warn visibility → promises tempered (§§2.4, 3, 4.1, 8) and
  §4.4 pre-activation verification prerequisites incl. synthetic
  fallback probe;
  MED coverage/subagents → §4.1 bounded claims + "outside
  `opencode-go`" way-out + §4.4 smoke items;
  MED partial windows → §4.2 single decision table (`partial_blind`)
  + §9 pinned tests;
  MED races/timeout → §5.2 rules 7–8 (monotonic save, deadline
  race, best-effort I/O) + §5.1 structured error kinds;
  MED entry lifecycle → §4.2 (unscoped cleanup hook, setup
  cleanup, blocked-entry transition, validity line);
  MED options/packaging → §7 (validation bounds table, no
  `providers` option, lint extension, §6.3 plugin-side resolution,
  §6.4 host-version inert policy, clean-install acceptance test);
  LOW quantization → §4.2 bound labelling + non-integer handling +
  boundary tests.
  The reviewer could not independently verify the (by design,
  deleted) spike artefacts; §2 remains bounded to installed
  2.5.1 observations, and §4.4 requires re-verification at
  implementation time regardless.
  Post-gate owner addition (2026-12-15): `observe` mode (§4.1,
  §8C) — additive mode over the unchanged pure decision, covered
  by §9 items 8–9; no re-gate (owner-requested, no core semantics
  change).

## 11. Open questions

- **Q1 (RESOLVED 2026-12-15 by main session under owner
  delegation): warn-first default; block opt-in by config.** (§8.)
  `observe` mode added by owner request the same day (§8C); the
  default is unchanged.
- **Q2 (thresholds):** defaults warn ≤20% / block ≤5% *remaining
  bound* (§4.2) — owner-tunable options; confirm or adjust at install.
- **Q3 (cache):** TTL 300 s / hard staleness 3600 s / negative
  cache 60 s / hook budget 3 s (§5) — proposals, options-tunable.
- **Q4 (windows):** gate on tightest of rolling/weekly/monthly
  (proposed) vs monthly only. Tightest is stricter and matches
  provider 429 behaviour (any window can throttle).
- **Q5 (journal) — RESOLVED for v1 (deep-audit P0-5):**
  enforcement evaluations in warn/block/observe are recorded in
  the plugin-owned evaluation journal (§4.1); the sidecar still
  receives nothing in v1. A sidecar `recordEnforcementDecision`
  use-case remains deferred future work requiring its own layout
  decision.
- **Q6 (compaction/title spend):** v1 gates primary requests only;
  compaction hooks could warn/block later. Title spend is small
  but its model may differ — accepted limitation.
- **Q7 (redirect mode):** `model.resolve` switching to a cheaper
  same-provider model is possible (spike-proven) but experimental
  and recommend-dependent; deferred until advise-grade evidence
  exists.

## References

- `src/adapters/usage/go-usage.ts` — `/usage` fetch/parse, URL guard.
- `src/adapters/usage/credential-token.ts` — credential-store token read (read-only).
- `src/core/reconcile.ts` — floored provider percents, coverage, windows.
- `src/core/plan.ts` — residual types (`observed|estimated|unknown`).
- `src/cli/main.ts` — recommend inline logic (§6.2 extraction source),
  usage key resolution (§6.3), report residual save (plugin must not reuse).
- `src/adapters/sidecar/sidecar.ts` — `openSidecar` read-only mode.
- `src/adapters/fs/path.ts` — XDG path resolution patterns (§6.3).
- `docs/architecture.md` — plugin invariants, install flow, gates.
- `docs/research/partial-pricing.md` — session-2/3 design+gate format precedent.
- OpenCode V2 plugin docs (installed 2.5.1): plugin server/hooks,
  context, permission and event references.
