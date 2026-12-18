# Независимый аудит ModelTally по issue #37 — сводный отчёт

> **Статус на 19.12.2026.** Снимок независимого аудита состояния `main` `55236f6`.
> Актуальный статус исправлений и очередь: [audit-improvements-log.md](audit-improvements-log.md).

- **Состояние:** `denII-sudo/modeltally`, `main`, HEAD `55236f6`.
- **Диапазон:** `6299c67..55236f6` (60 коммитов; точка `6299c67` — cross-phase аудит Savant, PR #31).
- **Формат:** read-only аудит кода; живые БД владельца, `opencode.db`, source DB и `.local/never-export` не открывались; сеть не использовалась. Синтетические проверки — на временных БД под `Temp/opencode`, рабочие временные файлы удалены.
- **Материалы участников (исправлены после перекрёстных проверок):**
  [Terra 6.1 high](2026-12-19-audit-37-terra.md) · [Sol 6.2 medium](2026-12-19-audit-37-sol.md).

## 1. Организация аудита

1. По краткому обзору бенчмарков/отзывов (декабрь 2026) Sol 6.2 сильнее в общем reasoning/coding (Terminal-Bench, FrontierCode, Intelligence Index), Terra 6.1 дешевле и сильна в agentic/long-context задачах. Из-за этого обе сессии получили **одинаковый полный объём** проверки, но разные акценты:
   - **Terra 6.1 high** — практическая корректность реализации, edge-case’ы, воспроизводимые дефекты (pricing/правила/ставки, поколения, импорт/экспорт, retention, fetch, D13, plugin runtime).
   - **Sol 6.2 medium** — смысл логики, контракты, границы доверия/приватности, согласованность кода с реестром и утверждениями (плюс динамические синтетические проверки).
2. Каждая сессия перепроверила **все** прежние находки Savant/Terra/Luna по коду (вердикт + файл:строка/тест), затем искала новые дефекты в областях из issue #37.
3. **Кросс-проверка в два круга:** Terra проверила новые находки Sol; Sol проверила находки Terra и расширила их синтетическими матрицами; затем обе отдельно проверили слабые пункты (доверие импортированным `launch`/`boundary_evidence`, расхождение `providerAliases`, прямые обходы fail-closed множителей, семантика tier override). Разногласия разрешены по коду и воспроизведению; Terra исправила свои прежние вердикты A1/A5 на «исправлено неполно».
4. Главный агент самостоятельно просмотрел ключевые места, перепроверил находки по коду и воспроизведения Sol, выполнил финальный `npm.cmd run verify`.

## 2. Итог

**Pass with findings: P1 не подтверждён; подтверждено 10 P2 и 3 P3.** Также остаётся один вопрос владельцу по семантике tier override (не классифицирован как дефект до решения).

Наиболее существенные P2: ложная определённость цены из каталожных множителей (включая обход через `rateOverrides`), authority из импортированных `boundary_evidence`/`launch`, heartbeat как ложное подтверждение refresh, неизвестный результат нового поколения не отзывает старую голову, неполная проекция экспорта и потеря legacy clock references, `tariff approve --dry-run` пишет в БД, порядок снимков при равном времени, буферизация ответа catalog fetch до проверки лимита, постоянный dedupe warning после неуспешного `entry.put`, импорт timestamp вне safe-range.

**Проверка:** `npm.cmd run verify` на `55236f6` с зависимостями из lock-файла (`@opencode/plugin` 2.6.1) — **497 тестов, 496 pass, 0 fail, 1 skipped, exit 0**, `verify:plugin-compiled ok`. Sol независимо получила те же 496 pass / 1 skipped на изолированной копии. Живые БД и сеть не использовались.

## 3. Новые и остаточные находки

### P2

| ID | Находка | Файлы / доказательство | Рекомендация |
|---|---|---|---|
| **A1** | **Каталожные множители дают ложную цену: теряется конъюнкция условия и признак неизвестности.** (a) `when:{date:{gte},utc_days,utc_hours}` или `all` уплощаются: `parseDateMultipliers` и `parseTimeMultipliers` независимо извлекают части, pricing перемножает их. Sol: для `factor:3` три момента дали `30000/90000/30000` вместо `10000/30000/10000`; с `date` внутри `all` дата потеряна (`30000/30000/10000`), с обоими условиями внутри `all` потеряно всё правило (`10000/10000/10000`). (b) Без override молча отбрасываются `factor:0.00001`, `factor:-1`, неизвестный weekday (`monx`), окно без `utc_days` → `priced`, фактор `10000` (намеренный пропуск batch сохраняется). (c) Неразрешённый множитель (`not`) очищает `rates`, но сохраняет `timeMultipliers: []`; активный input `rateOverride` затем восстанавливает ставку → `priced` с фактором `10000` вместо `unknown`. | `src/adapters/catalog/normalize.ts:74–125,135–148,184–188,374–389`; `src/core/pricing.ts:215–240,390–425,430–485`. | Сохранять семантику полного условия или отклонять его; неизвестность множителя должна переживать нормализацию/хранение и блокировать override. Две отдельные регрессии: (b) без override и (c) с override. |
| **A2** | **Импортированные `boundary_evidence` и `launch` получают authority.** Sol через обычный `import` загрузила scoped `official` (exact и date-only) и `client` launch (`confirmed`/`completed`): `tariff report` сменил `unknown` на `resolved`, `newTariffApplies:true` и для локальной, и для импортированной ревизии. Архив с чужим `deviceId` в заголовке добавил launch с `device_id` локальной ревизии. Противоречит модели угроз (импорт недоверен, hash не доказывает authority). | `src/adapters/sidecar/sidecar.ts:4059–4060,3022–3123`; `src/cli/main.ts:790–814,1651–1670`; `docs/research/writer-threat-model.md:16–22`; `docs/research/dated-tariff-rules.md:279–301`. | Импортированные строки сохранять для аудита, но исключать из resolver по умолчанию; допуск внешнего evidence — отдельное подтверждение владельца по записи/scope. Тесты для exact/date/launch и `as-of`. |
| **A3** | **Heartbeat превращает обычный launch в подтверждённый refresh (ложная и ретроактивная authority).** GUI шлёт `launch`, затем каждые 60 с `heartbeat` без результата refresh; `heartbeat` переводит `started`/`uncovered` в `confirmed`, а чтение использует `launched_at <= cutoff` с **текущим** `refresh_status`. Sol: cutoff `L+1s` до heartbeat давал `refreshConfirmed:false`, после heartbeat на `L+60s` — `true`. | `src/adapters/sidecar/sidecar.ts:2804–2830,3101–3123`; `packages/opencode-plugin/gui/init.js:51–89`; `packages/opencode-plugin/src/index.ts:608–613`; `src/cli/main.ts:809–813`; `src/core/tariff-boundary.ts:72–76`. | Отдельное подтверждённое событие refresh с временем и привязкой к scope/run; проверять его время относительно `as-of`. До подтверждения launch не даёт authority. |
| **A4** | **Unknown нового поколения не отзывает старую активную голову.** При активном full-факте старого поколения и ошибке текущей нормы/`unknown_tariff_rule` вызов `runPricing({reprice:true})` ищет/отзывает голову только с `PRICE_GENERATION`: Sol получила `unknown=1`, `superseded=0`, старый head остался активным, `listPricedFacts` вернул одну цену. Для full/partial fallback к старой голове есть, для unknown — нет. | `src/core/pricing-run.ts:100–142,186–197,274–294`; `src/adapters/sidecar/sidecar.ts:2358–2365`. | Зафиксировать семантику `--reprice` для mixed generations: при отзыве текущей оценки append-only retraction должна связываться со старой головой; исторический `--as-of` должен продолжать её видеть. |
| **A5** | **Экспорт пропускает непроецированные JSON/free-text поля и может потерять доказательство часов.** Через `SELECT *` без проекции уходят `rule_assertion.scope_json`/`value_json` (неизвестный формат проверяется только на синтаксис JSON) и `boundary_evidence.scope_json`; `interpretation.result_json.notes` принимает произвольную строку. Обратно: `projectBoundaryEvidence` превращает legacy-массив `["missing-clock-reference"]` в `{}`, тогда как читатель трактует такую ссылку как `unknown`; после round-trip `clockQualities: []` проходит `.every(...)` как надёжный. Synthetic sentinel вышёл из `scope_json` без изменений. | `src/adapters/sidecar/sidecar.ts:323–377,481–511,3070–3085,3299–3342,4027–4059`; `src/core/tariff-rules.ts:224–232`; `src/cli/main.ts:790–814`. | Проекция по схемам для каждого JSON-поля; непрозрачные данные — с явной отметкой `withheld`; канонизация legacy refs без потери `unknown`; тест `import → export → import`. |
| **A6** | **Выбор снимка при равном `fetchedAtMs` зависит от порядка входа.** `priceMessage` и `listSnapshots` сортируют только по времени и берут первый; helper `snapshotInEffectAt` выбирает больший id. Sol: два Go-снимка с одинаковым временем и разными ставками дали разные выбранные id/цену для `[a,z]` и `[z,a]`. | `src/core/pricing.ts:349–370`; `src/adapters/sidecar/sidecar.ts:1491–1498`; сравнить `src/core/catalog.ts:161–180`. | Единый comparator `(fetchedAtMs desc, id desc)` во всех путях, включая положительный usage/latest/fallback; тест на `priceMessage` в обоих порядках. |
| **A7** | **Catalog fetch: лимит 16 MiB проверяется после полной буферизации, 20 с — отдельно на каждый redirect.** `await res.text()` сначала читает всё тело, затем `Buffer.byteLength`; каждый redirect получает новый `AbortSignal.timeout(20s)` (до 4 запросов). | `src/adapters/catalog/fetch.ts:175–205`. | Потоковое чтение с накопительным лимитом байтов и отменой; один общий deadline на redirects и чтение; тест chunked-потока без `Content-Length`. |
| **A8** | **`tariff approve --dry-run` изменяет БД.** Dry-run не включён в `dryRunReadOnly` (там только ingest/sync/signals compute), поэтому общий CLI open делает writable `create:true`, `ensureDevice` и retention sweep до проверки `dryRun`; `!dryRun` защищает только вставку правила. Sol: до `{blob:1, device:undefined, rules:1}`, после dry-run `{blob:0, device:создан, rules:1}`. | `src/cli/main.ts:195–240,823–868`; `src/adapters/sidecar/sidecar.ts:4464–4472`. | Read-only open без `ensureDevice`/sweep для preview; тест неизменности всех записей, включая БД без device ID и отказ команды. |
| **A9** | **Дедупликация warning считает неуспешный `entry.put` доставленным.** `boundedEntry` записывает `state.value`/`state.entryKey` до I/O; `writeEntry` поглощает ошибку `entry.put`; следующий идентичный warn попадает в dedupe и не повторяет запись. | `packages/opencode-plugin/src/index.ts:302–346`. | Фиксировать применённую идентичность после подтверждённой записи, сохранив защиту от дублей и поздних completions. Тест: первый `put` reject, второй идентичный warn успешно повторяет вызов. |
| **A10** | **Импорт принимает недопустимые timestamp.** `INTEGER_COLS` проверяет только лексему целого, без диапазона/safe integer для дат: Sol сохранила `price_snapshot.fetched_at` `-1` и строку `"9007199254740993"`; при гидратации значение теряет точность через `Number`. (Исходные примеры Savant с нечисловым временем/privacy-флагами закрыты.) | `src/adapters/sidecar/sidecar.ts:3417–3431,3561–3583`; DDL `:127–131`. | Для временных колонок — неотрицательный safe-integer диапазон (числа и строки), отдельно от точных bigint-сумм; тесты обеих форм. |

### P3

| ID | Находка | Файлы / доказательство | Рекомендация |
|---|---|---|---|
| **B1** | **Retention sweep выполняется только при `create: true && !readOnly`, а не при любом write-open.** Observer открывает `{create:false}` (writable) и sweep не запускает; реестр формулирует шире («при каждом открытии на запись»). | `src/adapters/sidecar/sidecar.ts:4464–4472`; `src/adapters/sidecar/observer-runtime.ts:9–13`; `docs/research/audit-improvements-log.md:50`. | Отделить sweep от инициализации схемы или сузить контракт; тест `create:false, readOnly:false`. |
| **B2** | **Строка меню GUI в режиме `warn` показывает `danger`.** `toneOf` смотрит только пороги остатка, игнорируя `state.action`; главная пилюля учитывает action. Sol на harness: при `action:"warn"` и остатке 4% ниже block-порога 5% — `pill=warning`, `menu=danger`. Реестр указывает тон как исправленный. | `packages/opencode-plugin/gui/init.js:183–219`; `tests/integration/plugin-gui-psychoscript.test.ts:108–135`; `docs/research/audit-improvements-log.md:98`. | Учитывать action/mode либо явно задокументировать, что цвет строки означает остаток, а не действие; тест на `warn` ниже block-порога. |
| **B3** | **CLI и plugin status расходятся по `providerAliases` в классификации privacy рекомендаций.** CLI заполняет глобальный `CATALOG_PROVIDER_ALIASES` из config; плагин отвергает эту опцию и вызывает общий core без алиасов; consensus зависит от `policyForProvider`. Sol: `custom-go → opencode-go` дал в CLI `ZDR+ / advise`, без алиаса/через входы status-адаптера — `UNK / alias_ambiguous / denied` (host-allowed не нарушается, применение ручное). Отмечалось в ревью Terra 16.12; явного решения владельца не найдено. | `src/cli/main.ts:164–171`; `src/cli/config.ts:30`; `packages/opencode-plugin/src/options.ts:58–73,104–109`; `packages/opencode-plugin/src/index.ts:713–732`; `src/core/privacy.ts:212–245,255–277`; `docs/research/2026-12-16-terra-pr10-privacy-basket1-review.md:51`. | Передавать одинаковый явный alias-map обоим вызовам либо задокументировать различие и снять обещание «answers cannot diverge» (`privacy.ts:247–253`). |

## 4. Вопросы владельцу и слабые места (не дефекты до решения)

1. **Tier override против tier каталога.** `rateOverrides` описывает точную ставку для `(kind, unit, tier)`, а код при любом применимом override заменяет им всю размерность, даже если у каталога есть более высокий tier (например override tier 0 и catalog tier 200k). Контракт (`docs/research/dated-tariff-rules.md:114–117,148–164`) не задаёт правило объединения двух сеток; тесты проверяют выбор только между overrides (`tariff-phaseii.test.ts:1531–1586`). Нужно решение: override заменяет размерность целиком или merge по tier; затем тест на пару tier 0 / 200k.
2. **Политика доверия импортированным evidence (A2):** какие импортированные `official`/`launch` записи допустимо принимать, если вообще; нужен ли явный trust-флаг по записи/scope.
3. **D13 / `providerAliases` (B3):** если CLI и plugin должны давать одинаковые рекомендации — согласовать источник алиасов; если разные конфигурационные контексты допустимы — зафиксировать это явно.
4. **Recovery и реальный хост (не проверялось динамически):** recovery помечает `in_progress` попытки, но не закрывает orphaned `launch` (`src/core/observer.ts:318–350`); dispose во время ещё не завершённого launch RPC; доставка synthetic notice/`close` на реальном Desktop 2.6.4; GUI window-half не проверяет версию хоста (уже отложено в реестре).
5. **Низкоприоритетные вопросы:** смена `payloadTtlDays` не пересчитывает существующие `retention_expires_at` (sweep использует записанный срок и текущий budget); Go-кэш различает URL и источник ключа, но не смену значения под тем же env-именем (переключение аккаунта без смены URL/имени).

## 5. Вердикты по прежним находкам

### Savant P2

| № | Вердикт | Доказательство / остаток |
|---|---|---|
| 1 | **Исправлено частично; остаток A10** | Privacy-флаги `0/1/null` и целочисленность проверяются (`sidecar.ts:3417–3470,3561–3583`), но диапазон/safe integer времени — нет (A10). |
| 2 | **Уже исправлено** | Проверяются PK и non-PK UNIQUE (`sidecar.ts:3593–3668`); тест `tariff-phaseii.test.ts:927`. |
| 3 | **Уже исправлено** (граница импортов) | Плагин импортирует только `plugin-runtime.ts`; наружу три lifecycle-метода + read-only recommend; guard-тест `observer-boundary-guard.test.ts`. Это не OS-изоляция. |
| 4 | **Исправлено в принятом объёме; остаток B3** | Host-каталог реализован (`ctx.model.list`, CLI `--host-models`, `not_in_host_catalog`); полнота policy хоста классифицирована владельцем как оговорка. Расхождение CLI/plugin по `providerAliases` остаётся (B3). |
| 5 | **Исправлено неполно; остатки A2, A3** | Клиентский launch и device/run пишутся, retry есть, `started` сам по себе не authority. Но heartbeat ложно подтверждает refresh, а импортированный launch получает authority. |
| 6 | **Остаточный дефект A1** | Отрицание/`context.gte` закрыты тестом `catalog-pricing.test.ts:285`, но составное условие и fail-closed пути/A1 остаются. Date-only множитель — отдельный контракт (UTC-полночь). |
| 7 | **Исправлено для исходного сценария; остаток A5** | Date-only сохраняется, ненадёжные часы → unknown (`tariff-boundary.ts:37–67`, `tariff-report.test.ts:131–188`); экспорт теряет legacy clock refs и может превратить unknown в надёжное. |
| 8 | **Уже исправлено** | `devicesIncluded` выводится из выбранных фактов, уникализируется и сортируется (`main.ts:1126–1135`; также `reconcile.ts:634`). |

### Savant P3 (нумерация источника 1–6, 9–14)

| № | Вердикт | Доказательство / остаток |
|---|---|---|
| 1 | **Принятая конфигурация, не дефект** | Default `warn`, `block` не включён по решению владельца; видимость synthetic notice пользователю не доказана. |
| 2 | **Исправлено неполно; остатки B1, A8** | Sweep при обычном CLI write-open есть (`sidecar.ts:4464–4472`, тест), но не при `create:false` observer (B1) и не периодический; dry-run `tariff approve` пишет (A8). |
| 3 | **Исправлено для проверяемых POSIX-путей** | `0600` sidecar/cache/journal/lock, `0700` state-каталог (`state-writer.ts:18–31,54–71`). Windows ACL, backup/WAL — платформенная оговорка; POSIX-тест на Windows пропущен. |
| 4 | **Подтверждаю остаток A5** | Часть JSON/причин отфильтрована, но `scope_json/value_json`, `notes`, потеря legacy refs остаются; реестр объявляет исправление шире кода. |
| 5 | **Исправлено в оговорённом объёме** | Committed `observer_attempt:*` ≤256, `delete-all` очищает; `in_progress` сохранён для recovery (`sidecar.ts:2789–2793,2945–2962`). |
| 6 | **Подтверждаю частично (отложенный остаток)** | GUI harness и прямой `close` есть; window-half не проверяет версию хоста (реестр), реальный close/доставка не проверены. |
| 9 | **Уже исправлено** | `start → version → tier → plan id` (`plans.ts:151–199`; тест `plans-reconcile-export.test.ts:116–138`). |
| 10 | **Исправлено частично; остаток A6** | Счётчики исключают архив, `snapshotInEffectAt` выбирает больший id; `priceMessage` и `listSnapshots` обходят helper. Refetch архивного hash требует trust — текущая политика. |
| 11 | **Уже исправлено** | Округление вверх в `plan.ts:48–54` и `reconcile.ts:272–281`; тест `plans-reconcile-export.test.ts:184–191`. |
| 12 | **Исправлено частично; остаток A7** | Timeout, 16 MiB, same-origin redirect есть, но лимит после `res.text()` и deadline на каждый redirect. |
| 13 | **Частично / нужен отдельный проход** | `readLastUserMessages` остаётся только в порте/реализации (`ports.ts:77`, `reader.ts:281`); комментарий `accepted_at` и SDK pin согласованы. Полная инвентаризация мёртвого кода не делалась. |
| 14 | **Учтённый остаток** | Датированные документы имеют баннер «Снимок»; README/dated rules обновлены. Реестр переоценивает retention/export/warn (B1/A5/B2). |

### Terra и Luna

| Пункт | Вердикт |
|---|---|
| Terra: rate-only `when` | **Уже исправлено** (`tariff-rules.ts:170–205,299–308`; тест `tariff-phaseii.test.ts:1433`). |
| Terra: reasoning override | **Уже исправлено** (`pricing.ts:430–461`; тест `:1475`): собственная reasoning-ставка/override до output-fallback. |
| Terra: `null` tier | **Уже исправлено** (`tariff-rules.ts:155–164`; тест `:1464`). |
| Terra: нейтральность rate-only, approval clock | **Уже исправлено** (`factorExplicit:false` не участвует в конфликте факторов; approve отвергает pre-epoch и валидирует строку). Побочный эффект preview — A8. |
| Terra: поколение цен и конвертация | Stamp `pricegen-policy3-rules1` исправлен (`pricing.ts:55`). **Выполнение разовой конвертации dev DB независимо не проверено:** скрипт/backup в запрещённой области; нужен отдельный обезличенный отчёт «до/после» с проверкой цепочек ссылок. |
| Terra: две головы поколений | **Исправлено для успешного full/partial** (`pricing-run.ts:186–218,235–260`; тест `tariff-phaseii.test.ts:1590`); путь unknown — A4. |
| Terra: потерянный `close` | **Исправлено в коде/harness** (`gui/init.js:92–104`; тест `plugin-gui-psychoscript.test.ts:206`): прямой best-effort вызов при dispose. Доставка на хосте и гонка с незавершённым launch не проверены. |
| Luna: `null` Go-окна | **Уже исправлено** (`go-usage.ts:55–81`; `paths-fetch.test.ts:191`). |
| Luna: raw при `norm_status='error'` | **Уже исправлено** (`sidecar.ts:818–830`; `tariff-phaseii.test.ts:147–173`). |
| Luna: stale-строки/TTL меню, clamp cutoff, rejection close | **Уже исправлено** (`gui/init.js:97–103,202–242`; `ingest.ts:38–40`; тесты `plugin-gui-psychoscript.test.ts:161,196`, `tariff-phaseii.test.ts:105–109`). Тон меню в `warn` — B2. |
| Luna: boundary guard и динамические импорты | **Уже исправлено для литеральных форм** (рекурсивно по `.ts`, точный allowlist, `from`/`require()`/`import()`; `observer-boundary-guard.test.ts:6–48`). Regex не ловит вычисляемые пути и bare side-effect import — граница соглашения. |
| Luna: export status | Статус в реестре отражён, но полнота защиты не подтверждена — A5. |
| Luna: query-fingerprint кэша | **Уже исправлено** (`usage/key.ts:30–51`; `usage-key.test.ts:105–115`). |

## 6. Проверено и корректно

- `rateOverrides` задаёт точную list-ставку на миллион единиц для `(kind, unit, tier)`, включая non-token; множитель применяется отдельно; rate-only правило нейтрально к множителю; одинаковые ставки согласуются детерминированно, разные для одного tier → `conflicting_rules`; `rateRuleAssertionId` проходит serialization/storage/export/import (`tariff-phaseii.test.ts:1404–1569`).
- Явный `factor: 0` сохраняется как ноль; положительный множитель, округлившийся в 0, не становится бесплатным; отсутствующая ставка не превращается в бесплатную.
- `supersededFactIds` вычисляется один раз на чтение и применяется в классификации, skip-set и default facts; тарифный `as-of` использует отдельную историческую проекцию и не теряет предшественника до даты коррекции (`sidecar.ts:929–939,984,1031,2362–2365`; `tariff-corrections.ts:71–84`).
- D13: кастомный `goUrl` читает env-ключ только из явно спаренного `apiKeyEnv`, credential store не используется; официальный endpoint сохраняет env → store; fingerprint полного URL в identity кэша, query/секреты не хранятся открыто (`usage/key.ts:30–73`; `usage-key.test.ts:57–117`).
- Observer: opt-in, узкий порт импортов, lease/fencing при публикации, committed markers ограничены; серверный setup не объявляет client launch.
- Partial `/usage`: отсутствующее обязательное окно больше не выбрасывает снимок; `null` required rolling/weekly отвергается, monthly `null` допустим.
- Импорт: non-PK UNIQUE конфликты и privacy-три-состояния проверяются; `msg_cost` new generation требует `lines_json`; `accepted_at` проверяется на non-negative safe integer, fallback на `priced_at` — только для legacy без fact id.
- Privacy host-allowed: без входа `hostAllowed` отсутствует и не выводится из каталога/алиаса; исключённые пары идут в `deniedGroups` с `not_in_host_catalog`.
- Plan version tie и округление производных процентов вверх — исправлены и покрыты тестами.

## 7. Что осталось непроверенным

- Фактическая разовая конвертация dev DB (перештамповка поколения и legacy identity), backup и сохранность всех ссылок: запрещённые условиями аудита файлы не открывались; суммы/реестр сами по себе не доказывают полное отображение ID.
- Реальный Desktop/TUI-хост 2.6.4 (SDK в проекте 2.6.1), доставка `close`, видимость synthetic notice, Windows ACL/WAL/backups, реальный сетевой transport.
- Полная инвентаризация мёртвого кода/устаревших контрактов и всех исторических путей экспорта.
- Не считать дефектами по условиям: отсутствие GUI-API 2.6.4 (запланировано на следующую переделку GUI), неактивный `block` при `warn` по решению владельца, отложенный Descriptor V2 для missing unit.
