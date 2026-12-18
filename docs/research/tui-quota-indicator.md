# TUI/GUI quota indicator — spike + design

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Status: **analysis + plan, partially implemented** — Phase 2 (desktop
GUI pill) shipped in PR #8 (`4213bc8`); DeepSeek/audit follow-ups
(handler policy, toned icon, privacy eligibility) are on PR #10
(`feat/indicator-followups`, synced 2026-12-16 incl. `3d55be1`:
cache-first handler with bounded rate-limited recovery fetch);
TUI surface remains Phase 3. Written against branch `feat/plugin-synthetic-notice`
HEAD `2887c40`, host OpenCode `2.5.1`, `@opencode/plugin` `2.5.1` as
installed in `node_modules/@opencode/plugin/dist`. Companion to
`docs/research/plugin-enforce.md` (the gate design; cited below as
plugin-enforce §x). A throwaway probe ran 2026-12-16 under
`Temp/opencode/mt-indicator-probe-20261216/` and was deleted afterwards;
its results are recorded in §2.3. Everything not backed by types, repo
code, or that probe is marked **unverified** and routed to a Phase-0
spike (§6). Re-checked 2026-12-16 by the project's Beam session
(`beam-contributor#high`, read-only, spot-checks against installed
`@opencode/plugin` 2.5.1 types): **ACCEPT WITH CHANGES** — no hard
factual contradictions found in the sampled SDK surfaces; the
Phase-0 spikes (S-TUI-1/2, S-GUI-1/2) are treated as mandatory
gates, not options, and the cache-only/server-publisher boundary
and inert-on-drift rules stand.

Owner request being analysed: show the quota limit (remaining percent,
as digits or a small ring/donut) in the composer footer window — the
row with the agent selector ("Build") and the model selector in the
desktop-app screenshot — and, more generally, make such an indicator
feasible per host surface (terminal TUI, desktop GUI, web) and
changeable/rebuildable later without touching the gate.

## TL;DR recommendation

1. **It cannot be "just a line in the current plugin."** The shipped
   plugin (`packages/opencode-plugin/src/index.ts`, server part only,
   exports `{ ".": "./src/index.ts" }`) runs in the server process.
   Its context (`dist/promise/plugin.d.ts` `Context`) has hooks,
   tools, storage and RPC — **no rendering API at all**. Rendering
   lives in *separate part files* loaded by *different hosts* through
   *different SDKs*: a TUI part (`dist/tui/*`, `@opentui/solid`,
   terminal process) and a GUI part (`dist/gui/*`, Solid DOM, desktop
   Electron windows + optional main process), each resolved as its own
   entrypoint by `Host.resolve` (`dist/host.d.ts` `Entrypoints`:
   optional `server`/`tui`/`rpc`/`gui`). §1.
2. **The screenshot surface is the desktop GUI, not the TUI.** The
   TUI slot `prompt.footer.status` (`dist/tui/context.d.ts` `SlotMap`)
   exists only in the terminal TUI. The desktop GUI has its own,
   closed `SlotMap` (`dist/gui/registries.d.ts`: `window.bottom`,
   `session.header`, `session.location.menu`, `session.panel.end`) —
   **no `prompt.footer`**, and no slot for the agent/model selector
   row. The nearest sanctioned GUI spots are `ComposerPill` (a pill
   *above* the composer, floating over the timeline), `TitlebarItem`,
   the `session.header` slot and a side `Panel`. Exact-row injection
   is not offered by the 2.5.1 types. §3.2.
3. **The data bridge exists and is probe-proven.** The server part can
   publish state over plugin RPC (`ctx.rpc.register(definition,
   handlers)` + `registration.events.emit`, `dist/promise/rpc.d.ts`);
   any client holding an `OpenCodeClient` — TUI part (`ctx.client`)
   and GUI part (`ctx.client`, `ctx.servers.get(id).client`) alike —
   can call it (`client.rpc(def).method(...)`) and subscribe to its
   events (`client.rpc(def).events.on(...)`). Verified cross-process
   on 2.5.1 in the 2026-12-16 Temp probe (§2.3): method reply and a
   `rpc.mt-probe.changed` event both delivered. UI parts therefore
   never fetch `/usage`, never resolve a key, and never come near a
   credential (§4).
4. **Architecture: one pure core model, one publisher, thin surface
   adapters.** (a) New pure versioned `QuotaIndicatorState` in core,
   built from the existing `GateEvaluation` (plugin-enforce §6.1) —
   UI parts render it, never recompute the gate. (b) Server part is
   the primary source (RPC method + push event, cache-first reads
   like the status tool, with one bounded rate-limited recovery
   fetch when the cache has no usable snapshot — PR #10); host
   `experimental.usage.limits` and the cache file are labelled
   fallbacks only. (c) Surface adapters: existing synthetic notice
   (server, unchanged), TUI slot claim, GUI `ComposerPill`. Adding or
   replacing a surface touches neither core nor the other adapters.
   (d) One options object reaches all parts; gate-affecting options
   are validated by one shared pure validator and *published* by the
   server inside the state payload; UI-local style options are
   cosmetic. (e) Staleness death rules are reused, at render time,
   from plugin-enforce §5.2 — blind/stale renders as unknown, never
   as a fabricated 0%/100%. §§4–5.
5. **Verdicts per surface:** terminal TUI — feasible by types,
   render runtime **probe-needed** (S-TUI-1); desktop GUI pill —
   feasible by types, bundle loading **PASS** via global-config
   registration + server restart (§2.4);
   web GUI — **uncertain** (types contradict each other, S-GUI-2);
   CLI print — not feasible by design (status tool only); RPC data
   bridge — **feasible, probe-proven**. Decisions for the owner are
   collected in §8 (first surface; publishing while `off`; unknown
   presentation; digits vs ring in v1).

## 1. Why this is not a line in the current plugin

### 1.1 Parts, entrypoints, processes

`Host.resolve(target)` (`node_modules/@opencode/plugin/dist/host.js`,
read in full; resolution rules re-verified by execution in §2.3) maps
a plugin package to up to four entrypoints:

| Part | Resolution rule (host.js) | Loaded by | SDK entry |
|---|---|---|---|
| server | exports `"./server"` else `"."`; unnamed dir: root `server` else `index` | server process | `@opencode/plugin` (`Plugin.define`, promise ctx) |
| tui | exports `"./tui"`; unnamed dir: root `tui` | terminal TUI process | `@opencode/plugin/tui` (`Plugin.define({id, setup})`, `dist/tui/plugin.d.ts`) |
| rpc | exports `"./rpc"`; unnamed dir: root `rpc` | server (RPC handlers are registered from the server part via `ctx.rpc.register`; a standalone rpc entry is a further shape — **unexplored, not needed**) | `@opencode/schema/rpc` definitions |
| gui | exports `"./gui-experimental"`; unnamed dir: root `gui-experimental.cjs`/`.js` only (regex `/\.c?js$/`); the file is evaluated as **CommonJS text** — "a TypeScript source or an ES module is never a GUI entry" (host.js comment) | desktop app: default export per window/renderer; `main` export in the Electron main process (`dist/host.d.ts` `Entrypoints.gui` doc; `dist/gui/plugin.d.ts` `Definition.setup`/`main`) | `@opencode/plugin/gui` (separate `Plugin.define`) |

The current package resolves to server only. Executable proof
(§2.3): `Host.resolve({directory: "…/packages/opencode-plugin"})`
returned exactly `{server: "…/src/index.ts"}` — no `tui`, no `gui`
keys. Adding a visible indicator therefore means adding part files,
new `exports` entries, and (for GUI) a build step — a packaging
change (§6, Phase 3), not a line in `index.ts`.

Three consequences follow structurally:

- **Different contexts, no shared imports.** The TUI part gets
  `dist/tui/context.d.ts` `Context` (`client`, `data`, `storage`,
  `ui`, `theme`, `keymap`, `renderer`); the GUI window part gets
  `dist/gui/context.d.ts` `Context`/`SetupContext` (registries via
  `ctx.add`, `ctx.client`, `ctx.storage`, `ctx.servers`, …) and the
  GUI main part gets `dist/gui/main.d.ts` `MainContext`. The server
  part's `setup(ctx)` closure (hook state, cache, journal, key memo
  in `packages/opencode-plugin/src/index.ts`) is **not reachable**
  from either UI part. Any shared logic must move down into pure
  core (`src/core/*`, zero Plugin-API imports — the standing
  invariant, plugin-enforce §6.1) or a shared pure module both parts
  can import.
