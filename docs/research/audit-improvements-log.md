# Учёт доработок по аудитам (ведётся с 2026-12-16)

Источники находок: `2026-12-16-deep-audit-deepseek-v4.1-flash-updated.md`
(общий аудит, смержен PR #9), `2026-12-16-pr6-pr8-deepseek-review.md`
(аддендум по PR №6/№8, находки N1–N7), ревью Terra/Savant по ходу
работ. Этот файл — единый реестр: что закрыто, чем и где проверить;
что сознательно отложено и почему.

## Закрыто

| Находка | Что сделано | Коммиты / проверка |
|---|---|---|
| Индикатор N1–N7 (DeepSeek PR6/PR8) | RPC только на поддерживаемом хосте; `rpcRegistrationError` (unavailable/unresolved/throw) в status; тон по action + `· observe`; общий bounded cache-builder (без неограниченного `resolveKey`); per-part валидация GUI, `ring` отклоняется до рендерера; tsx typecheck + свежесть бандла в `verify`; TTL источника C из конфига; единый `SUPPORTED_HOST_VERSION` | PR #10 (`f1fdede`…); Terra follow-up + re-check APPROVE; `verify` exit 0 |
| D3, D7, D8, D12, D15 (доки) | identity цены = pricing basis; dry-run = ingest/sync-поток/signals, `price` без защиты; чистота домена без несуществующих `golden/`/`adr/`; historical-баннер в table-architecture; источники Go-ключа incl. double-T исключение | `fea1015`, `fcc96a9`, `f10a5e0`; Terra APPROVE |
| N4 (DeepSeek) | synthetic notice не вызывается при истёкшем hook-бюджете; флаг `invoked` отделяет «пдавлено до вызова» (retry) от «вызвано, висит» (indeterminate) | `b765bc8`, `eb1aafc`; Terra APPROVE; детерминированный тест на патченом `performance.now` |
| B9 (DeepSeek) | tier в report — только из планов `opencode-go`, не из более свежего чужого плана | `b765bc8`; регрессионный тест CLI |
| N2 (доки DeepSeek) | статус plugin-enforce не «draft PR #2»; формулировки untagged = outcomes (failures/successes/total, диагностический агрегат) | `b765bc8` |
| D4/N1 privacy eligibility | группы `ZDR+`/`ZDR<n>`/`ZDR-`/`TRN`/`UNK` по снимкам каталога; уровни advise/shadow/deny настраиваются владельцем (built-ins: ZDR+ advise, ZDR<n>/ZDR- shadow, TRN/UNK deny; inference только ужесточает); untagged — advise только от явной настройки; `deniedGroups` отдельно; хост-ограничения OpenCode первичны и не дублируются | `521f291` + аналитика Savant; Terra/Savant ревью |
| Alias-путь privacy (Terra re-check ×5 → APPROVE) | порядок снимков по `lastSeenAtMs`; owner-stamped `model_alias` (PK owner+alias) — алиасы не мигрируют и не теряются; импорт без владельца — drop, конфликты — явная ошибка по remapped snapshot; детерминированный порядок моделей; `listLatestSnapshots` вместо полной гидратации; CLI `recommend` read-only | `6aadb06`, `961b335`, `f1ffc1d`, `5b3292d`, `11ac9cb`, `5e312e8`, `4638fbf`; Terra CLOSED/APPROVE |
| CI portability | inline-скрипт `verify:plugin-compiled` ломался в bash (backslash в кавычках) — Ubuntu CI падал при зелёных тестах; замена на `String.fromCharCode(92)` | `f519731`; CI windows+ubuntu |
| Индикатор: idle `quota ?` | RPC-обработчик пилюли был строго cache-only — без Go-вызовов кэш протухал по hard-stale (2 ч), и окно навсегда показывало `quota ?`. Теперь cache-first: свежий кэш без фетча; при отсутствии пригодного снимка (нет/протух) — один ограниченный recovery-фетч через общий single-flight gate-путь, не чаще 60 с, с публикацией и без журнальной записи | `3d55be1`; тесты cold-cache recovery + rate-limit; живой десктоп: `5h ≤100% · weekly ≤4.0% · observe` |

## Открыто (реализация / отдельные пакеты)

| ID | Суть | Почему не закрыто |
|---|---|---|
| D14, B2, B3 | строгие ключи `tokens` (незнакомые → не `priced 0`), compaction вне атрибуции сигналов, user-строки всегда как границы, revoke при каждом ingest и staged-revert mask | дизайн принят владельцем; см. `docs/research/generation-package.md`: D14 — разовая конвертация dev DB в текущие форматы разбора/хранения/policy с сохранением датированной истории, без общего `runRenormalize` или нового legacy-кода; B2/B3 остаются в объёме реализации |
| B1, B6, B14 | классификатор task class; кандидаты/приоры/неиспользованные модели | advise пока только среди использованных; кандидаты — отдельный механизм (privacy-фундамент заложен) |
| D9 | петля decision journal → outcome → recommend | требует писателя в sidecar из плагина (отдельная угроза-модель v1) |
| B8 | бюджеты Zen/BYOK, per-model квоты | нет источника usage-данных вне Go |
| B10 | закрытые формы каталогов, ×0-множители, сырые payload | смена CHECK = пересборка базы; отдельное решение |
| B11, B13, B15, B16 | конфиг плагина, report monthly, производительность чтений, монолиты CLI/sidecar | гигиена по боли; часть смягчена (`listLatestSnapshots`) |
| D11, D13 | термин enforce в двух смыслах; `apiKeyEnv` vs «только MODELTALLY_*» в AGENTS | слова владельца: ограничить кодом или править AGENTS |
| §4.4 | предпосылки активации warn/block (TUI-презентация block-ошибки и др.) | гейт активации: плагин у владельца остаётся в `observe` |

Дизайн D14/B2/B3 принят владельцем 2026-12-16; строка остаётся открытой до реализации и регрессионной проверки.

Живая dev sidecar хранит 7 230 строк в старой схеме `model_alias`; разовая конвертация в формат с `owner_model_id` и проверкой сохранения соответствий описана в `docs/research/generation-package.md`. Постоянный fallback гидратации после конвертации не предполагается; находка остаётся открытой до реализации и отдельной инвентаризации веток совместимости.
