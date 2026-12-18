# Pricing terms heterogeneity (researched 2026-12-15)

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Providers publish tariff conditions in different shapes, and the
terms differ per model within one provider. Catalog snapshots are
the only reliable source: terms are data per model, not constants
per provider. Live catalog counts (2026-12-14): models.dev 10 109
models — `tiers[]` on 1 074, legacy `context_over_200k` on 877,
explicit `reasoning` price on 206, `input_audio` on 194; Go 37
models (context overrides on 7, peak time multipliers on 2, audio
on 1, TTL-banded cache-write on 4); Zen 128 models (overrides on
18, multipliers on 49: batch 45, service_tier 38, date-effective
7 + 4 combined; audio 20, image 7, video 7).

## Dimensions found in the wild

| Dimension | Anthropic (direct) | OpenAI (direct) | Google (direct) | Zen | Go | models.dev |
|---|---|---|---|---|---|---|
| Base input/output/cache_read | yes | yes (cached input) | yes, per modality | yes | yes | yes |
| Cache write TTL bands | 5m / 1h prices | 30m / 12h write prices (newer models) | cached-token discount, no write tiers | number or TTL object | number or TTL object | single number |
| Context tiers | >100k/>200k doublers on some models | >272k tiers | >200k tiers (Pro) | `overrides` when context > gt | `overrides` | `tiers[]` (context size), legacy `context_over_200k` |
| Reasoning/thinking billing | as output tokens | as output tokens (inside `output_tokens`) | output price incl. thinking tokens | upstream pass-through (assumed) | upstream pass-through (assumed) | explicit `reasoning` price on some models |
| Batch discount | ~50% | ~50% (Batch/Flex) | ~50% (Batch) | `batch` multiplier | — | not published |
| Service tier (priority/fast) | Fast mode premium | Priority ~2x | Flex/batch tiers | `service_tier` multiplier | — | not published |
| Peak time windows (UTC) | — | — | — | — | Mon–Fri hour windows ×2 (DeepSeek) | — |
| Date-effective price change | prices change over time | same | same | `when.date.gte` ×2 from 2027-01-01 on some Gemini models | — | snapshot history |
| Modality rates | text (images folded into input tokens by API) | audio tokens separate in API usage | per-modality input prices | `audio.input.price`, `image.*` | `audio.input.price` (1 model) | `input_audio` / `output_audio` |

## What our source data can and cannot tell

OpenCode V2 message rows give per-message: input, output,
reasoning, cache read/write token counts (aggregated), model,
provider, timestamps. They do **not** record: cache-write TTL
split, batch vs interactive, service tier, per-modality token
split (images/audio arrive already converted to input tokens by
the provider API), grounding/tool-search charges, or the exact
prompt context size (approximated as input+cache_read+cache_write
of that step for tier selection).

## Decisions (implemented)

- Terms live in the catalog snapshot **per model**: context tiers
  (Zen/Go overrides and models.dev `tiers[]` / `context_over_200k`),
  explicit `reasoning` rate when published, `input_audio`, TTL-obj
  cache-write yields no rate (unknown, never guessed), date-effective
  multipliers, UTC peak windows. Snapshot selection is pinned to the
  billing provider's source; cross-source pricing exists only as a
  labelled fallback estimate and never feeds quota share.
- Provider policy registry keeps only what catalogs cannot say:
  source pinning, reasoning→output fallback (confirmed from official
  docs for Anthropic/OpenAI/Google — thinking/reasoning billed as
  output tokens; assumed for Zen and unlisted BYOK), peak
  applicability to list USD.
- Interactive local messages are assumed non-batch and standard
  service tier (no such flag exists in the source DB); batch and
  service-tier multipliers in catalogs are therefore not applied.
- Anything the source cannot express (cache TTL split, modality
  split, grounding) degrades to `unknown` for that line, never to a
  borrowed neighbouring rate.

Sources: live catalogs (models.dev api.json, Zen/Go /v1/models,
aggregated 2026-12-14); Anthropic thinking docs
(platform.claude.com/docs/en/build-with-claude/thinking); OpenAI
reasoning guide (developers.openai.com/api/docs/guides/reasoning);
Google Gemini pricing (ai.google.dev/gemini-api/docs/pricing:
"Output price (including thinking tokens)").