- **Different lifecycles.** Server part: once per server/location.
  TUI part: per TUI process, with documented hot reload
  (`storage.memory` "survives plugin hot reloads"; `store` "survives
  hot reloads and TUI restarts"). GUI window part: once **per
  desktop window**; GUI main part: once per app. Reloads are
  independent per surface — a UI part can restart while the server
  part (and its in-memory notice dedup, plugin-enforce §4.4) lives
  on, and vice versa. The indicator must therefore be *re-derivable
  on demand* (a `getIndicator` RPC method), not only pushed once.
- **Different rendering stacks.** TUI: `@opentui/solid` JSX into a
  terminal grid (text cells; a "ring" can only be glyphs/braille).
  GUI: Solid DOM (`solid-js` JSX, `ctx.ui.*` host components) —
  a ring is trivial SVG/CSS **where JSX is allowed**, but see §3.2
  for which GUI contributions accept arbitrary JSX and which accept
  only label/icon/tone.

### 1.2 What the server part can and cannot do today

Already shipped (verified in `packages/opencode-plugin/src/index.ts`
at HEAD `2887c40`): `session.hook("context")` gate with
`warn`/`block`/`observe`/`off` modes keyed entry `modeltally-quota`;
synthetic user-facing notice on warn transitions
(`ctx.session.synthetic`, `delivery:"queue"`, `resume:false`,
deduplicated per distinct warning state — plugin-enforce §4.4 probe
results); `modeltally_status` tool whose `buildStatus()` is
**cache-only** (`snapshotFromCacheEntry`, never fetches — the pattern
the RPC `getIndicator` was built on; as shipped in PR #10 it is
cache-first and, only when the cache has no usable snapshot (missing
or hard-stale), runs one bounded recovery fetch via the shared
single-flight gate path, rate-limited to ≤ once per 60 s, publishing
the result and writing no journal record, so an idle window no longer
shows `quota ?` forever); host-version pin
`SUPPORTED_HOST_VERSION = "2.5.1"` with inert-on-drift. None of
these renders into any composer: the keyed entry reaches the model
always and the user only as a one-time collapsed
"Инструкции обновлены api/modeltally-quota" announcement (desktop),
the synthetic notice reaches desktop transcripts but not CLI print
(plugin-enforce §4.4). That invisibility is precisely the gap the
owner's request targets — and closing it needs UI parts, per §1.1.

## 2. Evidence base and confidence discipline

### 2.1 Sources actually inspected

- Repo: `AGENTS.md`; `docs/research/plugin-enforce.md` (all 1120
  lines); `src/core/quota-gate.ts` (`evaluateUsageGate`,
  `snapshotFromCacheEntry`, `validatedUsageCacheEntry`,
  `gateActionFor`, `GO_QUOTA_POLICY`); `packages/opencode-plugin/
  src/index.ts` (708 lines) and `src/file-cache.ts`
  (`FileUsageCache`/`GateJournal`); `packages/opencode-plugin/
  package.json` (exports `{".": "./src/index.ts"}`, devDep
  `@opencode/plugin 2.5.1`); `tests/integration/plugin-gate.test.ts`
  head (fake-ctx registration-capture harness).
- SDK (installed 2.5.1, `node_modules/@opencode/plugin/dist`):
  `host.d.ts`/`host.js`; `tui/{index,plugin,context,solid}.d.ts`;
  `gui/{index,plugin,context,core,registries,host-apis,main,
  declarations,solid,reactive,vite}.d.ts`;
  `promise/{plugin,session,storage,event,rpc,index}.d.ts`;
  `storage.d.ts`. Dependencies' types: `@opencode/client` promise
  API (`client.d.ts`, `generated/{client,types}.d.ts`, `rpc.d.ts`)
  and `@opencode/schema` (`rpc.d.ts`, `usage-limits.d.ts`).
- Runtime: `opencode --version` → `2.5.1`; desktop app `2.5.1`
  present and running on this machine (process path
  `…/Programs/ai.opencode.desktop/OpenCode.exe`, bundled CLI
  `…/Roaming/ai.opencode.desktop/cli/2.5.1-x64/`) — observed
  2026-12-16, read-only. No desktop window was driven by this
  session.

### 2.2 Confidence scale

**Types** = present in read `.d.ts` with the stated shape (high
confidence the SDK *declares* it; says nothing about runtime).
**Probed** = executed 2026-12-16 in Temp and observed. **Unverified**
= plausible from types/docs but not executed — every such claim is
routed to a numbered Phase-0 spike in §6 with pass/fail criteria.
Slot/registry *existence* in a future host version is never assumed:
each part pins `2.5.1` and goes inert on drift (§5d), mirroring
plugin-enforce §6.4.

### 2.3 Temp probe results (2026-12-16, deleted after)

Throwaway dir `Temp/opencode/mt-indicator-probe-20261216/`: a
project-local probe server plugin (`mt-probe`) registering one RPC
method + one event, a fake named package, a fake unnamed package,
and two node scripts. No repo file was touched; the probe server
process was killed and the directory removed (port verified free).

1. **`Host.resolve` rules — probed, pass.** Real modeltally package
   → `{server}` only. Named fake with exports `"./tui"` and
   `"./gui-experimental": "./gui-experimental.cjs"` → all three
   parts resolved. Unnamed dir with root `server.js`/`tui.js`/
   `gui-experimental.cjs` → all three resolved. Confirms §1.1 and
   the packaging target in §6 Phase 3 (exports keys `"./tui"` and
   `"./gui-experimental"` → `.cjs` file).
2. **Server↔client RPC bridge — probed, pass.** Against a locally
   spawned `opencode serve` (2.5.1) with its printed one-run
   password (host infra auth, Basic `opencode:<password>`; the value
   is not recorded here and died with the process), an external
   `@opencode/client` `OpenCode.make()` client — the same client
   shape TUI/GUI parts receive as `ctx.client` (types) — did:
   `server.info()` → version `2.5.1`; `client.rpc(def).ping({}, {
   location})` → `{pong: true, version: "2.5.1"}`; and received the
   handler-emitted event `rpc.mt-probe.changed` with
   `data {n: 42}` via `rpc.events.on(...)`. **Location scoping is
   real**: calls needed an explicit `location` matching the
   plugin's location, and the first ~1–2 attempts returned
   `rpc.unavailable` while the location activated (the asynchronous
   per-location load already noted in plugin-enforce §2.2). UI
   parts must therefore tolerate a pending/unavailable start and
   fill in asynchronously (§5e). One quirk, non-load-bearing:
   `plugin.list({location})` returned `[]` although `mt-probe` was
   loading and serving RPC — list semantics **unverified**, do not
   build on `plugin.list` for presence checks; use the RPC call
   itself as the presence test.
3. **Host usage-limits shape — probed, presence only.** The same
   authenticated client called `experimental.usage.limits()`; the
   payload keys were `workspace`, `go` (with `rolling`/`weekly`/
   `monthly`), `budgets` (length 0 on this machine). No values are
   recorded in this document. This proves the endpoint answers on
   2.5.1 for this machine's sign-in; it proves nothing about
   freshness or identity equivalence with ModelTally's cache (§4,
   source C).

Not probed here (needs interactive hosts): TUI slot rendering
(no TTY in this session), desktop GUI bundle loading (owner's
running app was not driven), web loading, TUI-part fs access,
TSX entry loading for the TUI part. All are Phase-0 spikes (§6).

### 2.4 S-GUI-1 partial probe (main session, 2026-12-16)

Budget-side half of S-GUI-1 executed in Temp (`sgui1-probe-20261216`,
owner-visible render half still pending):

1. **Build works.** Minimal package (`src/gui.tsx` claiming
   `ComposerPill` with label `MT-PROBE weekly 4%`, tone
   `warning`, one static row, plus a `TitlebarItem`) built with
   the SDK `gui()` Vite helper (Temp deps: `vite@^6`,
   `vite-plugin-solid@^2`, `solid-js`, `@opencode/plugin@2.5.1`)
   → `dist/gui-experimental.cjs`, 451 bytes, `require(
   "@opencode/plugin/gui")` external as designed.
2. **`Host.resolve` verified by execution.** `exports:
   {".": "./src/index.ts", "./gui-experimental":
   "./dist/gui-experimental.cjs"}` resolves both `server` and
   `gui` entrypoints; `packageID` = package name.
3. **Server serving works — with a server part.** An isolated
   `opencode serve` (Temp XDG profile, project config pointing
   at the package) loaded the plugin, and
   `client.plugin.gui({id: "<packageID>"})` returned the bundle
   (revision hash, code length matches the built file).
   A GUI-only package (no server entry) was **not activatable
   in this probe sequence**: `plugin.gui` answered
   `PluginNotFoundError` until a minimal server stub with the
   same `Plugin.define` id was added. Beam re-check
   (2026-12-16): build and resolve claims confirmed by
   independent re-run; the GUI-only inference is plausible but
   not fully excluded (activation lag/location scoping/id
   mismatch could also produce the error) — a controlled
   GUI-only retest after a full activation window is routed
   before treating it as a platform rule. `plugin.list`
   returned `[]` throughout despite loading.
