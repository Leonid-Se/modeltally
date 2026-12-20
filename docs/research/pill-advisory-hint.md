# Pill advisory hint: UX design and strategies

> **Статус на 19.12.2026.** Этот документ — дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

The composer pill is the only ModelTally surface the owner actually sees. The
advisory hint turns the numeric quota state into one short line inside the pill
menu. It is stateless: it is recomputed from the current indicator answer on
every render, keeps no history, names no model and performs no action.

## 1. Shared rules

**Data integrity overrides advice**, in this order:

1. Hard stale (`age > hardStaleMs`) -> `Quota data is stale`
2. `partialBlind` -> `Some quota windows missing`
3. Soft stale (`ttlMs <= age <= hardStaleMs`) -> `Quota data may be stale`
4. No live usable window -> `No usable quota data`

These notices use `warning` tone and suppress strategy advice. An incomplete or
stale snapshot must not drive a switch/wait recommendation.

**Definitions**

- **Live window**: usable/fresh window with a bound and no reset instant or a
  future reset. Expired windows are excluded.
- **Constrained**: live, bound <= `warnRemainingPercent`.
- **Tier**: the severe tier (live windows with bound <=
  `blockRemainingPercent`) when any, otherwise the warn tier (constrained).
- **Driver window**: in the current tier, the farthest reset instant (a
  missing reset counts as farthest); ties by lowest bound, then
  `rolling -> weekly -> monthly`. Its key labels the hint.
- **Reset soon**: every window in the tier has a known reset within
  **15 minutes**. One missing or later reset means not reset soon.

## 2. Strategies and automatic selection

| Priority | Condition | Strategy |
|---|---|---|
| 1 | No answer / no state | No hint (status rows only) |
| 2 | Data-integrity override | No strategy; data notice |
| 3 | No constrained window | **Steady** |
| 4 | Reset soon | **Coast** |
| 5 | Not reset soon, current model known **free** | **Coast** |
| 6 | Not reset soon, current model known **paid** | **Stretch** |
| 7 | Not reset soon, price unknown/absent | **Steady** |

| Strategy | Goal | Selected when |
|---|---|---|
| **Stretch** | Economy: preserve paid quota across the remaining period | Constrained, reset not near, model known paid |
| **Coast** | Momentum: avoid model churn when waiting is cheaper or the model is free | Reset soon (any price), or constrained on a known free model |
| **Steady** | Balanced default: stay factual, never speculate about switching when cost is unknown or nothing is tight | Healthy, or constrained with unknown price and reset not near |

## 3. Hint decision table

`{window}` is the driver window. `D*` means `danger` only in gate `block`
mode; in `warn`, `observe`, `off` and host-limits it is `warning`.

| Situation | Strategy | Hint body | Tone |
|---|---|---|---|
| Healthy, any price | Steady | *(no hint row)* | - |
| Warn, paid, not reset soon | Stretch | `{window}: use sparingly` | warning |
| Block, paid, not reset soon | Stretch | `{window}: switch or wrap up` | D* |
| Warn, free model, not reset soon | Coast | `{window}: free model, quota low` | warning |
| Block, free model, not reset soon | Coast | `{window}: free - wrap up or wait` | D* |
| Warn or block, reset soon, any price | Coast | `{window}: resets soon, wait` | warning |
| Warn, unknown price, not reset soon | Steady | `{window}: go easy until reset` | warning |
| Block, unknown price, not reset soon | Steady | `{window}: wrap up or wait reset` | D* |
| Hard stale | override | `Quota data is stale` | warning |
| Soft stale | override | `Quota data may be stale` | warning |
| Partial blind | override | `Some quota windows missing` | warning |
| No live usable window | override | `No usable quota data` | warning |

Only a model known to be **paid** may produce "switch"; it offers an option,
never names, ranks or runs a model, and never claims another model qualifies.
Free and unknown never mention switching. Reset-soon text wins over price
variants.

## 4. Edge cases

- **Mixed windows:** wait advice requires the whole tier to clear. `5h <=4%`
  resetting in 5m with `Week <=4%` resetting in 3d is not reset soon (driver
  `Week`). With `Week <=10%` the severe tier is only `5h`, so reset-soon
  applies; after the 5h reset the warn-level week is handled by Steady/Stretch.
- **Missing reset or invalid thresholds:** no reset-soon; with unusable
  thresholds show no hint rather than comparing against `NaN`.
- **Expired windows:** excluded. All expired or blind with a fresh snapshot is
  `No usable quota data`.
- **Unknown price:** absent composer model, catalog miss or unreadable host
  service is unknown, never assumed paid or free.
- **Modes:** block-level hints are capped at `warning` outside gate `block`
  mode; the wording is advice, not an enforcement claim.
- **Staleness:** one data notice, not a repaint of every window row.

## 5. Example states

| # | State | Strategy | Hint row | Tone |
|---|---|---|---|---|
| 1 | Owner case: free model, `Week <=1%`, reset in 2 days, fresh, warn 20 / block 5, `warn` | Coast | `Hint · w: free - wrap up or wait` | warning |
| 2 | Paid model, `Week <=15%`, reset in 3 days, fresh, `block` | Stretch | `Hint · w: use sparingly` | warning |
| 3 | Unknown price, `Week <=3%`, reset in 3 days, fresh, `block` | Steady | `Hint · w: wrap up or wait reset` | danger |
| 4 | Paid, `5h <=2%` resets in 12m, `Week <=30%`, fresh, `block` | Coast | `Hint · 5h: resets soon, wait` | warning |
| 5 | `Week <=4%`, age > hardStale, `block` | override | `Hint · Quota data is stale` | warning |

## 6. Implementation notes (19.12.2026)

- Window keys are the pill's short labels: `5h`, `w`, `m`.
- The hint row is `Hint · {body}` in the wide label column; the muted detail
  column truncated it.
- One colour signal on the collapsed pill: the icon tone carries quota
  **severity**, and a short plain token carries the **mode** (`obs` / `warn` /
  `block`; the full word stays in `title`). No second coloured glyph: a green
  observe circle beside the yellow quota clock read as a contradiction. A
  mode-coloured icon was tried and rejected by the owner because observe made
  the icon grey/dead; the token already distinguishes the mode.
- `off` is the kill switch: the GUI half returns before registering anything,
  so there is no pill at all (the server keeps only the status tool). It is not
  a grey pill and not a synonym for `observe`.
- `paid`/`free` comes from `Composer.Model()` plus `Models.Get()` in the host
  GUI catalog; unknown is kept unknown.
- Per-window icon tone follows the bound (severity: success/warning/danger);
  the mode is the plain token, so a red row in observe is not a promise to
  block. Staleness is a data notice, not a repaint of every row.
- Source: `packages/opencode-plugin/gui/init.js` (`hintOf`, `menuRows`,
  `viewNow`); tests `tests/integration/plugin-gui-psychoscript.test.ts`.

## 7. Revisit later

1. Burn-rate estimate from history (not implemented; no history is kept).
2. Tune the 15-minute constant and warn threshold on real data.
3. Localize hint strings.
4. Clickable picker only after the 2.6.4 GUI SDK upgrade.
5. `paid/free` source reliability across providers.
6. Behaviour with `NaN` thresholds.
