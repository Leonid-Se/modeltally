# Phase i: свидетельства каталога, lifecycle и событий OpenCode

Срез: 2026-12-17, 02:40 UTC. База проекта: `fb6e38b4738599683d62f67501dd093229b22c73`.
Это частичный аудит, не подтверждение полного контракта V2 2.5.1. Продуктовый
код и базы не изменялись. Измеренное ниже отделено от проектных рекомендаций.

## Метод и границы

Анонимные HTTPS GET с `Accept: application/json`, без credentials и без
автоматического следования redirect; статус, `Location`, `Content-Type` и
число байт извлекались локально. Тела ошибок не публикуются. Использовался
Python 3 `urllib.request` с `HTTPRedirectHandler.redirect_request`, возвращающим
`None`, и таймаутом 20 секунд. Для успешного JSON планировался разбор
`json.loads(body, parse_float=str)` и агрегирование `data[*].cost` по
modality/direction/unit, наличию цен и `go` privacy; успешного JSON не было.
`parse_float=str` сохраняет лексическую запись JSON-дроби, но не отличает её
тип от исходной JSON-строки: для сравнения типов нужен отдельный обычный
разбор или собственные маркеры токенов. Тестовых фикстур и mock-провайдера
не создавали.

Существующую исходную SQLite обнаружили в стандартном data-каталоге OpenCode.
Python открыл её URI с `mode=ro`, дополнительно `PRAGMA query_only=ON`; только
schema и агрегаты, без вывода строк сообщений, идентификаторов и секретов.
Это не замороженный snapshot: параллельная работа может менять счётчики между
запросами. Версия создателя базы независимо не подтверждена.

## Публичный каталог: измерено

| UTC 2026-12-17 | Путь на `https://opencode.ai` | HTTP | Location | Content-Type | байт |
|---|---|---:|---|---|---:|
| 02:40:35 | `/inference/go/v1/models` (документирован) | 403 | нет | application/json; charset=utf-8 | 701 |
| 02:40:36 | `/zen/go/v1/models` (default Go) | 403 | нет | application/json; charset=utf-8 | 701 |
| 02:40:36 | `/zen/v1/models` (default Zen и документированный URL) | 403 | нет | application/json; charset=utf-8 | 701 |
| 02:40:36 | `/inference/v1/models` (эквивалент для сравнения) | 403 | нет | application/json; charset=utf-8 | 701 |

Причина 403 и сторона, вернувшая его, не установлены. Равный размер ошибок
не означает идентичность каталогов. Ни наличие редиректов при успешном
доступе, ни инвентарь, полнота цен/privacy, реальные единицы или лексика цен
в этом запросе не измерены. Предыдущий независимый срез Sol и наблюдаемые им
единицы приведены в `dated-tariff-rules.md` §2; повторно подтверждать их этим
403 нельзя.

Статически, `src/adapters/catalog/fetch.ts:18-20,49-53` использует указанные
defaults и `JSON.parse`, теряя лексическую форму чисел. В
`normalize.ts:26-29,130-168` число переводится через `String(value)`, а
ставке без проверки исходного `unit` присваивается `tokens`; поэтому
подтверждённые в предыдущем срезе нетокенные text rates будут ошибочно
размечены. `normalize.ts:171-175,197-203` читает только input audio/image/pdf,
также помечая его `tokens`; output этих модальностей и video не обрабатывает.
Цена-строка отвергается проверкой `typeof value === "number"`. Это вывод из
кода и ранее задокументированного среза, а не новый анализ payload.

## Lifecycle: измерено и покрытие

В PowerShell попытки `opencode --version` и `opencode --help` завершились
`CommandNotFoundException`; проверка стандартных CLI-мест установки тоже не
обнаружила исполняемый файл. Версия, help и безопасные флаги неизвестны.
Команды `run --help`, `serve --help`, `tui --help` и запуск localhost-сервера
поэтому не выполнялись: подменять CLI другим бинарником или запускать с
реальным профилем нельзя. Временный пустой профиль не создавался, поскольку
запускать нечего. Никаких timing, setup/hook/refresh/dispatch/cleanup маркеров
не получено. Может ли setup или async hook задержать dispatch — **unknown**;
вариант C — требование архитектуры, не измеренная гарантия хоста.

| Путь / проверка | Статус | Основание / следующий шаг |
|---|---|---|
| CLI version/help | uncovered | `opencode` отсутствует в PATH и проверенных CLI-местах; найти подтверждённый V2 2.5.1 |
| Desktop cold/warm | uncovered | desktop lifecycle и безопасный пустой профиль не проверены |
| server/shared-server, localhost shutdown | uncovered | нет CLI/help и подтверждённых флагов изоляции |
| TUI | uncovered | нет CLI/help; затем проверить в пустом XDG |
| run standalone/shared | uncovered | нет CLI и mock-провайдера |
| remote/disabled/reload | uncovered | нет тестового хоста/конфигурации |
| primary/title/compaction/generate, HTTP/WS | uncovered | нет безопасного mock dispatch и маркеров |
| offline/slow/latency, setup/async и cleanup | uncovered | нет изолированного измерительного стенда |
| анонимная HTTP-доступность четырёх URL | covered | только статусы/заголовки ошибок; не payload |
| SQLite структурная выборка | covered | read-only агрегаты найденной схемы; не доказана версия приложения |