4. **Not yet probed:** actual desktop-app rendering (pill above
   the composer, popover rows, cleanup on disable) and the
   in-window RPC sub-probe. The Temp project is left prepared
   for the owner's visual check: open
   `Temp/opencode/sgui1-probe-20261216/project` in the desktop
   app (its `opencode.jsonc` registers the probe package) and
   look above the composer for `MT-PROBE weekly 4%`.
5. **Web client checked (2026-12-16, S-GUI-2 partial):** the
   same serve's web UI was driven in a browser (paired by
   password, new session in the Temp project): no pill above
   the composer, `MT-PROBE` absent from the DOM, and no
   `plugin.gui` fetch in the page's resource list — the web
   client does not load config-plugin GUI bundles (consistent
   with `gui/declarations.d.ts`: a config plugin runs only in
   the desktop app). Web therefore cannot be the probe vehicle
   for S-GUI-1 rendering; the Electron desktop path remains
   the only render gate (§6).
6. **Desktop observation + Terra diagnosis (2026-12-16).** The
   owner opened the Temp project in the desktop app: pill and
   titlebar item not visible. Desktop server log has zero
   `sgui1-probe` mentions. Terra diagnostic (fresh
   `gpt-6.1-terra#high`, read-only; inspected the installed
   desktop `app.asar` host): **S-GUI-1 is inconclusive, not
   failed** — no pill-code defect explains both absences
   (probe `rows` are valid but do not prove the planned custom
   `menu` or RPC sub-probe; tone colours the icon, which the
   probe omits). Strongest lead: the desktop host enumerates
   plugins via **unscoped `plugin.list`** and fetches bundles
   only for listed IDs, while this probe's serve returned
   `[]` from `plugin.list` despite direct `plugin.gui`
   serving — discovery scope, not rendering, is the open
   question. Restart necessity is unproven: the diagnostic
   sequence is normal session in the exact project → window
   reload → full restart → unscoped-vs-scoped list comparison
   on the desktop's own server (§6).
7. **Resolution (2026-12-16, same day): render PASS after
   global-config registration.** Official docs state the
   mechanism directly: "OpenCode Desktop loads the GUI parts
   of the plugins in your global `opencode.json(c)`" — the
   desktop host enumerates its own server's plugins unscoped
   and fetches bundles only for listed IDs, so project-config
   GUI registrations are invisible to it. The probe was added
   to the owner's global config (backup taken); the pill
   `MT-PROBE weekly 4%` appeared above the composer in the
   running desktop window (owner screenshot) with no restart.
   So: **S-GUI-1 core pass criterion (pill visible above the
   composer) is met via the global-config path.** Popover
   click-through also verified by the owner (screenshot:
   heading + `static probe row` row with `S-GUI-1` detail
   rendered above the pill) after the probe was temporarily
   re-registered; disable-cleanup via the Settings switch was
   not separately tested (probe entry removed from the global
   config again afterwards; the relist-on-`plugin.updated`
   mechanism is host-proven). The
   staged sequence in §6 remains the diagnostic ladder for
   future surfaces; the first step for GUI is now known:
   register in global config, then reload/new session.
   **Resolution for the real package (2026-12-16):** the
   long-lived desktop server process (started 2026-12-15,
   before the gui export existed) kept a stale plugin
   resolution without `features.gui`; config toggles and
   window reloads did not refresh it. Restarting only the
   server child process forced a fresh resolve — the server
   then subscribed the bundle file, the host fetched and
   evaluated it, and the real pill (`5h ≤100% · weekly ≤4.0%`, digits
   format) renders above the composer (owner screenshot +
   agent window capture). Lesson for §6: GUI activation for
   a plugin whose gui export was added after the server
   started requires a server restart (or full app restart),
   not just a config toggle.
   Beam's follow-up research (same day, reading the installed
   desktop host code) confirms the mechanism: the host calls
   `plugin.list` with no location, filters reserved/builtin
   ids, fetches `plugin.gui` only for listed ids, and relists
   on `plugin.updated`/`server.connected`; the desktop server
   log shows the probe loading immediately after the
   global-config change (19:57Z), matching the pill appearing
   with no restart.

## 3. Surface inventory per host client

### 3.1 Terminal TUI

Source: `dist/tui/context.d.ts` (507 lines, read in full),
`dist/tui/plugin.d.ts`, `dist/tui/solid.d.ts`. Confidence: shapes
**Types-high**; rendering **Unverified** (S-TUI-1).

**Slots.** `SlotMap` is a closed typed set:
`app`, `home.footer`, `home.footer.status`, `prompt.footer`,
`prompt.footer.status`, `prompt.footer.file` (inputs
`PromptFooterInput {sessionID?, mode: "normal"|"shell",
showDetails}`), `session.composer.top {sessionID}`, `session.panel`
(`PanelInput` with focus/close/fullscreen), `sidebar.content
{sessionID}`, `sidebar.footer {sessionID}`. Contributions are
`SlotClaim`s (`ui.slot(claim) → unsubscribe`): exactly one placement
key — `prepend`/`append` (inside the target boundary),
`before`/`after` (adjacent siblings), `replace` (takes over the
target; "the last-enabled claim wins", ancestor replacement beats
descendant). Degradation is specified: "A claim aimed at a path the
host no longer publishes degrades: additive claims append to the
nearest surviving ancestor, replacements are suppressed." For a
quota indicator the natural claim is **`append` on
`prompt.footer.status`** (additive, coexists with host content,
degrades gracefully) — never `replace` on `prompt.footer` (would
suppress the host's own footer incl. the selectors area). `render`
receives the slot input *reactively* and returns `@opentui/solid`
JSX; `usePlugin()` (`dist/tui/solid.d.ts`) reaches the same ctx
inside components.

**Other render surfaces (not needed for v1, noted for completeness):**
`ui.toast.show({title?, message, variant?, duration?, sessionID?})`
(`Toast`/`ToastOptions`), `ui.dialog` (alert/confirm/prompt/select),
`ui.router` pages, `ui.panel.open`, `keymap.layer`, markdown code-
block/inline-math renderers. A toast on warn transitions is a
possible complement to the slot claim, but the slot is the
always-visible surface the owner asked for.

**Data access available to the part.** `ctx.client:
OpenCodeClient` (full promise client: sessions, experimental APIs,
`rpc(def)` facade, `event.subscribe`) — Types-high; the RPC
round-trip mechanics are Probed server-side (§2.3.2), TUI-side
receipt is Types-only → S-TUI-1 sub-probe. `ctx.data.on(type,
handler)` / `ctx.data.listen(...)` over `OpenCodeEvent`
(`@opencode/client` types; session-relevant members include
`session.model.selected`, `session.agent.selected`,
`session.execution.succeeded/failed`, `session.step.ended`,
`session.instructions.updated`, and the `` `rpc.${string}` `` family
in the subscribe union) plus synced collections (`data.session.*`,
`data.location.model.*`, …). `ctx.ui.model.current()` is reactive
("The prompt's selected model") — usable to decide *relevance*
(e.g. emphasise only for `opencode-go`), never quota data itself.
`ctx.storage.store(key, {initial})` — durable JSON, "survives hot
reloads and TUI restarts, and stays live-synced across running TUI
instances"; `ctx.storage.memory(key, {initial})` — ephemeral,
survives hot reload, synchronous, non-JSON allowed. Whether either
store is the *same* store the server part sees via
`ctx.storage.get/set` (`dist/promise/storage.d.ts`) is **unverified
and assumed no** (§4, source D rejected on this basis).

**Limits.** No fs/shell API appears in the TUI `Context` types
(there is no `fs` member) — whether the TUI plugin process permits
`node:fs` imports at runtime is **unverified** (S-TUI-2, only
matters for the cache-file fallback). Narrow-terminal behaviour of
an appended footer claim is **unverified** (S-TUI-1 checks it).

### 3.2 Desktop GUI (Electron app) — a different SDK, not the TUI slots

Sources: `dist/gui/{plugin,context,core,registries,host-apis,
main,declarations,vite}.d.ts`. Confidence: shapes **Types-high**;
config-plugin bundle loading in the 2.5.1 desktop app **PASS**
(S-GUI-1, §2.4: global-config registration; a server started
before the gui export existed needs a server restart to
re-resolve). The desktop app does **not** honour TUI slots: it has its
own Solid DOM host with its own closed `SlotMap` and registry
system. The owner's screenshot row (agent selector + model selector
in the composer footer) belongs to the host's composer chrome; no
GUI slot targets it (§3.2 table below is exhaustive per types).

