# Учёт доработок по аудитам (ведётся с 2026-12-16)

Источники находок: `2026-12-16-deep-audit-deepseek-v4.1-flash-updated.md`
(общий аудит, смержен PR #9), `2026-12-16-pr6-pr8-deepseek-review.md`
(аддендум по PR №6/№8, находки N1–N7), `2026-12-16-terra-pr10-privacy-basket1-review.md`
(проверка PR #10 / privacy / basket 1, PR #11), ревью Terra/Savant по ходу
работ. Этот файл — единый реестр: что закрыто, чем и где проверить;
что сознательно отложено и почему.

## Закрыто

P2 observer boundary: plugin не импортирует SQLite или writable sidecar,
получает только три метода lifecycle; core управляет транзакционным use-case,
адаптер связывает его с lease/writer. Guard проверяет plugin source; это не
изоляция прав процесса. P2 date precision: date-only claim хранится как
`effectiveDate` в evidence JSON, оценка около границы консервативна с учётом
возможных поясов; `observationIds` позволяет проверить `clockQuality`.
При отсутствии ссылок качество часов не установлено, сохраняется прежнее
допущение; при известном ненадёжном качестве результат unknown.

Частичные исправления cross-phase P2: `coverage.devicesIncluded` выводится из
выбранных фактов, а неизвестная форма порога `context` не оставляет базовую
ставку. Это не закрывает другие условия множителей, границу observer или
точность дат и надёжность часов; они остаются открытыми.

Отчёт `import` отдельно показывает `<table>_dropped_existing_snapshot` для
каждой из пяти таблиц дочерних строк: даже идентичная строка не сливается в
существующий снимок. Исследование интерфейсов SDK и ограничений available
models зафиксировано в `architecture.md`; авторитетность для всех policy и
общий канал CLI/plugin не доказаны.

Дополнение 18.12: новые импортированные снимки по умолчанию архивные;
локальное `catalog trust --snapshot <id>` включает конкретный снимок.
Совпадение по ключу не позволяет импорту менять локальные даты или дочерние
строки. Отметка хранится в `meta` и не экспортируется; происхождение старых
импортов не определяется задним числом. CLI и plugin используют общий
консервативный путь рекомендаций с `UNK/host_allowed_unavailable`; настоящий
host-allowed набор по-прежнему недоступен. Подробнее — audit basis §5.12.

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
| D14, B2, B3 (код) | Строгий token-shape (`normgen-3`, неизвестные ключи `tokens`/`cache` → `unknown_token_semantics`, не `priced 0`); B2 — compaction/revoked вне атрибуции сигналов при сохранении scope ретракции, все user-строки становятся границами хода (пустой/битый `text` → пустые features + `userTextAnomalies`); B3 — device-scoped revoke при каждом ingest с guard пустого source и индексированной temp-таблицей, staged revert как обратимая маска `session_v2.revert` без `revoked_at`, revoked вне сигналов и ретракция старых автоисходов | `08614ea` (ветка `feat/generation-package`); регрессионные тесты (381 тест), README; главный агент проверил diff и `npm.cmd run verify` exit 0; дизайн `3eff732` |
| PR #11: Terra-ревью PR #10 / privacy / basket 1 (доки) | Отчёт сохранён verbatim (`docs/research/2026-12-16-terra-pr10-privacy-basket1-review.md`); фактические правки доков приняты: README (GUI-пилюля есть, TUI нет; рекомендации плагин не применяет), architecture (privacy: missing атрибуты denied by default, явный owner override описан; per-task-class/region ещё не реализованы; host-allowed set не передаётся явно), plugin-enforce status + `UsageCachePort.load`, Phase 3 для `./tui` | `674f87a`, `d1da814`; merge `722ead9` в `feat/generation-package` и PR #11 смержен в `main` (`ddb1f6e`); прогон verify главным агентом |
| Phase iii: локальное одобрение импортированных правил | `tariff approve --rule ID [--as-of ISO] [--dry-run]`: строка `imported_unverified` не меняется (правила неизменяемы); одобрение добавляет новую `active`-запись с тем же scope/value/окном, `supersedes` на исходную и evidence `local_approval`. Повторное одобрение отклоняется, dry-run ничего не пишет. Запись действует в pricing после одобрения | `4818eb9`; интеграционный тест (dry-run, неизменность исходной строки, резолвер, повторный отказ); `npm.cmd run verify` exit 0 |
| P2-4 host-allowed (решение владельца 18.12) | Плагин передаёт в recommend собственный каталог хоста (`ctx.model.list`, фильтр `enabled !== false`); CLI принимает явный `--host-models provider/model,...`. Модель вне каталога уходит в `deniedGroups` с `hostRestriction: not_in_host_catalog`; без входа `hostAllowed` не заявляется и не выводится из ценового каталога/алиаса. Остаётся оговорка: каталог хоста может предшествовать settlement и не доказывает все policy | `e9e5d5c`; тесты core (маркировка/deny, отсутствие claim) и plugin-gate (host-каталог); `npm.cmd run verify` exit 0 |
| Phase iii: ставки в датированных правилах | `modeltally.tariff-rule.v1` расширен необязательными `rateOverrides` (точная ставка на миллион единиц для `kind`/`unit`/`tier`): правило может задать точную ставку вместо множителя, в том числе для non-token unit, у которого каталог не доказывает знаменатель. Каждая строка цены хранит `rateRuleAssertionId`; одинаковые ставки согласуются детерминированно, разные для одного измерения/tier дают `conflicting_rules`/unknown. Планы/окна и полный AST расписаний по-прежнему не реализованы | `9bc5241`; регрессионные тесты резолвера, tier-выбора, provenance round-trip и non-token цены; `npm.cmd run verify` exit 0 |
| Terra PR #11 — alias-only round-trip (P1) | `hydrateSnapshots` сохраняет существование alias-only владельцев как минимальные shell-записи (без выдуманных rates/privacy/usage/multiplier/canonical), ownerless rows не создают canonical-модель; алиас с двумя владельцами (один без атрибутов) остаётся `UNK`/`alias_ambiguous` после round-trip; canonicalId-only без изобретения canonical-модели; регрессионные тесты в `tests/integration/ingest.test.ts` | `70a13b1` (ветка `feat/generation-package`); главный агент проверил diff и независимо прогнал `npm.cmd run verify` exit 0 (383 теста) |

## Открыто (реализация / отдельные пакеты)

| ID | Суть | Почему не закрыто |
|---|---|---|
| D14 conversion (dev DB) | Разовая конвертация dev DB: `normgen-2` → `normgen-3`, `pricegen-policy2` → текущий partial-формат, старая 4-колоночная `model_alias` → owner-stamped; сохранить snapshots/plans/effective periods и исторические цены; backup → проверочная копия → dev DB | **выполнено 17.12.2026: копия и живая dev DB сконвертированы и приняты** (`Temp/opencode/mt-d14-conversion/verification-copy.db`, отчёт `report.md`; скрипт `.local/never-export/scripts/convert-dev-db-d14.mjs`; backup `.local/never-export/backups/modeltally-dev-history-2026-12-16-pre-d14-conversion.db`; live-отчёт `.local/never-export/d14-live-conversion-20261217.md`): 30 017 ревизий (30 008 ok / 9 error), 109 958 token rows совпали; 29 729 msg_cost strict-parse full, exact sum `2540936700660000000` сохранён, 22 030 reasoning lines → rateKind output; 24 771 attempt re-stamped; 7 230 alias rows сохранены (6 938 self + 2 extra alias + 290 alias-only shells); 16 нетронутых таблиц совпали по SHA-256; независимый acceptance главного агента `ACCEPTANCE_OK` (на копии и на живой dev DB) |
| Terra PR #11 — privacy host-allowed / per-class / region | host-allowed set не входит в recommend input; доки честно фиксируют опору на upstream host enforcement и ручное применение; missing атрибуты остаются denied by default, явный owner override (`default`/`groups`) — намеренное поведение; per-task-class policy и region eligibility отложены с классификатором B1/B6/B14 | host-allowed input — отдельный дизайн с плагином (после §4.4), не блокирует conversion/redesign; contradictions in docs закрыты в `d1da814` |
| Terra PR #11 — индикатор (P2) | recovery для снимка с истёкшими окнами (в пределах hard-stale); общий deadline на весь cache-path RPC/status; GUI-строки при `warn` не должны быть `danger`; актуальные комментарии про recovery-fetch и runtime-проверка GUI bundle (если заявляется) | приняты как follow-up PR #10, редизайном не отменяются; отдельный фикс после приоритетного conversion/next design; §4.4 остаётся закрыт, плагин `observe` |
| B1, B6, B14 | классификатор task class; кандидаты/приоры/неиспользованные модели | advise пока только среди использованных; кандидаты — отдельный механизм (privacy-фундамент заложен) |
| D9 | петля decision journal → outcome → recommend | требует писателя в sidecar из плагина (отдельная угроза-модель v1) |
| B8 | бюджеты Zen/BYOK, per-model квоты | нет источника usage-данных вне Go |
| B10 | закрытые формы каталогов, ×0-множители, сырые payload | смена CHECK = пересборка базы; отдельное решение |
| B11, B13, B15, B16 | конфиг плагина, report monthly, производительность чтений, монолиты CLI/sidecar | гигиена по боли; часть смягчена (`listLatestSnapshots`) |
| D11, D13 | термин enforce в двух смыслах; `apiKeyEnv` vs «только MODELTALLY_*» в AGENTS | слова владельца: ограничить кодом или править AGENTS |
| §4.4 | предпосылки активации warn/block (TUI-презентация block-ошибки и др.) | гейт активации: плагин у владельца остаётся в `observe` |

Дизайн D14/B2/B3 принят владельцем 2026-12-16; код реализован в ветке `feat/generation-package` (`08614ea`), главный агент проверил diff и `npm.cmd run verify` (exit 0, 381 тест). Разовая конвертация живой dev sidecar в текущие форматы выполнена и принята 17.12.2026 (подробности в строке D14 conversion и ниже). Постоянный fallback гидратации после конвертации не предполагается; инвентаризация веток совместимости — отдельный следующий пункт.

PR #11 (отчёт Terra + правки доков) влит merge-коммитом `722ead9` в `feat/generation-package` и отдельно смержен в `main` (`ddb1f6e`, 17.12.2026); его вопросы решаются под наш план: (1) сейчас действуем только по alias-only P1 (уже исправлен `70a13b1` до конвертации alias) и фиксируем доки; индикаторные P2 — отдельный follow-up, задача `#12` написана в GitHub `@Leonid-Se`; host-allowed/per-class/region — документально и отложено с классификатором; (2) исполнитель — обычный контур Luna/субагент с приёмкой главного агента, не отдельная сессия Terra; (3) missing attribute остаётся denied by default, явный owner override (`default`/`groups`) — намеренное поведение, отражённое в architecture; §4.4 не пройден, enforcement не включается.

Дизайн `dated-tariff-rules` (PR #15/#16) получил решения 17.12.2026: граница обещания A/B/C подтверждена владельцем; startup — вариант C (неблокирующий refresh, немедленный расчёт по известному состоянию и пересчёт задним числом через `supersedes` при появлении любого свидетельства из §6, без очереди pending-фактов/барьера; граница `T >= max(L, X)` для локального запуска); в алгоритм границы включены все источники: официальные точные даты, session-события/ошибки/model-switched, OpenCode source `data.cost`/`stored_cost_text`, account `/usage`/`residual_observation`, native/logs, каталоги/docs/tracker как evidence разной силы; writer — вариант B (opt-in in-process сборщик через узкий append-only collection-порт; голосование Terra B, Savant B, Sol A, решение главного агента B 2:1, привилегия/угроз-модель отдельно); payload policy §4.1 принята; открыты retention/объём после замера и промеры startup lifecycle.

D14 conversion copy accepted 17.12.2026: script `.local/never-export/scripts/convert-dev-db-d14.mjs` (refuses live path without `--allow-live`), pre-conversion backup `.local/never-export/backups/modeltally-dev-history-2026-12-16-pre-d14-conversion.db`, verified copy `Temp/opencode/mt-d14-conversion/verification-copy.db`. Subagent report + main independent acceptance both passed; no unresolved rateKind/alias cases (one warning: reasoning line `01M9W78JPB0DYAJVKVT1XA2BGV` has no same-fact output line, verified against snapshot output rate 0). After copy acceptance, the same script was applied to the live dev DB `~/.local/share/modeltally/modeltally.db` (report `.local/never-export/d14-live-conversion-20261217.md`) and re-verified by the main independent acceptance: `ACCEPTANCE_OK` (stamps normgen-3 / pricegen-policy2-partial1, 29 729 strict full msg_cost, exact sum preserved, 24 771 attempts, 7 230 alias pairs preserved, 16 unchanged tables SHA-256 identical, hydration/listPricedFacts ok).
