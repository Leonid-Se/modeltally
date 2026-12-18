# How provider tariff systems change over time (researched 2026-12-15)

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Providers change not only price levels but the *calculation system
itself* several times a year. Evidence from live catalogs
(models.dev 10 109 models, Zen 128, Go 37), OpenCode upstream
(`packages/ai/src/cost.ts`, `packages/core/src/models-dev.ts`),
the Zen/Go pricing pages, and the models.dev schema history
(issue #290 "New pricing schema needed", 2025-10 → 2026-05;
PR #5277, 2026-08, clarifying `context_over_200k`).

## Change taxonomy, with observed examples

1. **Level changes.** A model's caps or rates move: Gemini 4 Argon
   Go cap $30/$120/$35 → $15/$60/$20; Hy4 flash free → paid; Step 5
   "higher limits for a limited time". Third-party trackers scrape
   the Go page daily precisely because this is frequent.
2. **Formula-structure changes.**
   - Context tiers: GPT-class models double input price above
     272K tokens; Claude Haiku above 100K; Grok above 200K
     (Zen/OpenAI-style `≤272K / >272K` rows).
   - Peak/off-peak: DeepSeek on Go at 2× during Mon–Fri
     01:00–04:00 and 06:00–10:00 UTC, half price otherwise.
   - Date-effective changes: Zen lists `when.date.gte 2027-01-01
     ×2` for Gemini Flash models — i.e. a −50% discount expiring,
     expressed as a multiplier dated in the future.
   - Cache pricing added/restructured: prompt-caching writes got
     TTL-banded prices (Anthropic 5m/1h, OpenAI 30m/12h on newer
     models, Zen/Go TTL objects `{"30m":…,"12h":…}`).
   - Reasoning billing formalised and *reported*: thinking tokens
     billed as output (Anthropic/OpenAI/Google docs), then API
     usage breakdowns (`output_tokens_details.reasoning_tokens`)
     appeared in 2025–2026, then explicit per-model `cost.reasoning`
     rates in models.dev (206 models, sometimes ≠ output price).
   - Batch/service-tier multipliers (Zen: 45 batch + 42
     service_tier rules) — discounts/premiums by request class.
   - Per-modality rates split out: `input_audio`/`output_audio`
     (models.dev), image/video per-unit pricing on Zen.
3. **Representation changes.** models.dev moved authored files to
   schema v2 TOML (`cost.text.input.overrides` with
   `when.context.gt`, `base_model` inheritance) and derives the
   v1 `api.json` (`cost.tiers[]` with inclusive context-size
   bounds, legacy `context_over_200k` projection — PR #5277 warns
   the legacy field is *not always* a 200K threshold). Zen/Go
   catalogs carry a small WHEN-expression DSL
   (`utc_days`/`any`/`all`/`utc_hours`, `batch.equals`,
   `service_tier.equals`, `date.gte`) that itself grows new
   condition kinds over time.
4. **Plan-structure changes.** Go added/changed billing-cycle
   discounts (3/6/12-month), per-member Teams allowances, and
   would-be Extra Usage fallbacks — subscription price and caps
   move independently of per-token rates.

## How ModelTally absorbs each class (three clocks)

- **Snapshot time (`fetched_at`/`last_seen_at`)** absorbs level
  changes and new published terms: pricing uses the last snapshot
  fetched no later than the message, per billing source. A
  restructured catalog is captured wholesale at next fetch; the
  prior snapshot keeps pricing its own era.
- **Message time** evaluates time-varying terms: UTC peak windows,
  date-effective multipliers, and context tiers (by that message's
  context size) are functions of when the message happened, not
  of when we price it.
- **Algo/norm versions** absorb *semantic* changes: if our
  interpretation of a term changes (tier bound inclusivity,
  reasoning fallback, context definition), the pricing algorithm
  version bumps; old cost rows stay immutable under the old
  version, new rows append under the new one, and reporting reads
  one algo at a time. Token normalization versions work the same
  way on the raw side.

## Gaps this research exposed

- **Raw catalog payloads are not retained** (only normalized term
  rows + content hash). If a normalizer later learns a field that
  existed in an old snapshot, those terms cannot be re-derived
  without refetching a catalog that may have moved on. Storing
  the raw payload per snapshot (models.dev ≈ a few MB) closes this.
- **Unknown multiplier kinds are dropped at normalization**
  (batch/service_tier today). If a future OpenCode records such
  flags in messages, historical snapshots could not price them.
  Storing multiplier rules generically (kind + raw conditions)
  keeps the option open; evaluating only understood kinds.
- **`context_over_200k` legacy bound is documented-unreliable**
  (PR #5277): we assume 200_001 when no `tiers[]` exists and say
  so in code; the alternative (ignore legacy → base rates above
  the threshold) is silently wrong for long contexts.
- **Invisible dimensions stay assumptions**: cache-write TTL split,
  batch flag, service tier, modality split, and grounding charges
  are not recorded in the OpenCode source DB. Interactive local
  messages are assumed non-batch/standard-tier; TTL-banded cache
  writes price as unknown rather than guessed.
