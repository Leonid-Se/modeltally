# Поколенческий пакет D14/B2/B3: строгий token shape, сигналы, revoke

Статус: **аналитика + дизайн, кода ещё нет** (ветка `docs/generation-package`,
2026-12-16). Воспроизведение находок — read-only пробами по живой source DB и
sidecar; временные скрипты лежали в `Temp/opencode/mt-genprobe-20261216/`.
Компаньоны: `docs/research/2026-12-16-deep-audit-deepseek-v4.1-flash-updated.md`
(строки D14/B2/B3), `docs/research/auto-signals-design.md`,
`docs/research/partial-pricing.md` (§5 поколения), `docs/architecture.md`.

## 0. Что входит и что нет

Входит:
- **D14.** Строгая проверка ключей `tokens` и новый `normgen-3`; незнакомый
  ключ — `norm_status='error'` → `pricing_attempt.unknown_token_semantics`,
  никогда не «priced 0». Дизайн перенормализации из сохранённого `raw_data`.
  Правка формулировки architecture: один V2-адаптер формы токенов, а не
  «per-provider token adapters».
- **B2.** Compaction не участвует в атрибуции авто-сигналов; `data.text` больше
  не является условием существования user-факта (граница хода); незнакомые
  ключи `tokens` → не zero (закрывается D14).
- **B3 (механика).** Детект удалённых строк source на каждом ingest, а не только
  на full-audit; учёт staged session revert без изменения раскладки; revoked
  ревизии не участвуют в сигналах, старые автоматические исходы на них
  отзываются при пересчёте.

Не входит (отдельные решения владельца):
- **B3 (хранение):** ротация `raw_data`, локальность `title`/`directory` в
  `src_session`. `raw_data` — единственный источник перенормализации, поэтому
  его ротация противоречит этому пакету и требует отдельной политики хранения.
- B1/B6/B14 (task class, кандидаты/приоры), D9 (journal→outcome), B8/B10/B11/
  B13/B15/B16, §4.4 активации warn/block. Плагин остаётся в `observe`.

## 1. Воспроизведение на живой базе (read-only)

Снимок sidecar (`~/.local/share/modeltally/modeltally.db`, layout `current`) и
source (`~/.local/share/opencode/opencode.db`) на 2026-12-16. Source менялся
во время проб (33 183 → 33 200 usage-сообщений); sidecar — на момент последнего
ingest (30 013 сообщений), поэтому разница «в source новее» — ожидаемая
 stale-картина, не находка.

### 1.1 D14

Sidecar: 30 017 ревизий = 29 454 `assistant` + 563 `compaction`; 30 013
различных message-id (4 сообщения имеют несколько ревизий).
- `normgen-2`: 30 008 `ok` (29 445 assistant + 563 compaction), 9 `error`
  (все assistant). Все 9 — без `tokens`, без `error` и без `finish` (неполные
  строки), т.е. корректное `unknown_token_semantics`.
- `msg_cost` (`pricegen-policy2-partial1` / `normgen-2`): 24 195
  `retroactive_estimate`, 4 967 `at_time`, 567 `no_usage` (161 assistant с
  `error` + 406 compaction с `error`; все `no_usage` несут `error`).
- `pricing_attempt` с `unknown_token_semantics`: 20 строк (18 привязаны к
  `normgen-2 error`, 2 — к `ok`; исторические/повторные попытки, не меняем).

Source (снимок формы, все провайдеры `openai`, `opencode`, `opencode-go`,
`huggingface`): у assistant/compaction ровно ключи `tokens` =
`{input, output, reasoning, cache}`, `cache` = `{read, write}`; незнакомых
ключей — 0. Compaction: 571 строка, из них 407 — error без `model`/`tokens`,
164 — с `model` и той же формой токенов. Вывод: отдельные token-адаптеры по
провайдерам не нужны, форма V2 единая; различия провайдеров живут в
pricing-policy.

Прямое репро бага (`dist/src/core/token-shape-go.js`):
- `normalizeGoTokens({input: 10, thinking: 500})` → `ACCEPTED input=10`;
- `normalizeGoTokens({input: 10, cache: {read: 5, write_5m: 7}})` → `ACCEPTED
  input=10,cache_read=5`.

### 1.2 B2

- Авто-исходы sidecar: 38 (13 `auto_repeat_request`, 7 `auto_rework`,
  18 `auto_tool_error`). 1 `auto_rework` нацелен на revoked-ревизию.