**Contribution registries relevant to an indicator**
(`dist/gui/registries.d.ts`, contributed via `ctx.add(token, item)`
from `BaseContext`, `dist/gui/core.d.ts`):

| Contribution | What it renders | Fit for quota |
|---|---|---|
| `ComposerPill` | "A pill in the row **above** a session's composer, beside the app's background work and todo pills. Pills float over the timeline, so showing or hiding one never resizes the composer… The host does not show pills in a subagent's session." `show(input) → ComposerPillView {label, icon?, tone? ("success"\|"warning"\|"danger"), title?, rows?, run?}` or `menu?(input) → JSX` for a full popover whose interior is plugin JSX. Reactive: re-run when read state changes. | **Best fit.** Digits = `label` (+ `title` as accessible name); warn/block = `tone` + label text (tone must never be the sole carrier, §7); per-window detail + resets = `rows` or a `menu` popover. A dynamic ring cannot be the pill face (only icon+label+tone), but an SVG ring inside the `menu` popover is ordinary JSX — Phase 3b option. |
| `TitlebarItem` | Titlebar-or-tabs-footer pill: `{id, label, title?, icon?, busy?, pressed?, run?}`; label may show only on hover, default download-arrow icon when none specified. | Viable alternative/second spot; probe by hovering the icon, label is not always printed. Label-only, like the pill face. |
| `Slot` | Closed `SlotMap`: `window.bottom` (full-width strip above toasts), `session.header {screen, session, active, compact}` (timeline title row; `compact` asks for the compact form when the title needs the room), `session.location.menu`, `session.panel.end`. Arbitrary JSX via `render`. | `window.bottom` or `session.header` could host a richer widget (digits + ring SVG), at the cost of layout presence the pill avoids ("never resizes the composer" is a real ergonomic advantage). |
| `Panel` | Side-region tab (`region: "side"`, `list`/`render(props)`) with narrow-screen `MobileView`. | Detail view (journal summary, per-window table) — a destination the pill/popover can open, not the ambient indicator itself. |
| `SettingsPage`, `Command` (+slash), `MenuItem` | Settings page/rows; palette commands; host-menu items. | Settings toggles for display options (§5d); a command to refresh/show status. Not ambient display. |