Для будущего промера сначала зафиксировать `opencode --version`, `--help`,
`run --help`, `serve --help`, `tui --help`; определить по help временные HOME,
XDG config/data/cache и допустимый localhost bind. После подтверждения
изоляции использовать только mock provider, события с монотонными и UTC
метками и контролируемые успешное/медленное/offline поведения. Измерять
отдельно client launch, server/location setup, hook, refresh commit, dispatch,
cleanup; не переносить результат standalone на shared/remote.

## Структурный контракт SQLite: измерено

Таблицы и колонки установлены через `sqlite_master` и `PRAGMA table_info`.
Релевантные: `event(id, aggregate_id, seq, created, type, data)`;
`session_message(id, session_id, type, seq, time_created, time_updated, data)`;
`session_part(message_id, session_id, ordinal, type, call_id, time_created,
time_updated, data)`; `session_inbox(id, session_id, type, payload, delivery,
enqueued_seq, time_created, wake_on_restart)`; `session_v2` содержит в том
числе `time_created`, `time_updated`, `cost` и token counters. Колонки ID
упомянуты как элементы схемы, не как разрешение экспортировать их значения.

Агрегаты двух последовательных запросов, без глобального snapshot:

| Структура | Количество |
|---|---:|
| `event` | 0 |
| `session_message`, первый запрос | 7390; все с валидным JSON |
| `session_part` | 8757; из них text 882, tool 5078, reasoning 2797 |
| `session_inbox` | 1 |
| assistant, второй запрос | 6095; у 6094 есть `data.time.completed` |
| assistant с `data.error.type=provider.quota` и текстовым кандидатом `FreeLimitGoActiveError` | 3 |
| idle с тем же сочетанием | 3; `data.model` отсутствует у всех 483 idle |
| `model-switched` | 46; у всех есть `data.model`, `data.previous` |

Для второго запроса у всех 6095 assistant и 46 switch
`data.time.created = time_created`; у 988 из 6094 завершённых assistant
`data.time.completed = time_updated`. Следовательно, нельзя считать эти
времена взаимозаменяемыми. Это срез, а не гарантия единиц или поведения всех
версий. Наличие 429 в свободном тексте не является структурным кодом ответа;
структурный HTTP 429 и вложенный тип ошибки в этой пробе не подтверждены.
Текстовые поиски также обнаруживали совпадения в `session_part`: они могут
быть цитатами/инструментальным шумом и не считаются событиями.

Воспроизводимая основа запроса (параметры `kind` — только структурные типы):

```sql
SELECT count(*),
  sum(CASE WHEN json_extract(data, '$.error.type') = 'provider.quota'
    AND data LIKE '%FreeLimitGoActiveError%' THEN 1 ELSE 0 END),
  sum(CASE WHEN json_extract(data, '$.time.created') = time_created THEN 1 ELSE 0 END),
  sum(CASE WHEN json_type(data, '$.time.completed') IS NOT NULL THEN 1 ELSE 0 END),
  sum(CASE WHEN json_extract(data, '$.time.completed') = time_updated THEN 1 ELSE 0 END)
FROM session_message WHERE type = :kind AND json_valid(data);
```

Это смешанный структурный/текстовый кандидат, не доказательство вложенного
типа. Будущий collector должен проверять точные JSON-пути и типы, не искать
429 в тексте. Безопасный кандидат allowlist: структурные тип и проверенный
error code/status, отдельно созданное/обновлённое/completed время,
проверенная модель и scope при их наличии, внутренняя непрозрачная ссылка
для дедупликации по отдельной privacy-политике; не экспортировать payload,
содержимое сообщений, личные ID, путь или credentials. Не выводить модель из
последующего switch. Первый отказ подтверждает состояние не позднее
наблюдения, но не начало лимита и не дату цены; switch не доказывает цену или
причину. Transient errors и повторные/производные idle требуют отдельной
классификации; live typed events, replay и время HTTP response не проверены.

## Рекомендации и остаточные риски

* Phase ii: хранить единицу и modality отдельно от десятичной лексемы,
  provenance и независимые статусы полноты inventory/цен/privacy; unknown
  вместо подмены токенами. Добавить fixtures реальных очищенных payload после
  успешного доступа, в том числе JSON-числа/строки, нули и все размерности B10.
* Для collector/schema различать created/updated/completed, доказанное
  структурное событие и текстовый кандидат, uncertainty, source и scope;
  тестировать дедупликацию и отсутствие вывода приватного содержимого.
* Phase iv: не заявлять охват и неблокирующий dispatch до замеров всех путей;
  предусмотреть uncovered, non-blocking refresh, коррекции `supersedes`,
  ограниченный cleanup и отдельное согласование прав writer.

`dated-tariff-rules.md` не изменён: 403 и частичный структурный срез не
опровергают его явно датированные наблюдения или архитектурные допущения.
§4.4 остаётся закрытым, plugin — `observe`; никаких правил активации не меняли.