- Симуляция текущего `computeAutoSignals` по facts sidecar + tool-parts source:
  3 024 user-факта, 30 013 assistant/compaction-фактов, 3 024 хода, 38 драфтов.
  - Без compaction-фактов — те же 38 драфтов (в текущих данных триггеров на
    compaction нет — баг латентный).
  - Compaction оказывается последним assistant в 29 ходах (в 2 из них модель
    `NULL` — error-compaction); такой ход может выдать repeat/rework на
    compaction-модель или молча потерять сигнал (push требует provider+model).
  - Мини-репро на `computeAutoSignals`: user `u1`, assistant `a1`, compaction
    `c1` (provider `openai`, model `compaction-model`), повторный user `u2` →
    драфт `auto_repeat_request` на `c1`, а не на `a1`.
  - Без revoked-фактов — 37 драфтов (исчезает исход на revoked-цели).
- Source user-строки: 3 356, у всех `data.text` — строка; 3 354 непустых,
  2 пустых. `ingestUserMessages`/`collectUserFactsDryRun` (`main.ts:283-291`,
  `:356-364`) молча пропускают пустой/отсутствующий/нестроковый `text` или
  битый JSON — теряется граница хода. Добавление 2 пустых границ в симуляцию
  текущие 38 драфтов не меняет (латентный баг).

### 1.3 B3

- Ревизии sidecar: 2 212 revoked (2 207 assistant + 5 compaction), все
  помечены одним timestamp полного аудита. 2 209 последних ревизий revoked —
  все отсутствуют в source (реальные удаления). 3 revoked-ревизии
  перекрыты более новыми, 1 активная ревизия не последняя.
- Последние активные: 27 804 (27 246 assistant + 558 compaction) — все пары
  `(message_id, src_rowid)` присутствуют в source. 5 396 usage-id source ещё
  не доехали в sidecar (stale ingest).
- `session_v2.revert`: колонка есть; в source 1 136 сессий, непустых
  `revert` — 0 (формат в живых данных не наблюдаем). В установленном
  OpenCode 2.5.1 (`opencode-cli.exe`) найден codec `Session.Revert.Persisted`:
  персистентный JSON — обёртка `{source:"current"|"legacy", revert:{...}}`,
  внутри `revert: {messageID, partID?, snapshot?, files?}`; UI скрывает
  сообщения от `messageID` и далее (граница сама скрыта), `revert` ставится
  stage-операцией, очищается clear/commit. Точное поведение commit (удаляет ли
  строки `session_message` или только снимает маркер) на живой базе не
  проверялось — дизайн ниже покрывает оба случая и требует фикстуру в тестах.
- `listAssistantMessagesForSignals` (`sidecar.ts:1551`) берёт
  `source_type IN ('assistant','compaction')` без фильтра `revoked_at`, поэтому
  revoked-цель попадает в драфты (см. 1.2). Это же означает, что при отзыве
  revoked-цели из сигналов её старый автоматический исход надо отзывать
  отдельно (scope ретракции).

## 2. D14: `normgen-3`, строгие ключи, перенормализация

### 2.1 Строгая нормализация (новое поколение)

`src/core/token-shape-go.ts`:
- `NORM_GENERATION = "normgen-3"`.
- Валидация `tokens`: plain object; множество ключей ⊆
  `{input, output, reasoning, cache}`; любой незнакомый ключ (включая
  незнакомый ключ в `cache`) → `TokenNormError` с путём ключа. `cache`
  отсутствует/null → пусто; присутствует и не plain object (массив, число,
  строка) → ошибка; ключи `cache` ⊆ `{read, write}`.
- Значения — как сегодня: неотрицательные safe integer/bigint; null/undefined
  считаются отсутствующими (0); отрицательные/дробные/строки → ошибка.
- `{}` у не-error assistant остаётся ошибкой (существующее правило
  `ingest.ts:98-106`); error-строки и compaction без токенов — `ok`/no-usage;
  явный нуль `{input: 0}` остаётся валидным no-usage.
- Модуль/экспорты можно не переименовывать в этом пакете (объём меньше);
  `docs/architecture.md:63-69` меняем на «один V2 token-shape adapter;
  per-provider отличия — в pricing policy».

### 2.2 Перенормализация из сохранённого raw

Инварианты AGENTS: строки `revision_norm`/`token_count`/`msg_cost` —
неизменяемые факты со штампом поколения; старые строки не переписываются и не
удаляются; раскладка не меняется (новых колонок/таблиц нет).