**Data access available to the window part** (`dist/gui/context.d.ts`,
`dist/gui/host-apis.d.ts`): `ctx.client: OpenCodeClient` ("The client
of the server that runs the plugin… Call the plugin's server part
through it", with the documented example `ctx.client.rpc(Acme)
.search(...)`; `dist/gui/core.d.ts` `BaseContext.client`);
`ctx.servers.get(id).client` / `.data` per listed server (reactive
refs that follow reconnects — read fresh each use);
`ctx.sessions.current()`, `ctx.screen.current()` (mounted session +
its `composer` model — `Composer.model()` etc.; the *screen's*
composer, not a footer slot); `ctx.storage.store(key, {schema,
initial, scope})` — durable, plugin-namespaced
(`plugin.<id>.<key>`), "Synced across windows. On desktop it loads
over IPC…; on the web it is synchronous"; declared stores via
`Store.global`/`Store.session` in `Plugin.define({stores})`
(`ctx.stores.*`, loaded before setup for globals). The **main**
part (`dist/gui/main.d.ts` `MainContext`, once per app) additionally
gets synchronous DB-backed `ctx.storage`, `ctx.serverEndpoints`
(**endpoints with authorization headers/passwords — the indicator
design must never touch, forward or log these**; §7), `ctx.cli`,
`ctx.windows`, `ctx.embeds`, and `ctx.provide(ipcToken, impl)` for
window↔main IPC (`Ipc.define` with state/methods/events schemas;
windows call via `ctx.main(token)`). IPC is a GUI-internal bridge
(window↔main of the same plugin) — it is **not** needed for quota
data because `ctx.client.rpc(...)` reaches the server part
directly; reserving main+IPC for v1 would add a moving part with no
benefit (§4 picks one bridge).

**Build/packaging constraints** (`dist/gui/vite.d.ts` +
`dist/host.d.ts`): the GUI part ships as one prebuilt CommonJS
bundle (`./gui-experimental`, default out `dist/
gui-experimental.cjs`) produced by the `gui()` Vite helper
(`@opencode/plugin/gui/vite`; entry default `src/gui.tsx`):
Solid JSX compiled, dynamic `import()`s inlined, Electron/Node
builtins and host-provided modules (Effect/Solid/OpenCode) kept
external — "Another module of Effect, Solid or OpenCode fails the
build". Two hard consequences: (1) the bundle is a **build
artifact** that must be regenerated on every change and committed
or built at install — unlike the server/TUI TS-source entries;
(2) repo-core imports inside the GUI part must stay within what
the bundler accepts as external/host-provided or genuinely
bundleable pure code — importing the server plugin entry or
anything that drags `node:sqlite`/workers in will fail loudly at
build time (good failure shape) or, worse, silently bloat/freeze
windows (must be spike-checked, S-GUI-1).

### 3.3 Web client

The GUI window SDK is platform-aware: `App.platform: "web" |
"desktop"` (`dist/gui/core.d.ts`); main-process APIs are desktop-
only in effect (`Ipc`: "On the web, where no main process runs, it
is inactive and every call rejects"; `ctx.desktop` is "undefined on
the web"). Bundles reach windows as **server-served code**:
`client.plugin.gui({id}) → PluginGuiBundle {code, revision,
options}` (`@opencode/client` generated types) — consistent with
the bundle being evaluated as CJS text by the loading window.

Confidence here is the lowest in this document and the types
partially contradict each other: `dist/gui/declarations.d.ts`
states "A plugin from the config runs only in the desktop app"
(under `Declarations.os`) — read literally, a user-configured GUI
part would not load in a web client at all — while the
`plugin.gui` bundle-serving API exists precisely to deliver GUI
code to clients. Whether that serving is for built-ins, desktop
windows, web windows, or all three is **unverified** (S-GUI-2). The
design consequence is contained: the indicator must not *depend*
on web GUI loading; if S-GUI-2 passes, web gets the pill for free
(window contributions are platform-neutral Solid), and the RPC
bridge (`ctx.client`) works identically (it is just the promise
client over HTTP). If it fails, web shows no indicator and the
server-side surfaces (synthetic notice in transcripts, status
tool) remain — documented, not faked.

### 3.4 CLI (`run`/print) and bare server

No UI parts load in CLI print mode (parts are loaded by the TUI
process and the desktop/web windows respectively; the server part
loads everywhere). Existing server surfaces are the whole story
here, with plugin-enforce §4.4's probed limits: keyed entry =
model-visible only (key-only collapsed announcement on desktop,
nothing in CLI transcript); synthetic notice = desktop transcript
only, **not** CLI print; block error = CLI-proven verbatim, TUI
presentation covered by §4.4 smoke items. Verdict: **no ambient
indicator on CLI in v1** — on-demand `modeltally_status` only. This
is a host-shape fact, not a design omission; the render-model (§5a)
still defines what a future CLI surface would consume.

### 3.5 Inventory summary

| Client | Ambient spot for indicator | Arbitrary JSX? | Data path (§4) | Confidence |
|---|---|---|---|---|
| Terminal TUI | slot `prompt.footer.status` (append) | Yes — `@opentui/solid` text cells | A (RPC) primary; B/C fallback | Types-high; render **unverified** S-TUI-1 |
| Desktop GUI | `ComposerPill` above composer; alternatives `TitlebarItem`, `window.bottom`, `session.header` | Pill face: label/icon/tone only; pill `menu`, slots, panels: full JSX | A (RPC via `ctx.client`) | Types-high; bundle load **PASS** S-GUI-1 (global config; server restart if started before the gui export) |
| Web | same GUI window contributions, if loaded at all | as GUI | A | **Uncertain** — declarations vs bundle-serving contradiction, S-GUI-2 |
| CLI print / serve | none (status tool on demand) | — | server only (exists) | High (probed §4.4) |

## 4. Data sources: getting quota state into a UI part without fetching or tokens

Non-negotiable boundary (owner rule, carried from plugin-enforce
§5.1/§6.3): **UI parts never fetch provider `/usage`, never resolve
or read an API key, never touch the credential store.** The server
part remains the only fetcher/evaluator; the sidecar remains
unwritten by the gate path (plugin-enforce §6.4, unchanged).

| # | Source | Mechanism | Verdict |
|---|---|---|---|
| A | **Server publisher over RPC** | Server: `ctx.rpc.register(IndicatorDef, {getIndicator})` + `events.emit("changed", state)` after each evaluation (best-effort, off the hook's critical path, mirroring journal append). Payload = `QuotaIndicatorState` (§5a) incl. `mode`, thresholds in force, `publishedAtMs`. UI: `client.rpc(Def).getIndicator()` on mount + on `events.on`/`events.subscribe` pushes + slow poll backstop. Handler is **cache-first** (the dedicated `buildIndicatorFromCache`: `resolveKey` bounded, `cache.load`/`snapshotFromCacheEntry`, `evaluateUsageGate` — no journal/recommend/sidecar): a fresh cached snapshot serves with zero fetches; only when no usable snapshot exists (missing or hard-stale) does the handler run one bounded recovery fetch through the shared single-flight gate path, rate-limited to ≤ once per 60 s (a down provider is not hammered by polls), publish it and answer from it. No journal record for that fetch — it is not a gate decision for a real call (PR #10 `3d55be1`). | **Primary.** Mechanics probed (§2.3.2). Single evaluator ⇒ indicator can never disagree with the gate about decision/thresholds. Cons: needs server part loaded (mode `off`/inert policy = decision D2, §8); location-scoped + activation lag ⇒ UI needs a pending state. |
| B | Cache-file reader | UI part reads `~/.local/state/modeltally/usage-cache.json` (`FileUsageCache` format, `packages/…/file-cache.ts`), validates via core `validatedUsageCacheEntry` + `snapshotFromCacheEntry`. | **Fallback at best, TUI-only-if-probed.** Two structural problems: (1) *identity* — cache usability requires an exact `CacheIdentity` match (endpoint/keySource/sourceDbPath/label, §5.2 rule 0), but a UI part must not run key resolution (that reads the credential store or at minimum the env secret); deriving identity from option *names* alone (`goUrl`, `apiKeyEnv` strings) still lacks `sourceDbPath`/`credentialLabel` in store mode ⇒ adapter must often answer `undefined` (unknown) — honest but frequently useless. (2) *access* — no fs API in TUI ctx types (**unverified**, S-TUI-2); GUI windows are sandboxed browsers (impossible); GUI main could read files in principle (Node builtins external) but that drags in the main part for a fallback. Keep B documented as the TUI escape hatch if A is unavailable and S-TUI-2 passes; do not build v1 on it. |
| C | Host `experimental.usage.limits` | `client.experimental.usage.limits()` → `UsageLimitsInfo \| null` (`@opencode/schema/dist/usage-limits.d.ts`: `workspace`, optional `go {rolling,weekly,monthly}`, `budgets[]`; each Go meter `{percent: used-%, limited: bool, resetsAt}`); deprecated alias `client.usage.limits()` exists. Response keys probed present on this machine (§2.3.3). No ModelTally token involved (host server-side auth; the UI client's own server auth is host-managed). | **Labelled fallback only.** Load-bearing mismatches vs the gate: *different identity* (host workspace sign-in may be a different account than ModelTally's env/store identity — the indicator could show account X while the gate enforces account Y); *no freshness* (no `observedAt`/age in the schema ⇒ TTL/hard-stale honesty impossible — only `resetsAt`/`limited` death checks); *percent semantics differ* (used-% float from the host vs ModelTally's floored-int bound `100 − percent` — boundary disagreements with warn/block thresholds are expected, not bugs); *experimental surface* (renames already visible in the deprecated alias). If used, the payload `source` field must say `"host-limits (not gate state)"` and the render must show that label (§5a/b). Never merge A and C silently. |
| D | Server storage → UI storage sync | Server `ctx.storage.set/get` (`dist/promise/storage.d.ts`) hoping TUI `storage.store` / GUI stores observe it. | **Rejected.** The three storage systems are documented independently (server plugin KV; TUI durable+live-synced store; GUI namespaced DB store with schema decoding) with no stated cross-part sync in the read types. A dominates it on documented behaviour; spending a spike here buys nothing. |
| — | `session.*` events as triggers | `session.model.selected`, `session.execution.succeeded`, `session.step.ended`, … via server `event.subscribe` or TUI `data.on`. | **Triggers only.** They tell a UI part *when to re-poll* A (or render relevance from `ui.model.current()`); they carry no Go quota windows. `session.usage.*` events are token/cost accounting for the session's own messages — a different domain from account quota windows and explicitly out of scope (§7). |

## 5. Proposed architecture (layered for changeability)

Layering rule (mirrors plugin-enforce §6 order-is-binding): core
model first, then data-source adapters, then surface adapters.
Any layer can be replaced without touching the others; surfaces
never import each other; UI parts never import the server entry.

### 5a. Core indicator model — pure, versioned, host-agnostic

New file `src/core/quota-indicator.ts` (pure; quota-gate.ts
semantics untouched), exported via `src/index.ts`:

- `QuotaIndicatorState` (`v: 1`):
  ```ts
  {
    v: 1,
    source: "gate" | "host-limits",
    mode: GateMode,                 // server mode in force ("off" publishable, D2)
    inert?: string,                 // kind-only reason when drifted/invalid (no free text w/ paths? kind codes only, cf. §5.1 logging rule)
    decision: GateDecision,         // would-decision at publication (frozen fact)
    action: "allow"|"warn"|"block"|"observe",
    reason: string,                 // stable code, same set as GateEvaluation
    partialBlind: boolean,
    windows: readonly { key, state: GateWindowState,
                        remainingBoundScaled?: string,   // string like journal (bigint-safe)
                        resetsAtMs?: number }[],
    tightestWindow?: string,
    thresholds: GateThresholds,     // published, so UI never recomputes with local copies
    observedAtMs?: number,          // snapshot capture; absent ⇒ unknown
    staleAgeMs?: number,
    ttlMs: number, hardStaleMs: number,   // death arithmetic travels with the payload
    publishedAtMs: number,          // publication instant (clock-backwards guard, §5e)
  }
  ```
  Deliberately mirrors `GateEvaluationRecord` discipline
  (plugin-enforce §6.1): no `sessionID`, no model id (account-scope
  windows; minimisation per §4.1 write criteria), no raw
  percent/`resetsAt` strings beyond `resetsAtMs` needed for
  render-time death, **no identity tuple** (endpoint/keySource/
  sourceDbPath/label — UI parts must never receive it), no token
  material of any kind.
- Builders (pure): `indicatorFromEvaluation(evaluation, {mode,
  thresholds, ttlMs, hardStaleMs, publishedAtMs})` — the server
  path; and `indicatorFromLimits(info, nowMs)` — source C only:
  maps each present Go meter to a window with
  remaining bound from the floored used percent (display-only
  approximation, `source: "host-limits"`, `limited` ⇒ bound 0).
  For C the honest shape is windows present, `decision: "allow"`,
  `action: "observe"`, `reason: "host_limits_unjudged"` — a new
  reason code confined to source C; the gate's reason set is not
  polluted. `observedAtMs` is the client's answer instant (the
  host schema carries no observation time); TTL/hard-stale come
  from config when supplied, else 300s/3600s defaults. Validator `isQuotaIndicatorState` (strict, cf.
  `isGateEvaluationRecord`): malformed or `v > 1` ⇒ `undefined` ⇒
  UI renders unknown. Future payload versions degrade to unknown,
  never to a guess.
- Render model (pure, host-free, the testable heart):
  `indicatorView(state | undefined, nowMs) → IndicatorView`:
  ```ts
  { kind: "known"|"stale"|"unknown"|"partial",
    tone: "ok"|"warn"|"block"|"unknown",
    tightestKey?: string,
    boundPercentText?: string,      // e.g. "≤42%" — bound wording per §4.2, never "42% remaining"
    ringFraction: number | null,    // bound/100 clamped [0,1]; null iff kind unknown
    textLabel: string,              // always-present human text (a11y, §7)
    ageText?: string }
  ```
  Death rules applied at render time, reusing §5.2 semantics
  exactly: snapshot age (`nowMs − observedAtMs`) past
  `hardStaleMs` ⇒ `unknown`; per-window `resetsAtMs ≤ nowMs` ⇒
  window dead (tightest recomputed over surviving windows — a
  *display* projection, pinned by equivalence tests against
  `evaluateUsageGate` at the publication instant); missing-reset
  windows die at TTL (`fresh_no_reset`); `publishedAtMs` more than
  a small skew ahead of `nowMs` ⇒ `unknown` (clock guard).
  `kind: "partial"` iff `partialBlind` and ≥1 usable window.
  The frozen `decision` is *not* recomputed at render — only
  freshness/tightest-display are.

### 5b. Data-source adapters (one port, three implementations)

```ts
interface IndicatorSource {
  get(): Promise<QuotaIndicatorState | undefined>;
  onChanged(cb: (s: QuotaIndicatorState) => void): () => void;
}
```

- `RpcIndicatorSource` (primary, all UI parts): wraps
  `client.rpc(IndicatorDef)`; `getIndicator` method + `changed`
  event (`Rpc.PortableDefinition` with JSON-schema portable
  methods/events — the shape probed in §2.3.2; definition object
  lives in a tiny shared module importable by server+TUI+GUI
  without Plugin-API imports beyond types:
  `@opencode/schema/rpc` `Rpc.define` / portable JSON schemas).
  Tolerates `rpc.unavailable` during activation lag (pending ⇒
  `undefined`, retry with backoff); re-`getIndicator` on every
  (re)subscribe since events emitted while unsubscribed are lost.
  Location: the client already knows its server/location
  (`ctx.location` in TUI; `ctx.client` bound server in GUI) —
  pass through, never hardcode a directory.
- `HostLimitsIndicatorSource` (fallback): polls
  `experimental.usage.limits()` on the UI poll interval, maps via
  `indicatorFromLimits`. Only engaged when A has *never* answered
  in this UI session (policy in the UI part's setup, §5c), and the
  resulting state carries `source: "host-limits"` end-to-end.
- `CacheFileIndicatorSource` (TUI-only fallback, gated on
  S-TUI-2): reads+validates the cache file via core helpers with
  an identity derived **only** from UI-visible option strings
  (never from secret material); any identity doubt ⇒ `undefined`.
  Documented escape hatch, not v1-critical.

Selection policy (in each UI part, identical code path via the
shared source module): use A whenever it answers — including an
explicit `{mode:"off"}`/inert payload (D2); else C; else
`undefined` (render unknown/hidden per D3). Source B is deferred
(not in the v1 policy; TUI-only escape hatch behind S-TUI-2).
A→C downgrade is
sticky per UI session (no flapping between sources on transient
RPC errors; a successful A answer switches back immediately —
A is strictly more truthful).

### 5c. Surface adapters (one render model, thin hosts)

Each adapter is a small file in its part; all consume
`IndicatorView` + a Solid signal holding the latest
`QuotaIndicatorState`:

- **Server synthetic notice** — exists, unchanged (plugin-enforce
  §4.4). Role in the new architecture: the *transcript* surface;
  the indicator parts are the *ambient* surface. The server part
  additionally gains exactly two additions: register the indicator
  RPC (best-effort; registration failure ⇒ indicator unavailable,
  gate untouched — same swallow-and-continue posture as journal
  writes) and emit `changed` after each evaluation (bounded,
  best-effort, never throws into the hook). RPC handler =
  cache-first build through the shared cache-only helper; when no
  usable snapshot is cached (missing or hard-stale) it does one
  rate-limited bounded recovery fetch (≤ once per 60 s) and
  publishes it, so an idle window recovers instead of showing
  `quota ?`; if the
  plugin is inert (drift/invalid options), the handler still
  answers with `{mode: "off"/inert…}` **iff** D2 says publish —
  else it does not register at all.
- **TUI slot adapter** (`packages/opencode-plugin/src/tui.tsx`):
  `Plugin.define({id:"modeltally", setup})` → validate options
  (§5d) → version pin → `ctx.ui.slot({append:
  "prompt.footer.status", render: () => <Text>{view().textLabel}
  </Text>})` (+ optional ring-glyph variant behind the style
  option). Poll timer + `data.on("session.model.selected", …)`
  re-poll triggers; cleanup unsubscribes slot + timers (setup
  returns cleanup; the slot unregister fn from `ui.slot` is
  called). Render derives from the signal only — no I/O in render.
- **GUI pill adapter** (`packages/opencode-plugin/src/gui.tsx` →
  bundle): `Plugin.define({setup(ctx){ ctx.add(ComposerPill, {
  id:"quota", show: (input) => view→{label, title, icon?, tone}
  , menu: (input) => popover JSX with per-window rows/resets and
  (Phase 3b) SVG ring }}) }})`. `show` must be cheap and purely
  signal-derived (host re-runs it on read changes). No main part,
  no IPC in v1.
- **CLI adapter** — none (status tool already exists).

### 5d. Configuration: one options object, one validator, published truth

Current state: server options validated by `validateOptions`
(`packages/opencode-plugin/src/index.ts:94`) against a closed
`KNOWN_OPTIONS` set; unknown keys ⇒ inert. All three parts receive
the **same** entry options (`ctx.options` in server/TUI;
`BaseContext.options` + bundle `options` in GUI — all from the one
`{package, options}` entry in `opencode.json(c)`).

Design:

- Extract the pure validator into a shared module importable by
  all parts without Plugin-API imports (e.g.
  `packages/opencode-plugin/src/options.ts`, pure TS over `Json`
  values; server entry re-exports/uses it — behaviour-preserving
  move, existing `plugin-gate.test.ts` option pins must stay
  green). The known-key set becomes the **union**:
  gate keys (`mode`, `warnRemainingPercent`,
  `blockRemainingPercent`, `usageTtlSeconds`,
  `usageHardStaleSeconds`, `hookBudgetMs`, `goUrl`, `apiKeyEnv`,
  `dbPath` — unchanged semantics/defaults/ranges) plus display
  keys, namespaced to avoid collisions:
  `indicatorStyle` (`"digits"|"ring"|"digits+ring"|"off"`, default
  `"digits"`), `indicatorPollSeconds` (int, clamp e.g. 10–600,
  default 30), `indicatorHostFallback` (`boolean`, default
  `false` — source C is opt-in until its labelling is owner-
  accepted). Server part ignores display keys; UI parts ignore
  gate keys beyond reading the *published* thresholds. Unknown
  keys still ⇒ that part inert (per part, §5d pin below) — the
  union set prevents one part inerting over another part's keys.
- **Single source of truth stays the server.** UI parts never
  recompute decisions from percents with local threshold copies;
  `QuotaIndicatorState.thresholds/mode/decision` are server-
  published facts. The only config-drift failure left is cosmetic
  (style keys read by a reloaded UI part vs not-yet-reloaded
  peers), and per-location divergent entries resolve correctly by
  construction: a UI part renders the state of the server it is
  connected to (GUI multi-server: the builtin/`ctx.client` server;
  remote `ServerRef`s' gate state is out of scope, §7).
- **Inert-on-drift per part.** Each part checks its host version
  (`ctx.app.version === "2.5.1"` in all three SDKs) and, on
  mismatch, contributes nothing (server: existing behaviour; TUI:
  no slot claim; GUI: no `ctx.add`). The split implemented in
  PR #10: on an unsupported host the server registers **no**
  indicator RPC at all; on a supported host, `off`/invalid
  configurations still publish their explicit off/inert payloads
  (D2), and an RPC registration failure is surfaced kind-only in
  `modeltally_status` (`rpcRegistrationError`). GUI additionally fails safe
  if the host rejects the bundle (pill simply absent; the
  rejection-logging path itself is a diagnostic still to
  establish — §6 S-GUI-1 step 3). Bumping the pin is one commit
  touching all parts + re-running §6 smokes, mirroring
  plugin-enforce §6.4. Threshold *default* changes remain a
  separate commit (project rule).

### 5e. Refresh and staleness semantics (reuse, don't reinvent)

- **Publication:** after every gate evaluation in armed modes
  (the hook already evaluates per primary Go call) and on RPC
  `getIndicator` when it answers from cache or from its bounded
  recovery fetch. Emit failures swallowed;
  emit never blocks/fails the hook (same posture as entry/journal
  I/O, plugin-enforce §5.2 rule 8). In `observe` mode the payload
  carries the hypothetical decision with `action: "observe"` —
  the pill/slot must render it as-is (labelled by the view's
  text, e.g. tone from `decision`, never implying enforcement).
- **UI refresh:** push (`changed` event) + poll backstop
  (`indicatorPollSeconds`, single-flight in the source adapter) +
  re-poll on `session.model.selected`/`session.execution.*`
  triggers. Render tick: a 1 s (TUI) / host-reactive (GUI pill
  re-run) derivation from the last payload — display aging/death
  happens locally via `indicatorView(state, now)` without any
  network/file I/O per tick; the signal updates only when the
  *view* changes (compare `publishedAtMs`+`observedAtMs`+kind).
- **Death/identity/clock guards:** identical arithmetic to §5.2
  rules 0–4, applied where each belongs: identity/TTL/hard-stale
  validation stays server-side in `snapshotFromCacheEntry`/
  `validatedUsageCacheEntry` (source A) or cache-side (source B);
  render-time death (hard-stale, reset-passed, missing-reset TTL,
  clock-backwards skew) lives in `indicatorView` and is pinned by
  tests against the §4.2 table. Negative-cache/error states
  surface as `unknown` with kind-only detail — never percents.
- **Pending:** from UI start until first successful `getIndicator`
  (activation lag is probed reality, §2.3.2), the view is
  `unknown`/pending — render per D3, then fill in. No spinner
  loops, no retry storms (bounded backoff in the source adapter).

## 6. Phased plan

Stop-point discipline mirrors plugin-enforce §4.4: nothing is
*enabled by default for the owner* beyond Temp smoke until the
listed prerequisite for that surface passes or its limit is
accepted in writing. `npm.cmd run verify` green before every
commit; threshold-default changes (none planned) would be a
separate commit.

### Phase 0 — Temp spikes (no repo changes; delete artefacts after)

| Spike | Steps (exact) | Pass | Fail |
|---|---|---|---|
| **S-RPC-1** (done 2026-12-16, §2.3) | `Host.resolve` on real+fakes; `opencode serve` + probe plugin `ctx.rpc.register`; external `OpenCode.make` client call+event; `experimental.usage.limits` shape | — | **Passed** (method+event+location rules recorded). Re-confirm once at Phase 2 live smoke only. |
| **S-TUI-1** terminal slot render | Temp worktree; minimal package copy with `./tui` entry claiming `{append: "prompt.footer.status", render}` a static `MT-PROBE` text + 1 s reactive counter signal; install by path in Temp config; run terminal TUI 2.5.1 interactively (owner machine terminal); switch sessions/models; narrow the terminal; disable plugin | Text visible in the footer status area beside host content; counter ticks without layout break at narrow width; switching session keeps/clears correctly; slot removed on disable/reload; no console errors breaking the TUI | Claim suppressed/misplaced (ancestor-degraded where?) or render throws → record host diagnostics; fallback spots to try in same spike: `prompt.footer` append, `session.composer.top`, `sidebar.footer`. **Sub-probes in same spike:** (a) `ctx.client.rpc(probeDef).ping` + event receipt from inside the TUI part (reuse S-RPC-1 server stub); (b) `ctx.storage.store` set/get across a TUI restart (informational; not load-bearing for design A). |
| **S-TUI-2** TUI fs/identity (only if fallback B is wanted) | TUI part attempts `node:fs` read of a Temp-written cache-shaped JSON; derive identity from option strings only | Read succeeds with core validators; identity derivation documented | Import denied/throws → B dropped permanently; A/C remain. |
| **S-GUI-1** desktop bundle load | Temp minimal `src/gui.tsx` (ComposerPill `show` → static label + icon; `menu` → popover text; TitlebarItem static) built via `gui()` vite helper from `@opencode/plugin/gui/vite`; exports `"./gui-experimental"` → built `.cjs`; install by absolute path in a Temp-project config entry; launch desktop app 2.5.1; open a **normal top-level session in that exact project** (pill is per-session; subagent sessions never show it). Steps: (1) composer mounted → look above it + titlebar/tabs-footer icon hover; (2) check desktop diagnostics for `plugin listing failed` / `plugin bundle read failed` and renderer console for bundle fetch+evaluation; (3) window reload, repeat; (4) full restart, repeat; (5) compare unscoped vs scoped `plugin.list` + direct `plugin.gui` on the desktop's own server (IDs/status/revision only). Test static `rows` and custom `menu` separately | Pill visible above composer with label; popover opens with content; contribution gone on disable/remove entry; titlebar icon hover shows label; diagnostics clean; **sub-probe:** `ctx.client.rpc(probeDef).ping` + `events.on` receipt from window part | Absent pill before discovery is established = **inconclusive**, not failed: distinguish discovery → fetch → evaluation → setup → rendering and record which stage stopped. Only a proven discovery/render failure after steps 1–5 kills the GUI phase (TUI path unaffected). |
| **S-GUI-2** web load (only if owner uses web) | Serve the web UI from the same Temp server; open in browser; same bundle | Pill renders identically; RPC path works | Record which of the §3.3 contradictions held; design proceeds desktop-only for GUI. |

### Phase 1 — Core indicator model + tests (no host)

`src/core/quota-indicator.ts` per §5a. Tests (`tests/unit/
quota-indicator.test.ts`, pure):
builder from `GateEvaluation` fixtures covering every
plugin-enforce §4.2 row (usable/`fresh_no_reset`/`blind` ×
required/optional, all-blind ⇒ `quota_unknown` payload);
`indicatorView` death rules (hard-stale boundary, reset-passed
window replaced in tightest, missing-reset TTL death,
clock-backwards ⇒ unknown, `partial` labelling);
publication-instant equivalence: `indicatorView(state,
observedAtMs).tone/decision-display` agrees with
`evaluateUsageGate` decision for the same inputs (pinned
property over the fixture matrix);
`indicatorFromLimits` pins (used-%→bound rounding *down*,
`limited: true` windows, `go` absent/`null` ⇒ unknown-shaped
payload with `source:"host-limits"`, budgets ignored);
validator pins (malformed, `v:2`, missing thresholds ⇒
`undefined`). Invariant test extension: no `@opencode/plugin`
import under `src/core` (existing guard) covers the new file.

### Phase 2 — First surface adapter (DONE for GUI in PR #8 `4213bc8` + follow-ups PR #10; owner decision D1 put the desktop GUI pill first)

- Extract shared pure options validator (§5d) — behaviour-
  preserving; existing option pins green.
- Server part: register indicator RPC (best-effort) + emit after
  evaluations; handler cache-first via the shared cache-only
  helper, plus one bounded rate-limited recovery fetch (≤ once
  per 60 s) when no usable snapshot is cached — closes the idle
  `quota ?` case (PR #10 `3d55be1`). `mode:"off"` publishing per
  D2.
- `RpcIndicatorSource` + adapter (`TuiSlotAdapter` or
  `GuiPillAdapter`) + style option wiring; inert-on-drift in the
  new part.
- Tests: extend fake-ctx harness pattern
  (`tests/integration/plugin-gate.test.ts`): fake TUI ctx
  capturing the slot claim + fake client answering/​emitting RPC;
  server-side pins (registration failure swallowed, hook
  unaffected; `observe` publishes hypothetical; `getIndicator`
  with a fresh cache never fetches (counting fake fetcher = 0
  calls); a cold/hard-stale cache triggers at most one bounded
  recovery fetch and stays rate-limited while the provider fails);
  pending→filled transition under simulated `rpc.unavailable`.
- Live smoke (Temp only, archived sessions): full §4.4-style
  checklist for the chosen surface (render visibility, session
  switch, narrow/layout, reload, disable cleanup, accurate
  digits vs a hand-checked cache fixture, unknown-state
  rendering with cache removed). Record results in the
  implementation commit message.

### Phase 3 — Second surface (GUI if S-GUI-1 passed; or TUI if GUI went first)

- GUI build wiring: devDeps for the bundle build
  (`vite`, `vite-plugin-solid`, `solid-js` — versions per
  `@opencode/plugin` peer ranges `vite >=6`, `solid-js >=1.9.0`;
  `@opencode/plugin` itself stays the types/host surface);
  `gui()` helper config; package script builds
  `dist/gui-experimental.cjs`; root `verify:plugin-compiled`
  extended to *load* the bundle in node and assert default-export
  shape (definition object) without executing setups.
  Core-import audit for the bundle: only pure modules
  (`quota-indicator`, options validator, RPC definition) may be
  imported; anything pulling Effect-server/node builtins beyond
  the allowed externals must fail the build (by design of
  `gui()`), never be bundled around.
- `GuiPillAdapter` per §5c (digits+tone face; popover rows with
  per-window bounds/resets; Phase 3b optional SVG ring in the
  popover only). Fake-ctx GUI tests (capture `ctx.add` calls;
  `show` derivation over canned payloads incl. unknown/partial).
- Desktop live smoke in Temp (pill, popover, disable cleanup,
  multi-window sanity: two windows show the same account state).

### Packaging (Phase 2/3 landing)

```jsonc
// packages/opencode-plugin/package.json exports
{ ".": "./src/index.ts",
  "./tui": "./src/tui.tsx",                       // Phase 3, pending (TS entry; fallback: compiled JS per plugin-enforce §7 if loader misbehaves — S-TUI-1 decides)
  "./gui-experimental": "./dist/gui-experimental.cjs" }  // built artifact; build wiring + exports + GUI tests land in Phase 2 per decision D1 (GUI first)
