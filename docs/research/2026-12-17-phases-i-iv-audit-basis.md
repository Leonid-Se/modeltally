# Основа для аудита: датированные тарифы, фазы i–iv

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Дата: 17.12.2026. Назначение: независимый аудит Leonid-Se по завершении всех
фаз программы из [issue #20](https://github.com/denII-sudo/modeltally/issues/20).
Архитектурная справка: `dated-tariff-rules.md`. План и модель угроз:
`2026-12-17-dated-tariff-phases-ii-iv-plan.md`, `writer-threat-model.md`,
Phase i: `opencode-v2-startup-lifecycle-evidence.md`.

Документ честно разделяет: **сделано и проверено**, **сделано частично**,
**не сделано / uncovered**. Он не заявляет полную приёмку там, где её нет.

## 1. История программы (Upstream `denII-sudo/modeltally`)

| Шаг | PR | Состояние | Коммит в main |
|---|---|---|---|
| Phase i отчёт (issue #19) | #21 | merged | `1d88d56` |
| Шаг 0: план ii–iv + threat model | #22 | merged | `d6d6863` |
| Phase ii first chunk (takeover #23) | #24 | merged | `d64c57f` |
| Phase iii + Phase iv core | #25 | merged | `d0131d6` |

Ветки после merge удаляются. Все PR собраны в `main`; аудит проводится по
`main` после `d0131d6`.

## 2. Что вошло по фазам

### Phase i (docs-only, #21)
- Измерены: CLI v2.5.1 version/help, анонимная доступность четырёх URL каталога,
  read-only структурный срез SQLite, локальный serve bootstrap, `run --standalone`
  против локального mock (нормальный и медленный ответ), отказ 304/429-структура.
- Явно uncovered: Desktop cold/warm, интерактивный TUI, shared/remote/reload, WS,
  раздельная атрибуция primary/title/compaction/generate, offline, порядок
  setup/hook/cleanup.
- Отчёт: `opencode-v2-startup-lifecycle-evidence.md` (3 covered / 3 partial /
  4 uncovered из 10 строк).

### Phase ii (#24)
- B10: единицы `character`/`minute`/`second`/`image` сохраняются в каталоге;
  неизвестные единицы отбрасываются, не переименовываются в `tokens`; tier
  наследует единицу направления или отбрасывает направление; cache остаётся
  token-доминированным; добавлены output-направления audio/image/pdf и video.
- `parseCatalogJson`: числовые литералы маскируются вне строк, ценовые лексемы
  сохраняются строками до точного разбора; экранированные sentinel-строки
  отвергаются.
- Endpoint defaults переведены на документированные `/inference/...` URL с
  сохранением фактического URL в snapshot.
- `assessCatalogCompleteness`: inventory всегда `unknown`; prices/attributes
  требуют обе стороны/все булевы поля.
- DDL: `payload_blob`, `observation`, `interpretation`, `rule_assertion`,
  `boundary_evidence`, `launch`; fact/attempt identity; open-time shape и
  constraint validation; retention/304/allowlist; export/import без raw-байтов.
- Одноразовая конвертация **копии** dev DB: счётчики строк, token sum и точная
  USD-сумма неизменны, 29 729 фактов получили уникальные identity, shape-gate
  проходит. **Live DB не конвертировалась.**

### Phase iii + iv core (#25)
- Phase iii: трёхзначный предикат, выбор границы `T >= max(L, X)`, граф
  исправлений по `recordedAt`/`acceptedAt` с циклами/конфликтами, проекция по
  приоритету basis и manifest, `tariff report --revision ID` с одной датой и
  меткой происхождения, `price --reprice` с append-only `supersedes`.
- Phase iv core: узкий типизированный порт (`launch`/`heartbeat`/`observation`/
  `session-event`/`close`), core-валидация allowlist/redaction/лимитов, lease TTL
  и монотонный fencing в meta, состояния попыток, отказ устаревшему писателю при
  публикации, восстановление после crash, монотонное планирование опроса без
  синтетических пропущенных часов, изоляция ошибок от gate.
- Плагин: опция `observationEnabled`, по умолчанию **off**, не зависит от gate.
  §4.4 закрыт, плагин в `observe`.

## 3. Замечания рецензентов и их судьба

- Terra (два круга по #23/#24): fallback тиров, modality overrides, округление
  множителей в 0, ложная free-era, retention при восстановлении blob,
  идемпотентность observation после eviction, 304 без валидированного blob,
  одинаковый ID с разным содержимым, shape-gate до записи. Все исправлены с
  регрессиями.
- Luna 6 xhigh (deep check): те же плюс allowlist `provenance_json`/`result_json`,
  более глубокая проверка constraints, единичный разбор множителей. Исправлено.
- Leonid-Se (аудит PR #24 на `790c59b`): множители, non-scalar tier,
  304-привязка, open gate/конвертация, allowlist import/export. По пунктам:
  множители, tier, 304 и allowlist исправлены и покрыты тестами; shape-gate
  усилен (PK-состав, NOT NULL, критичные UNIQUE/FK); конвертер остаётся
  локальным одноразовым инструментом, не продуктовым кодом.

## 4. Как воспроизвести проверки

```powershell
npm.cmd run verify   # typecheck + lint + tests + build + GUI + compiled plugin
```

Целевые наборы по фазам:
- Phase ii/iii/iv: `tests/unit/catalog-pricing.test.ts`,
  `tests/integration/tariff-phaseii.test.ts`,
  `tests/integration/tariff-report.test.ts`, `tests/unit/observer.test.ts`,
  `tests/unit/tariff-*.test.ts`.
- Конвертация копии (только копии в `Temp/opencode`, live не трогается):
  одноразовый скрипт `.local/never-export/scripts/convert-dev-db-phaseii.mjs`
  (не входит в продукт) с отчётом `.local/never-export/phaseii-conversion-report.json`.

## 5. Явно не закрыто / ограничения (для аудита)

Дополнение: серверный плагин получает только узкий observer runtime
(`launch`/`heartbeat`/`close`), а транзакция, lease и sidecar wiring
вынесены за его поверхность; dependency guard запрещает прямые импорты
sidecar и `node:sqlite` в plugin source. Это архитектурное ограничение,
не sandbox процесса. Date-only official boundary сохраняется в
`boundary_evidence.evidence_json` как `effectiveDate`, без точного времени;
применимость внутри возможного дня и диапазона гражданских часовых поясов
остаётся неизвестной. Ссылки `observationIds` в evidence связывают проверку
с provenance `clockQuality`: явное нерелевантное/ненадёжное значение или
недоступная ссылка дают unknown. При отсутствии ссылок подтверждённое
качество часов отсутствует; сохраняется прежнее допущение о надёжности,
не доказательство синхронизации. Нет DDL-конвертации.

1. **Phase iv не подключён к реальному lifecycle хоста**: реализован core-контракт
   и sidecar-примитивы (исправлены fence при повторном захвате и immutable
   committed-attempt), но плагинные хуки OpenCode (launch/setup/refresh/dispatch/
   Cleanup) к нему пока не подключены: в публичном API `@opencode/plugin` 2.5.1
   `setup` — серверный lifecycle без клиентского launch/launcher hook, а плагину
   запрещено импортировать write-адаптер sidecar. Нужен composition-root runtime
   с узким портом и клиентский хук хоста; Phase i uncovered-пути
   (Desktop/TUI/shared/remote/reload/WS, offline, cleanup) не измерены.
2. **`acceptedAt` — отдельная колонка `msg_cost.accepted_at`** (`priced_at` —
   recorded/priced time). Текущий импорт требует явные неотрицательные часы
   принятия для фактов с ID; fallback на `priced_at` зарезервирован для старых
   строк без `fact_id`. Новая DDL требует свежей copy-first конвертации.
3. **Нон-токенные ставки сохраняются и экспортируются, но не ценообразуются**:
   их знаменатель (per million чего) не установлен payload'ом; это Phase iii
   descriptor-работа, сделан только token-путь.
4. **Полная B10 end-to-end**: строковые цены точны, но JSON-числа каталога всё
   ещё приходят через `JSON.parse`-эквивалент до маскирования; очень большие
   точные цены упираются в SQLite binding; исторические snapshots не
   пересчитываются.
5. **Retention**: дефолты 4 MiB / 90 дней / 512 MiB зашиты константами core, не
   конфигом; удаление blob не доказывает исчезновение байтов из backup/WAL.
6. **`provenance_json`/`result_json`**: allowlist и форматы значений проверяются.
   304 требует совпадения переданных валидаторов с одной локальной записью
   успешного 200; импортированные наблюдения не подтверждают локальную
   привязку. Для `method`, `clockQuality`, `completenessSource` и `sourceVersion`
   пока действуют форматы и ограничения длины: словари значений источников
   не утверждены, строка подходящего формата не гарантирует отсутствие секрета.
7. **Планы/окна/биллинг**: `/usage` residual и billing history в резолвер не
   подключены; evidence-источники реализованы частично (официальные точные
   даты, события сессий, launch; публичные каталоги/трекер и billing history
   остаются на уровне дизайна). Scope/quality evidence фильтруются, но полная
   атрибуция к изменению остаётся ограниченной. Отчёт ограничивает evidence
   и launch срезом и требует подтверждённый client launch того же устройства
   для fallback; связь конкретной ревизии с `run_id` и отдельное время
   подтверждения refresh пока не сохраняются.
8. **Конвертация live dev DB** под новую DDL (`accepted_at`,
   `pricing_attempt.supersedes_fact_id`) не выполнялась. Прежняя проверка
   копии не покрывает новый `CHECK` часов принятия; требуется повторная
   проверка копии, затем отдельное одобрение live-шага.
9. **Датированные правила**: исполняется минимальный контракт множителей
   `modeltally.tariff-rule.v1` (scope provider/model/source, effective_from/to,
   примитивный `when`, factorScaled, конфликт → unknown, provenance в
   `lines_json.ruleAssertionId`); полный DSL фаз iii (расписания, tier/rate
   overrides, планы/окна/лимиты) не реализован. Активные утверждения из
   внешнего архива сохраняются как `imported_unverified`; отдельный CLI
   для локального одобрения не добавлен.
10. **Reprice → unknown**: старый активный факт сохраняется в истории, но
   отзывается append-only строкой `pricing_attempt.supersedes_fact_id`. До
   отзыва голова доступна на срезе; начиная с отзыва она скрыта, и предыдущий
   факт цепочки не возвращается. Часы самого отзыва пока одни (`attempted_at`).
11. **Отсутствующий `unit` в каталоге** трактуется как `tokens` для исторических
    Go/Zen/models.dev-профилей (явный неизвестный unit отбрасывается). Новый
    профиль источника без `unit` потребует отдельного профиля/дескриптора.
12. **Импорт и рекомендации**: новые импортированные снимки архивируются и не
    участвуют в расчётах до `catalog trust --snapshot <id>`; доверие хранится
    только в локальном `meta`, не в экспорте. Совпадающий снимок импортом не
    меняется. Уже импортированные до этого изменения снимки автоматически
    определить нельзя: их существующий статус не меняется. У CLI и plugin нет
    общего авторитетного списка разрешённых хостом моделей: оба возвращают
    `UNK/host_allowed_unavailable`; это не проверка политики хоста. Явная
    политика владельца для UNK по-прежнему действует.
    Проверка SDK 2.6.1: `/api/model` документирован как snapshot available
    models, но может предшествовать завершению plugin settlement и не
    гарантирует учёт всех policy; CLI не привязан к конкретному хосту.
    Другие проверенные интерфейсы и предел доказательств — в architecture,
    раздел privacy. Нельзя утверждать, что авторитетного API вовсе нет.

## 6. Изменения настроек репозитория (прозрачно)

Для ускорения цикла в ходе работ: включён auto-merge; защита `main` не требует
ревью и не требует up-to-date ветки; обязательными остаются оба CI-чека
`verify (windows-latest)` и `verify (ubuntu-latest)`; админы освобождены от
защиты. Это настройки репозитория, не код; они могут быть возвращены к
строгому режиму по решению владельца.

## 7. Что рекомендуется проверить аудитору в первую очередь

- Корректность supersede-цепочки: `msg_cost` PK с `fact_id`, выбор активной
  головы, отсутствие двойного счёта в `listPricedFacts`, конфликт двух голов.
- Отсутствие ложных цен/границ: unknown vs 0 во всех путях каталога, множителей,
  partial pricing и 304.
- Границу приватности: что порт не принимает raw/личные данные, что export
  фильтрует, что plugin не импортирует write-адаптер.
- Изоляцию observer от gate: ошибки коллекции не меняют decision/action.
- Честность doc: не заявлено ли где-то больше, чем покрыто (см. §5).