Новый use-case `src/core/renormalize.ts`:
```
runRenormalize({database, store, normVersion = NORM_GENERATION, chunkSize = 500})
  → { scanned, insertedOk, insertedError, alreadyPresent }
```
- Глобально (все device_id, не только локальный), по ревизиям без
  `revision_norm(revision_id, normVersion)`, чанками по `revision_id`, каждая
  порция — отдельная транзакция; вставка только через
  `insertNormForRevision` (по `revision_id`, без пересоздания ревизии).
- Парсер выделяется из `ingest.ts::parseRow` в общую чистую функцию над
  `(rawDataJson, sourceType)`: возвращает `normStatus` + `tokenCounts` (и
  извлечённые поля для ingest). Ingest и renormalize используют один код,
  разойтись не могут.
- Идемпотентно: повторный запуск ничего не добавляет; revoked-ревизии тоже
  перенормируются из `raw_data` (данные в sidecar остаются).
- Вызывается автоматически в конце `runIngest` (не только при
  `fingerprintChanged`; существующий цикл в `ingest.ts:374-409` заменяется
  этим вызовом) и в начале `runPricing` (чтобы standalone `price` на старой
  базе не трактовал отсутствие `normgen-3` как ошибку). `sync` вызывает оба —
  второй вызов no-op. В отчёты ingest/pricing добавляются счётчики
  `normsBackfilled`/`normBackfillErrors` (имена уточняются при реализации).
- Защита в `runPricing`: `listRevisionsForPricing` (`sidecar.ts:456-495`)
  больше не превращает отсутствие текущей нормы в `error`; при отсутствии
  строки нормы ревизия пропускается (счётчик `skippedMissingNorm`), а не
  получает `unknown_token_semantics`. После `runRenormalize` таких не остаётся.

Почему не миграция: новых таблиц/колонок нет; старые поколения остаются как
история; новая генерация добавляет строки рядом.

### 2.3 Цены и отображение после бампа

- `PRICE_GENERATION` не меняется (алгоритм цены тот же); стоимость
  пересчитывается под новую пару `(normgen-3, pricegen-policy2-partial1)`:
  валидные ревизии получают новые `msg_cost`-строки, невалидные —
  `pricing_attempt(unknown_token_semantics)` и никакой нулевой цены.
- `sync` после бампа видит `countCostRows("priced") == 0` для новой пары и,
  как при любом новом поколении, запускает `retroactive: true` (существующее
  поведение `main.ts:907-914`): новые строки получают
  `retroactive_estimate`/no_usage; старый `at_time` остаётся историей старого
  поколения. Явный `price` добавляет строгие `at_time`-строки, где применимо.
  Это сохраняет доктрину поколений; менять bootstrap-логику в этом пакете не
  предлагаем.
- **Решение GD2 (рекомендуется):** правило выбора представителя
  `listPricedFacts` (`sidecar.ts:1186-1333`) сохраняем (лучший basis, затем
  earliest generation / latest для retroactive-only), но **для ревизии, у
  которой текущая норма (`NORM_GENERATION`) имеет `norm_status='error'`,
  старые `msg_cost`-строки других поколений в виде по умолчанию не
  показываются** (ревизия считается unknown). Явный фильтр
  `--norm-version normgen-2` продолжает показывать старую строку как
  исторический факт. Иначе незнакомый ключ, старый «priced 0/partial» под
  `normgen-2` навсегда останется в default-отчёте и рекомендациях, и фикс
  D14 для существующих данных не будет виден.

### 2.4 Тесты D14

- unit `token-shape-go`: незнакомый top-level ключ → `TokenNormError`;
  незнакомый ключ `cache` → ошибка; `cache` массив/число → ошибка; известная
  форма и нули — как раньше.
- integration ingest: строка `{input:100, thinking:999}` даёт `normgen-3
  error`, `pricing_attempt.unknown_token_semantics`, **нет** `msg_cost` с 0;
  `runPricing` на такой ревизии не пишет priced-строку.
- backfill: sidecar с `normgen-2`-строками (норма, токены, `msg_cost`), затем
  обычный `ingest` без `--full-audit` → появляются `normgen-3` (ok/error) для
  всех ревизий, включая revoked, из `raw_data`; `normgen-2`-строки и их цены
  не изменены; повторный запуск — 0 вставок; `runPricing` не создаёт ложных
  `unknown_token_semantics` для ревизий без нормы.
- отображение: при `normgen-3 error` и старой `normgen-2` `msg_cost`-строке
  default `listPricedFacts` строку не показывает, явный фильтр `normgen-2` —
  показывает; для валидной ревизии поведение прежнее (тест
  «first-priced generation» не ломается).

## 3. B2: compaction и `data.text` в авто-сигналах

### 3.1 Compaction вне атрибуции, но в scope ретракции