```

One install entry remains the whole story (same
`{package, options}` shape as plugin-enforce §7); parts load per
host capability — a server-only host simply never loads tui/gui
entries (resolution rules §2.3.1), and a TUI-only workflow never
loads the bundle. Acceptance: clean build → install by package
path → per-surface smokes above (never `plugin.list` alone —
the desktop host discovers via its own unscoped listing; test
that path explicitly, §2.4) →
`npm.cmd run verify`. Docs: install notes gain the display
options + per-surface limits (§3.5 table); README gains one
indicator paragraph. Rollback unchanged: remove entry / `-modeltally`;
delete cache to reset state; deleting the bundle file alone
removes only the GUI face.

## 7. Risks, open questions, explicit non-goals

**Risks.**

- *Per-surface host coupling.* Three SDK surfaces version-locked
  together at 2.5.1 today can drift independently tomorrow; each
  part pins and inerts separately (§5d). The GUI bundle is the
  most fragile: a desktop-app update can reject a previously
  working CJS bundle — failure mode is *absence* of the pill
  (gate unaffected, since enforcement is server-side), but it is
  silent unless someone looks. Mitigation within scope: the
  status tool already reports host version; Phase 3 may add the
  served bundle `revision` (via `plugin.gui`) to status output —
  owner decision, not assumed.
- *Duplicate instances.* Server part per location (shared cache
  file, §5.2 rule 10 precedent); TUI part per TUI process (many
  subscribers, read-only — harmless); GUI window part per window
  (same account-scope state in every window — correct, quota
  windows are account-scope, not per-session). The real drift
  risk is *config* divergence across locations/entries — defused
  by construction in §5d (server publishes truth; UI never
  recomputes). GUI multi-server setups bind the indicator to the
  builtin server's client by design (§5d).
- *Performance.* Publication is sparse (per model call); poll
  backstop is one cache-only RPC per UI part per interval
  (single-flighted per source adapter). TUI render must stay
  O(1) text from a memoised view signal — no I/O, no recompute in
  render. GUI `ComposerPill.show` re-runs on read changes; keep
  its reads to the indicator signal only. No fetch storms: the
  RPC handler serves a fresh cached snapshot with zero fetches and
  only when no usable snapshot exists (missing or hard-stale) does
  one bounded recovery fetch through the shared single-flight gate
  path, rate-limited to ≤ once per 60 s (a down provider is not
  hammered by polls).
- *Accessibility.* Digits-as-text is the accessible baseline:
  pill `label`+`title`, TUI text cell, popover heading. A ring
  alone fails screen-reader and low-vision use — therefore
  `IndicatorView.textLabel` is mandatory and ring is always
  *in addition to* digits (§8 D4). Tone colour likewise never
  sole-carries state (warn/block also change the text). No
  animation is introduced (reduced-motion proof by construction).
- *Blind/stale honesty (the load-bearing risk).* Every failure
  path must land on `unknown`, visibly distinct from any number:
  RPC absent/error/pending, payload malformed/future-version,
  hard-stale death, reset-passed windows, clock skew, source-C
  disagreements. Partial data renders the known tightest window
  *labelled partial* (mirrors `partial_blind` honesty,
  plugin-enforce §4.2). Any rendering that shows `0%` or `100%`
  from absent data is a release-blocking bug; tests pin it (§6
  Phase 1).

**Open questions** (defaults proposed; owner may override at the
§8 stop-points): D2 off-mode publishing; D3 unknown presentation
(show `?` when a source answered *unknown*, hide when no source
exists at all — recommended split); host-fallback (source C)
default-off (§5d) until its labelling is accepted; GUI bundle
`revision` in status output (above).

**Explicit non-goals for indicator v1.** No fetching from UI
parts (the RPC handler is server-side, cache-first with one
bounded rate-limited recovery fetch when no usable snapshot is
cached; source C polls the *host*, not the provider, and is a
labelled fallback); no sidecar writes (gate
path still writes nothing; indicator state is not journalled —
the evaluation journal already records decisions for calibration,
plugin-enforce §4.1); no credentials anywhere near UI parts (no
key resolution, no credential-store reads, no identity tuple or
server-endpoint passwords in payloads or logs); no per-model
billing/token/cost data (quota windows only — `session.usage.*`
 deliberately unused, consistent with gate v1 scope); no
injection into the host composer-footer selector row (use the
sanctioned slots/pills of §3); no ring-only display; no
multi-server quota aggregation; no placement/stability promises
beyond the pinned host `2.5.1`.

## 8. Decisions for the owner (stop-points)

1. **D1 — first surface.** Terminal TUI slot (cheapest proof;
   recommend if S-TUI-1 passes and the terminal is in daily use)
   vs desktop GUI pill (the screenshot surface; bundle build is
   the cost, S-GUI-1 decides feasibility). Both are planned
   (§6 Phases 2–3); this orders them.
   **Decided 2026-12-16: desktop GUI pill first** (the owner's
   daily surface), Phase-0 spikes still run for both; the plan
   order in §6 Phase 2/3 is inverted accordingly (GUI adapter
   first, TUI slot second), each still gated by its own spike.
2. **D2 — publishing while `mode: "off"` (or inert).** Publish an
   explicit off/inert state (indicator shows a labelled off/
   unknown face; honest "plugin present but disarmed") vs register
   no RPC (UI falls back per §5b or hides). Recommendation:
   publish — it keeps one code path and makes drift diagnosable
   from the indicator itself.
   **Decided 2026-12-16: publish the explicit off/inert state.**
   Follow-up split (PR #10, audit N2): on a **supported** host,
   `mode:"off"`/invalid options still publish their explicit
   off/inert payload; on an **unsupported** host version the
   plugin is inert and registers no RPC at all (publication is not
   a licence to register on an unverified host). RPC registration
   failures are surfaced kind-only in status.
3. **D3 — unknown presentation.** Show a `quota ?` face whenever
   a source answered *unknown/blind/stale-dead*; hide entirely
   when no source has ever answered (recommended split — it
   distinguishes "gate blind" from "plugin absent"). Alternative:
   always show, or never show unknowns.
   **Decided 2026-12-16: the split** — `quota ?` when a source
   answered unknown, hidden when no source has ever answered.
4. **D4 — digits vs ring in v1.** Recommendation: digits (text
   label) in v1 on both surfaces; TUI glyph-ring and GUI
   popover-SVG-ring as Phase 2/3b options behind
   `indicatorStyle`, never ring-only.
   **Decided 2026-12-16: digits in v1**; ring only as a later
   option behind `indicatorStyle`, never ring-only.

Implementation must not arm the new surfaces for the owner beyond
Temp smoke until the relevant Phase-0 spike + Phase-2/3 live smoke
pass (§6), mirroring plugin-enforce §4.4 activation discipline.

**Implementation status (2026-12-16):** Phase 2 GUI shipped in
PR #8 (`4213bc8`) with DeepSeek/audit follow-ups in PR #10
(`feat/indicator-followups`), including the cache-first handler
with bounded rate-limited recovery fetch (`3d55be1`) that fixes
the idle-window `quota ?` case; S-GUI-1
passed via global-config registration + server restart (§2.4).
Remaining: Phase 3 TUI surface (S-TUI-1 pending), ring rendering
behind `indicatorStyle` (validator currently accepts only
`digits`/`off`), GUI disable-cleanup check, and §4.4 block
presentation before any warn/block activation.

## References

- `docs/research/plugin-enforce.md` — gate design (§4.1 modes/
  journal, §4.2 decision table & bound wording, §4.4 visibility
  probes, §5.2 cache freshness rules 0–10, §6.1 core quota-gate,
  §6.4 non-changes & host pin, §7 package shape).
- `src/core/quota-gate.ts` — `evaluateUsageGate`,
  `snapshotFromCacheEntry`, `validatedUsageCacheEntry`,
  `gateActionFor`, `GO_QUOTA_POLICY`.
- `packages/opencode-plugin/src/index.ts` — server part:
  `validateOptions`, `buildStatus` (cache-only status path),
  synthetic notice; `src/file-cache.ts` — cache/journal files.
- `@opencode/plugin@2.5.1` dist (installed): `host.d.ts`/`host.js`
  (`Entrypoints`, `resolve`); `tui/context.d.ts` (`SlotMap`,
  `SlotClaim`, `Storage`, `Data`, `UI.slot/toast/model`);
  `gui/registries.d.ts` (`ComposerPill`, `TitlebarItem`, `Slot`,
  `Panel`); `gui/{context,core,main,declarations,vite}.d.ts`;
  `promise/{plugin,rpc,storage}.d.ts`.
- `@opencode/client@2.5.1` promise API — `OpenCode.make`,
  `client.rpc(def)` facade (`promise/rpc.d.ts`),
  `experimental.usage.limits`, `plugin.gui` →
  `PluginGuiBundle {code, revision, options}`.
- `@opencode/schema@2.5.1` — `rpc.d.ts` (`Definition`,
  `PortableDefinition`, `rpc.<id>.<event>` payloads);
  `usage-limits.d.ts` (`Info`, Go `Meter`).
- Temp probe 2026-12-16 (`Temp/opencode/mt-indicator-probe-
  20261216/`, deleted): `Host.resolve` outputs, serve+RPC
  method/event round-trip, `usage.limits` key shape (§2.3).
