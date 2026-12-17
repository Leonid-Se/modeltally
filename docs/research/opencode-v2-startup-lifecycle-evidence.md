# Phase i: свидетельства каталога, lifecycle и событий OpenCode

Срезы: 2026-12-17, 02:40 и 02:47 UTC. База проекта: `fb6e38b4738599683d62f67501dd093229b22c73`.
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

| UTC 2026-12-17 | Пара | Путь на `https://opencode.ai` | HTTP | Location | Content-Type | байт |
|---|---|---|---:|---|---|---:|
| 02:40:35 | Go, документированный V2 | `/inference/go/v1/models` | 403 | нет | application/json; charset=utf-8 | 701 |
| 02:40:36 | Go, default кода | `/zen/go/v1/models` | 403 | нет | application/json; charset=utf-8 | 701 |
| 02:40:36 | Zen, default кода | `/zen/v1/models` | 403 | нет | application/json; charset=utf-8 | 701 |
| 02:40:36 | Zen, документированный V2 | `/inference/v1/models` | 403 | нет | application/json; charset=utf-8 | 701 |

Документированные URL приведены в [V2 Model list API](https://opencode.ai/docs/console/api/models);
defaults — в `src/adapters/catalog/fetch.ts:19-20`.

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

`opencode` отсутствует в PATH, но найден упакованный Desktop CLI
`%APPDATA%\ai.opencode.desktop\cli\2.5.1-x64\opencode-cli.exe`. Вызовы ниже
выполнены из нового пустого временного рабочего каталога с отдельными пустыми
HOME, USERPROFILE, APPDATA, LOCALAPPDATA, XDG_CONFIG_HOME, XDG_DATA_HOME,
XDG_CACHE_HOME, XDG_STATE_HOME, XDG_RUNTIME_DIR, TEMP и TMP. Дочернему процессу
передавали только их и необходимые Windows `SystemRoot`, `WINDIR` и
системный `PATH`; переменные OpenCode, provider keys, конфиги и auth не
передавались. `$cli` — указанный выше путь, определённый до изоляции:

```powershell
$cli = Join-Path $env:APPDATA 'ai.opencode.desktop\cli\2.5.1-x64\opencode-cli.exe'
# Далее — только в дочернем окружении с временными переменными, как указано выше.
& $cli --version
& $cli --help
& $cli run --help
& $cli serve --help
& $cli tui --help
& $cli service --help
```

Все шесть команд завершились с exit 0; версия — `opencode v2.5.1`.
Верхняя справка и `run` показывают `--standalone` и `--server`, `serve` —
`--hostname` и `--port`. `tui --help` вывел ту же верхнеуровневую справку,
это не наблюдение TUI. Сервер, TUI и провайдер не запускались; timing и
маркеры setup/hook/refresh/dispatch/cleanup не получены. Может ли setup или
async hook задержать dispatch — **unknown**; вариант C — требование
архитектуры, не измеренная гарантия хоста.

| Путь / проверка | Статус | Основание / следующий шаг |
|---|---|---|
| CLI version/help | covered | упакованный CLI v2.5.1, шесть безопасных справочных вызовов |
| Desktop cold/warm | uncovered | desktop lifecycle и безопасный пустой профиль не проверены |
| server/shared-server, localhost shutdown | uncovered | help получен, реальный запуск и shutdown не измерены |
| TUI | uncovered | help верхнего уровня не является запуском TUI |
| run standalone/shared | uncovered | нет mock-провайдера и измерения dispatch |
| remote/disabled/reload | uncovered | нет тестового хоста/конфигурации |
| primary/title/compaction/generate, HTTP/WS | uncovered | нет безопасного mock dispatch и маркеров |
| offline/slow/latency, setup/async и cleanup | uncovered | нет изолированного измерительного стенда |
| анонимная HTTP-доступность четырёх URL | covered | только статусы/заголовки ошибок; не payload |
| SQLite структурная выборка | covered | read-only агрегаты найденной схемы; не доказана версия приложения |

Для будущего промера подтвердить допустимый localhost bind и полную изоляцию.
Использовать только mock provider, события с монотонными и UTC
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
вложенный тип `FreeLimitGoActiveError` остаётся текстовым кандидатом.
Текстовые поиски также обнаруживали совпадения в `session_part`: они могут
быть цитатами/инструментальным шумом и не считаются событиями.

Отдельный read-only срез 2026-12-17 **02:47:05 UTC**, в короткой транзакции,
`PRAGMA query_only` вернул 1: структурный целочисленный `data.error.status=429`
содержался в 88 записях: 43 assistant, 44 idle и 1 other. Среди них
`data.error.type=provider.quota` — 3 assistant и 3 idle; всего записей с
`provider.quota` в том же срезе 6, все входят в эти 88. Это сохранённый
структурный статус, не доказательство отдельных сетевых ответов или числа
уникальных отказов: записи могут дублироваться или быть производными.

Санитизированный SQL этого среза:

```sql
SELECT
  CASE WHEN type IN ('assistant', 'idle', 'model-switched') THEN type ELSE 'other' END AS kind,
  CASE WHEN json_extract(data, '$.error.type') = 'provider.quota' THEN 1 ELSE 0 END AS quota,
  count(*) AS records
FROM session_message
WHERE json_valid(data)
  AND json_type(data, '$.error.status') = 'integer'
  AND json_extract(data, '$.error.status') = 429
GROUP BY kind, quota;
```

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

Предыдущий запрос содержит смешанный структурный/текстовый кандидат, не
доказательство вложенного типа. Будущий collector должен проверять точные
JSON-пути и типы, не искать 429 в тексте. Безопасный кандидат allowlist:
`data.error.type`, целочисленный `data.error.status`, отдельно
созданное/обновлённое/completed время,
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