- `AssistantSignalFact` (`src/core/ports.ts`) расширяется полями
  `sourceType: string` и `revoked: boolean` (или эквивалент). Запрос
  `listAssistantMessagesForSignals` (`sidecar.ts:1538-1568`) продолжает
  возвращать последнюю ревизию каждого сообщения `assistant` и `compaction`,
  выбирая `ROW_NUMBER() ... ORDER BY rowid DESC`, но отдаёт `source_type` и
  `revoked_at IS NOT NULL`. Фильтр «последняя ревизия, затем inactive»
  сознательно оставляем на уровне core.
- `computeAutoSignals` (`src/core/signals.ts`):
  - в построение ходов и атрибуцию идут только `sourceType === 'assistant'`,
    `!revoked`, `!preForkCopy`; compaction и revoked не создают ходов, не
    становятся `prevLast`, не получают `auto_tool_error`;
  - scope ретракции остаётся по всем message-id из
    `listAssistantMessagesForSignals` (включая compaction и revoked) — иначе
    старые автоматические исходы на compaction/revoked-целях (созданные
    предыдущей версией) никогда не будут удалены. `runSignalsCompute`
    передаёт в `deleteAutomaticOutcomes` все полученные message-id, а в
    `computeAutoSignals` — те же facts с признаками.

### 3.2 `data.text` больше не решает, есть ли ход

- В `ingestUserMessages` и `collectUserFactsDryRun` (`main.ts:283-306`,
  `:356-385`) каждая source-строка `type='user'` становится фактом:
  - `text` — строка → обычные features (`userTextFeatures`);
  - `text` пустая/отсутствует/не строка или JSON не разобран → features
    пустого текста (`normalized=""`, `wordCount=0`, `charLen=0`, маркеры
    `false`), HMAC того же нормализованного текста; строка **не
    пропускается** — она остаётся границей хода;
  - счётчик аномалий (`userTextAnomalies`: пустой/нестроковый/битый JSON)
    возвращается в отчёте `signals`/`sync` (имя уточняется), чтобы смена
    формы source была видна, а не молчалива.
- Пустой текст не даёт repeat/rework: `textHash` пустого текста не совпадает
  с текстом, пороги `>=5 слов / >=30 символов` не пройдены; зато следующий
  ответ ассистента попадает в правильный ход.
- `reconcileUserMessages` по-прежнему удаляет факты только для реально
  исчезнувших из активного source строк (удаление/скрытие revert, см. §4);
  «опустошение» текста больше не удаляет строку, а превращает её в пустую
  границу.

### 3.3 Тесты B2

- unit signals: compaction-факт между `a1` и следующим user не перехватывает
  repeat/rework; revoked ассистент не участвует; `preForkCopy` как раньше.
- integration: `computeAutoSignals` на данных с compaction-моделью — цель
  сигнала только настоящий assistant; пользователь с пустым/нестроковым/
  битым JSON `text` создаёт границу хода и не даёт ложного repeat;
  аномалия отражена в счётчике; ранее созданный автоисход на revoked-цели /
  compaction-цели исчезает после `signals compute` (ретракция); ручные
  исходы не трогаются.

## 4. B3: revoke на каждом ingest, staged revert, фильтр сигналов

### 4.1 Удалённые строки source — на каждом ingest

- В `runIngest` (не-dry-run) после основного прохода и tail-recheck выполнять
  сверку активных ключей source с локальными ревизиями **всегда**, а не
  только при `fingerprintChanged`/`--full-audit`:
  - `reader.readUsageKeys()` (расширяем при необходимости полями
    `sessionId`, `seq` — см. 4.2) сопоставляется с
    `src_message_revision` по паре `(message_id, src_rowid)`; device-scoped,
    как сейчас (`revokeMissingRevisions`).
  - **Guard пустого source:** если source вернул 0 usage-ключей, а в sidecar
    есть активные ревизии этого device — не отзывать всё, вернуть
    предупреждение/счётчик (защита от не того `--db`/пустого снимка);
    аналогично guard'у user-фактов (`main.ts:308-315`).
  - `revokeMissingRevisions` (`sidecar.ts:365-396`) ускоряется: временная
    таблица ключей с `PRIMARY KEY(message_id, src_rowid) WITHOUT ROWID`
    (или предварительный diff в JS) вместо сканирования без индекса; та же
    схема sidecar, просто индекс temp-таблицы.
  - `--full-audit`/identity resync остаётся backstop для clock-skewed
    обновлений, повторной перенормализации и полного прохода. revoke
    по-прежнему только флаг `revoked_at`, не удаление; quota-факты
    сохраняются (провайдер уже списал).
