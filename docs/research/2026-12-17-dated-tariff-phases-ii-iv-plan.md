# План реализации dated tariff rules: Phase ii–iv

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Дата: 17.12.2026. Источники: [issue #20 и решения в комментариях](https://github.com/denII-sudo/modeltally/issues/20),
`dated-tariff-rules.md`, [Phase i](opencode-v2-startup-lifecycle-evidence.md).
Это шаг 0: дизайн фикстур и threat model, **не реализация**, тесты и фикстуры
ниже запланированы. Позднейшие решения #20 о retention и допуске к разработке
имеют приоритет над прежними открытыми вопросами §4.1/§10 дизайн-документа.

## Границы и последовательность

1. **Шаг 0** — этот план и [модель угроз](writer-threat-model.md);
   ревью. Phase i принят частично; его `covered/partial/uncovered` — вход iv.
2. **PR ii**, отдельный: текущая схема, B10, observations и exact facts,
   фикстуры, безопасная проверка конвертации на копии. Ревью и merge.
3. **PR iii**, отдельный от ii, после merge ii: правила и резолвер,
   проекции и corrections/as-of. Ревью и merge.
4. **PR iv**, отдельный после merge iii: opt-in observer, допуск прав
   согласно threat model, проверка lifecycle и оставшегося `uncovered`.

Каждому PR — свои тесты, `npm.cmd run verify` с exit 0, ревью и merge.
Каждая фаза должна оставаться проверяемой отдельно; фикстуры между фазами
переиспользуются, но новые возможности не объявляются готовыми заранее.
Коммиты — предлагаемый порядок, допускается уточнение при ревью:

| Фаза | Порядок тематических коммитов |
|---|---|
| ii | 1. синтетические fixtures и регрессии B10; 2. единая DDL и open guards; 3. normalizer/exact pricing и provenance; 4. import/export/retention; 5. copy-conversion и отчёт инвариантов |
| iii | 1. fixtures AST/evidence; 2. валидатор и интерпретатор; 3. resolver и границы; 4. projections/supersedes; 5. corrections/as-of/manifest и end-to-end |
| iv | 1. обновление threat/допуск привилегий; 2. default-off port и core guards; 3. opt-in hooks/lease/recovery; 4. privacy/gate/concurrency и lifecycle acceptance |

План не создаёт право доступа к источнику или live DB: contributor работает с
синтетическими данными; owner/главный агент по запросу предоставляет
обезличенные выдержки или выполняет проверку копии. Базы и временные копии
для проверок — только в `Temp/opencode`. Реальные секреты и private payload
в fixtures запрещены.

## Phase ii: единая текущая схема и факты

Одна текущая раскладка; неподходящая схема отвергается при open проверкой
таблиц, ключей и constraints, а не только метки layout. Никакого общего
продуктового мигратора или кода по «эпохам». Спроектировать `payload_blob`,
`observation`, `interpretation`, `rule_assertion`, `boundary_evidence`,
`launch`, `factId` и idempotency key; разделить сохранённые байты,
наблюдение и интерпретацию, не менять исторические времена и факты.
Импорт проверяет контракт содержания независимо от версии envelope.
Приёмка: точный факт и его экспорт читаются и арифметически сверяются без
прежнего pricing-кода и исходного blob. Для этого сохраняются точные входы
и строки расчёта: units, rates, denominators, factors, rounding, явный
unknown, basis и provenance. Идемпотентная идентичность расчёта зависит от
полного набора resolved inputs и correction operation; идентичность попытки
расчёта не смешивается с идентичностью попытки сбора.

B10: modality и unit не ограничены token-only перечислением; точная
десятичная лексема сохраняется до арифметики; нормализатор, CLI, schema,
pricing и import/export одинаково понимают единицы. Неизвестная единица —
unknown, не ложная token-ставка или ноль. После fixtures перейти на
документированные V2 URL, сохранять фактический URL и provenance; 200 не
гарантирует полноту inventory, цен или privacy. Новые протоколы и
измерения вне поддержанного профиля требуют интеграции, а не обещаются
одними данными.

### Retention и конвертация

В core конфигурируемые defaults владельца: только санитизированный
анонимный публичный blob, не более **4 MiB** на blob, **90 дней**, общий
бюджет **512 MiB** на sidecar; удалять самые старые при превышении.
`observation`, `interpretation`, правила, hash/provenance и evidence metadata
остаются бессрочно в компактном виде. Удаление blob не создаёт права
подставить текущий источник или обещания всегда пересчитать исчезнувший raw.
`/usage`, billing, errors и sessions — только структурный allowlist, без
сырых тел; raw по умолчанию не экспортируется. Retention-политика должна
учитывать backup/WAL, их доступ, срок и физическое удаление: удаление строки
не доказывает исчезновение байтов из резервных копий или WAL.

Для конкретной dev DB: отдельно согласовать свежий backup; главный агент/
владелец делает проверяемую копию в `Temp/opencode`; конвертировать и
сверять только копию. Сопоставить revisions, токены, суммы, lines, aliases,
snapshots, plans, периоды и provenance, включая неполные данные; явно
маркировать невосстановимое, не выдумывать raw. Отчёт и проверка владельцем
предшествуют отдельному разрешению live-шага, который выполняет только
главный агент/владелец. При расхождении — stop, live не менять.
Уже выполненную D14-конвертацию не повторять; новая DDL не создаёт
универсального migration path.

## Phase iii: правила и пересчёт

Ограниченный декларативный AST описывает scope/time UTC/IANA/DST,
token-shape/parser descriptors, provider/source/model aliases, размеры,
ставки, tiers, predicates, schedules, композицию и ×0, планы/окна/лимиты,
availability/privacy. Явные формат и interpreter stamps, лимиты сложности,
без произвольного JS/SQL/сети. Трёхзначное `unknown` и конфликты не
превращаются в известную цену.

Resolver учитывает официальные даты и changelog, структурные session
events/ошибки и смены формы модели, source cost, `/usage` и residual,
разрешённые native/logs, public catalog/docs/tracker и launch fallback, а
также billing/usage history, **если доступна**.
Достоверность времени и значения различаются; дата без времени не получает
выдуманной полуночи. Первый отказ — верхняя граница состояния, switch не
доказывает причину или цену; transient не является тарифной границей.
Midpoint — только последний вариант при T0/T1 и только для использованных
моделей; несколько скрытых изменений и недостаточное покрытие остаются
неопределёнными.

До реализации резолвера зафиксировать одно каноническое поле времени `T`
для вызова и сохранять доступные начало и завершение. Локальный launch
fallback допустим при подтверждённом стартовом refresh без более сильного
свидетельства о границе, только для scope конкретного покрытого запуска;
не распространять его на shared server, другие устройства или клиентов.

Startup C: сразу считать по последнему известному состоянию, без блокировки
вызова и без очереди pending-фактов. Позднее evidence из любого источника
вызывает идемпотентный пересчёт с новым `supersedes`; история не
перезаписывается, двойной счёт исключён. Новая ставка действует при
`T >= max(L, X)` в оговорённом scope. Corrections append-only, с
`recordedAt`, `corrects`, source-time и локальным `acceptedAt`, детерминированным
as-of, частичными интервалами, выявлением циклов/конфликтов/revocation и
проверяемым manifest. В отчёте — одна дата и метка происхождения; внутри —
bracket и evidence. На расход выбирается ровно один актуальный basis;
partial нельзя подменять более слабым full.

## Phase iv: observer и lifecycle

Writer B реализуется opt-in/default-off через узкий port, без включения
§4.4 и без влияния на gate; необходимые разрешения согласовать отдельно
до **любой реальной записи**. Описание границ и тестов — в
`writer-threat-model.md`. Setup сервера не равен запуску клиента;
authority launch только client-part setup или явный launcher, иначе
`uncovered`.

При default-off сбор не начинается. При opt-in стартовый refresh запускается
немедленно и не блокирует вызовы; затем hourly-опрос работает в явно
выбранном режиме жизни: пока активен поддержанный клиент либо пока жив
shared server с наблюдателем. После сна/resume выполняется новый опрос,
пропущенные опросы не синтезируются. При медленном или неуспешном refresh
факт немедленно рассчитывается по последнему известному состоянию; поздние
evidence дают `supersedes`. Это требования реализации, не доказанные
гарантии хоста: порядок setup/hooks и отсутствие задержки проверяются
изолированными замерами.

Вход Phase i: CLI help, анонимный каталог и структурная выборка покрыты;
standalone HTTP mock, отдельный localhost serve и slow mock покрыты частично.
Не переносить эти результаты на Desktop cold/warm, интерактивный TUI,
shared/remote/disabled/reload, WS, раздельную атрибуцию
primary/title/compaction/generate, offline, cleanup или порядок plugin
setup/hook/refresh/dispatch. Для каждого заявленного пути iv нужны отдельные
изолированные маркеры и результат; недоступное остаётся `uncovered`, а не
заменяется временем server setup. Полный охват нельзя объявлять без таких
данных.

## Матрица приёмки → фикстура → планируемые тесты

Пути ниже — **предложения**, не существующие результаты; фикстуры создать
в PR соответствующей фазы, предпочтительно в `tests/fixtures/`, либо
синтетическими builders в `tests/helpers/`.

| Фаза и приёмка | Синтетическая fixture / негативный случай | Planned test files |
|---|---|---|
| ii: B10, лексема, полнота | дробный JSON-литерал и цена-строка; text/character, audio/minute, image/image, video/second, tokens, неведомая unit; неполный каталог/privacy | `tests/unit/catalog-dimensions.test.ts`, `tests/fixtures/catalog-dimensions.json` |
| ii: ×0, точность, round-trip | явное free с доказанным scope; положительное ниже точности; missing unit/rate, unknown ×0; normalize → parser → store/read → export/import → compare | `tests/integration/tariff-zero-roundtrip.test.ts` |
| ii: самодостаточный точный факт | без прежнего pricing-кода и исходного blob прочитать экспорт и арифметически сверить inputs/lines с units, rates, denominators, factors, rounding, unknown, basis и provenance; разные resolved inputs/correction operation не сливаются, ID расчёта и сбора независимы | `tests/integration/tariff-fact-self-contained.test.ts` |
| ii: provenance и retention | A→B→A, повтор, 304 с валидным/удалённым blob и без него; cross-scope/source/URL и validator mismatch → нет успешного наблюдения/границы; ошибка/partial, 4 MiB граница, TTL/бюджет/старейший, redacted, резервные копии/WAL | `tests/integration/observation-retention.test.ts` |
| ii: schema/import и конвертация | другая фактическая DDL при той же метке, совпадающий ID с разным содержимым, invalid graph, manifest; историческая копия только синтетическая/согласованная | `tests/integration/tariff-schema-conversion.test.ts` |
| ii→iii: одна сборка, данные без релиза | изменение даты/ставки/формы JSON, alias, новый provider на поддержанном профиле, modality/unit, any/all unknown, conditional ×0, окно/лимит, новая нормализация payload | `tests/integration/tariff-data-evolution.test.ts` |
| iii: безопасный AST и resolver | UTC/IANA/DST, official/date-only, event/poll, scope mismatch, transient/switch; отказ — верхняя граница, не начало/цена; недостаточный midpoint → unknown, T0/T1, tie, скрытые изменения, no-usage и clock skew | `tests/unit/tariff-rule-resolver.test.ts`, `tests/fixtures/tariff-evidence.json` |
| iii: факты и коррекции | вызов пересекает границу: канонический `T` и равенство на `max(L,X)`; поздний импорт с разными `recordedAt`/`acceptedAt` в локальном as-of; ровно один basis на расход, partial не подменяется более слабым full; supersedes, conflict/cycle/revocation, manifest | `tests/integration/tariff-corrections-asof.test.ts` |
| iv: write-port и privacy | произвольный URL/redirect, SQL, попытки чтения и передачи meta/HMAC/device-secret через порт, private raw, oversize, invalid schema, разрешённые поля, export, collector on/off/error | `tests/integration/observer-privacy-gate.test.ts`, `tests/unit/observer-port.test.ts` |
| iv: конкуренция и восстановление | несколько writers, TTL, stale fencing при publish, duplicate ID, crash/kill/restart без Cleanup, прерванные попытки, busy/timeout, sleep/clock drift; 304 cross-scope/source/URL или validator mismatch → нет успешного наблюдения/границы | `tests/integration/observer-concurrency.test.ts` |
| iv: lifecycle и cross-phase | default-off → нет сбора; opt-in → немедленный refresh, hourly в выбранном режиме жизни, resume без синтетических опросов; slow/failed refresh → немедленный факт из последнего известного состояния без блокировки; client/server scope, доступные V2 desktop/TUI/shared/remote/reload/WS и request paths; observation → supersedes → manifest/as-of | `tests/integration/observer-lifecycle.test.ts`, `tests/integration/tariff-end-to-end.test.ts` |

## Stop-гейты и риски

* Нельзя безопасно проверить копию, расходятся инварианты или потерян
  provenance без способа его честно отметить → остановить конвертацию,
  спросить в #20; live-шаг только отдельным решением после backup и сверки.
* Требуются новые измерения, протокол или политика приватности вместо
  конфигурационных данных → не расширять обещание молча, вопрос в #20.
* Нет подтверждения hook/launch authority, привилегий writer либо безопасного
  retention backup/WAL → не включать write-path; попросить решение/ревью в
  #20. Флаг default-off не заменяет согласование реальной записи.
* Неизвестные единицы, conflict, 304 без валидного blob, ошибка сети,
  неполный ответ, stale fence или несовместимая DDL → fail closed/unknown по
  соответствующему контракту, не ложные цена/граница/успех.
* Phase i не доказал отсутствие задержки setup, порядок Cleanup или
  покрытие всех путей. Прогон mock не доказывает поведение Desktop/remote;
  тесты на копии не доказывают корректность live. Нельзя обещать восстановление
  удалённого payload; hash не удостоверяет источник.
* B8/Zen-BYOK и активация §4.4 вне scope; plugin остаётся `observe`.