- `revokedRevisions` в `IngestReport` теперь отражает и обычный ingest;
  `lastFullResyncAt` не меняется.

### 4.2 Staged revert (`session_v2.revert`) без изменения раскладки

- Source reader отдаёт по снимку карту границ revert:
  `readRevertBoundaries(): Map<sessionId, { boundaryMessageId: string }>` (или
  эквивалент с `seq`). Разбор персистентного JSON терпимый к обеим формам
  codec'а 2.5.1: `{source:"current", revert:{messageID,...}}` и
  `{source:"legacy", revert:{messageID,...}}` (и на всякий случай «голый»
  `{messageID,...}`, если старая база); невалидный/пустой — граница
  игнорируется, аномалия не роняет sync.
- Для сессии с границей активным считается префикс сообщений до
  `boundaryMessageId`: сообщения с `seq >= seq(boundaryMessageId)` в этой
  сессии — **неактивный хвост** (UI OpenCode скрывает границу и всё после;
  если сообщение-граница в снимке не найдено — маска не применяется, как в
  UI, либо фиксируется warning; финально проверить фикстурой).
- **Решение GD3 (рекомендуется):** staged revert — обратимое состояние,
  поэтому он **не выставляет `revoked_at`** (флаг остаётся для постоянно
  отсутствующих в source строк). Маска применяется динамически:
  - `signals compute` (и dry-run) читает границы из source-снимка и
    исключает неактивный хвост из `AssistantSignalFact` (при этом scope
    ретракции — все message-id, включая замаскированные) и из user-фактов
    (см. §3.2; `reconcileUserMessages` удаляет замаскированные user-факты,
    при снятии revert следующий `signals compute` вернёт их из source).
  - Если commit действительно удаляет строки из `session_message`, их
    отсутствие поймает сверка ключей §4.1 на следующем ingest → постоянный
    `revoked_at`; если commit только снимает маркер, маска просто исчезнет и
    факты вернутся. Оба варианта не требуют новых таблиц/колонок.

### 4.3 Фильтр revoked в сигналах и отзыв старых исходов

- `listAssistantMessagesForSignals` отдаёт `revoked`; `computeAutoSignals`
  исключает revoked (см. §3.1).
- `deleteAutomaticOutcomes` в `runSignalsCompute` вызывается со всеми
  message-id последних assistant/compaction-ревизий (включая revoked,
  compaction и замаскированные revert), чтобы старые автоматические исходы
  на них ретрактировались; затем вставляются свежие драфты только по активным
  assistant. Ручные исходы (`source='manual'`) не отзываются.
- `signals compute`, запущенный отдельно от `sync` до нового ingest, видит
  revoked-состояние sidecar на момент предыдущего ingest — это ожидаемо;
  `sync` упорядочен ingest → price → signals.

### 4.4 Тесты B3

- integration: удалить строку source и запустить обычный `ingest` (без
  `--full-audit`) → ревизия revoked; полный аудит не нужен; `--full-audit`
  по-прежнему работает.
- guard: source с 0 usage-строк при существующих активных ревизиях не
  отзывает их, отчёт содержит warning; device-scoped импортированные
  ревизии не затрагиваются.
- signals: revoked-цель не даёт драфтов и её прежний `auto_*` исход
  отзывается; compaction-цель тоже; ручной исход остаётся; `idempotent`
  пересчёт.
- revert: фикстура `session_v2.revert` (обе формы `source` codec'а) скрывает
  хвост в user-фактах и assistant-сигналах; clear revert возвращает хвост
  при следующем compute; отсутствующая граница — маска не применяется;
  commit-удаление строк → revoke на следующем ingest.

## 5. Открытые решения владельца

1. **GD2 (отображение).** Скрывать в виде по умолчанию старые `msg_cost`
   строки поколений, если текущая `normgen-3` для ревизии = `error`
   (рекомендуется: да; старое поколение остаётся доступно явным
   `--norm-version`).
2. **GD3 (staged revert).** Исключать staged-revert хвост из сигналов/
   user-фактов динамически, не ставя `revoked_at` (рекомендуется: да);
   альтернатива — реагировать только на реально исчезнувшие из source строки.
3. **GD1 (запуск перенормализации).** Автоматически в `ingest` и `price`
   (рекомендуется: да; идемпотентно, отдельной команды не требуется).

После «ок» по этим пунктам — реализация одним пакетом с регрессионными
тестами и `npm.cmd run verify`; затем отчёт в
`docs/research/audit-improvements-log.md` и живой прогон на копии перед
боевым `sync`.
