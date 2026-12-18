# Phase i: свидетельства каталога, lifecycle и событий OpenCode

> **Статус на 18.12.2026.** Этот документ — снимок или дизайн на свою дату, а не текущее состояние кода. Актуальный статус и очередь: [audit-improvements-log.md](audit-improvements-log.md).

Срезы: 2026-12-17, 02:40–02:53 UTC. База проекта: `fb6e38b4738599683d62f67501dd093229b22c73`.
Это частичный аудит, не подтверждение полного контракта V2 2.5.1. Продуктовый
код и базы не изменялись. Измеренное ниже отделено от проектных рекомендаций.

## Метод и границы

Анонимные HTTPS GET с `Accept: application/json`, без credentials и без
автоматического следования redirect; статус, `Location`, `Content-Type` и
число байт извлекались локально. Тела ошибок не публикуются. Использовался
Python 3 `urllib.request` с `HTTPRedirectHandler.redirect_request`, возвращающим
`None`, и таймаутом 20 секунд. Для успешного JSON планировался разбор
`json.loads(body, parse_float=str)` и агрегирование `data[*].cost` по
modality/direction/unit, наличию цен и `go` privacy; в первом срезе успешного
JSON не было, повторный успешный срез описан ниже.
`parse_float=str` сохраняет лексическую запись JSON-дроби, но не отличает её
тип от исходной JSON-строки: для сравнения типов нужен отдельный обычный
разбор или собственные маркеры токенов. В первом проходе тестовых фикстур и
mock-провайдера не создавали.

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
это не наблюдение TUI. Справочные вызовы не запускали сервер, TUI или
провайдера; timing и маркеры setup/hook/refresh/dispatch/cleanup при них не получены.
Результаты последующих запусков описаны ниже.

| Путь / проверка | Статус | Основание / следующий шаг |
|---|---|---|
| CLI version/help | covered | упакованный CLI v2.5.1, шесть безопасных справочных вызовов |
| Desktop cold/warm | uncovered | desktop lifecycle и безопасный пустой профиль не проверены |
| server/shared-server, localhost shutdown | partial | отдельный localhost serve проверен; shared и штатный cleanup не проверены |
| TUI | uncovered | help верхнего уровня не является запуском TUI |
| run standalone/shared | partial | standalone: два HTTP POST к mock измерены; shared не проверен |
| remote/disabled/reload | uncovered | нет тестового хоста/конфигурации |
| раздельная атрибуция primary/title/compaction/generate и WS | uncovered | назначение mock-запросов не определено; WS не проверен |
| offline/slow/latency, setup/async и cleanup | partial | mock задержка проверена; offline и setup/async/cleanup не проверены |
| анонимная HTTP-доступность и payload четырёх URL | covered | 200 и агрегаты ниже; не гарантия полноты вне среза |
| SQLite структурная выборка | covered | read-only агрегаты найденной схемы; не доказана версия приложения |

Итого: 3 covered, 3 partial, 4 uncovered строки из 10; partial не означает
покрытия всех путей группы. Для будущего промера использовать mock provider,
события с монотонными и UTC метками и контролируемые успешное/медленное/offline
поведения. Измерять
отдельно client launch, server/location setup, hook, refresh commit, dispatch,
cleanup; не переносить результат standalone на shared/remote.

### Повторный анонимный срез 02:48–02:49 UTC

Документация подтвердила `GET https://opencode.ai/inference/go/v1/models`
для Go и `GET https://opencode.ai/inference/v1/models` для OpenCode Models;
ключ необязателен. GET без credentials/cookies, Accept JSON; `no-UA` —
без заголовка User-Agent, `browser` — браузерный UA без redirect,
`follow` — без UA с разрешённым redirect. Первоначальный запрос выше через
стандартный urllib не удалял его стандартный User-Agent; причины 403 не
установлены. Повторный срез:

Параметры probe: Python `urllib.request`, GET с `Accept: application/json`,
`opener.addheaders = []`, timeout 20 с; browser-вариант добавляет обычный
Chrome User-Agent, follow-вариант использует стандартный redirect handler;
остальные два не следуют redirect, credentials и cookies не задаются.

| UTC 17.12 | Вариант | Путь | HTTP | Location | Content-Type | байт |
|---|---|---|---:|---|---|---:|
| 02:48:56 | no-UA | `/inference/go/v1/models` | 200 | нет | application/json | 51585 |
| 02:48:56 | no-UA | `/inference/v1/models` | 200 | нет | application/json | 167307 |
| 02:48:57 | no-UA | `/zen/go/v1/models` | 200 | нет | application/json | 51585 |
| 02:48:58 | no-UA | `/zen/v1/models` | 200 | нет | application/json | 167307 |
| 02:48:59 | browser | `/inference/go/v1/models` | 200 | нет | application/json | 51585 |
| 02:49:00 | browser | `/inference/v1/models` | 200 | нет | application/json | 167307 |
| 02:49:00 | browser | `/zen/go/v1/models` | 200 | нет | application/json | 51585 |
| 02:49:01 | browser | `/zen/v1/models` | 200 | нет | application/json | 167307 |
| 02:49:02 | follow | `/inference/go/v1/models` | 200 | нет | application/json | 51585 |
| 02:49:02 | follow | `/inference/v1/models` | 200 | нет | application/json | 167307 |
| 02:49:03 | follow | `/zen/go/v1/models` | 200 | нет | application/json | 51585 |
| 02:49:04 | follow | `/zen/v1/models` | 200 | нет | application/json | 167307 |

В `follow` промежуточных redirect не было. Повторные раздельные GET дали
разные SHA-256 между URL внутри обеих пар: одинаковый размер и агрегаты
не доказывают идентичность байтов или постоянную эквивалентность.
Никакие сырые тела не сохраняются в репозитории.

Отдельный [supplement главного агента](https://github.com/denII-sudo/modeltally/issues/19#issuecomment-7793368371)
за 2026-12-17 02:55 UTC: `/inference/go/v1/models` и `/zen/go/v1/models`
вернули одинаковые байты, 51585, SHA-256
`4cd19edd533e9ec2f0915acc1a823d78fd779ef3528e0b59896c919a89089225`;
`/inference/v1/models` и `/zen/v1/models` — одинаковые байты, 167306, SHA-256
`eb30d6f52c22ae27f32c34357ca39ed5199556a2e0d21d4ed1a03c258ec569d7`.
Ни совпадение в срезе главного агента, ни расхождение в раздельных GET Terra и Sol
не устанавливают постоянную эквивалентность или различие маршрутов.
Исторический 403 остаётся необъяснённым.

| Параметр среза | Go | Zen |
|---|---:|---:|
| моделей / с `cost` | 37 / 37 | 130 / 130 |
| моделей с `text.input.price` / `text.output.price` | 37 / 37 | 114 / 108 |
| прямых `price`: JSON дробных / целых / строк | 50 / 25 / 0 | 123 / 136 / 0 |
| моделей с `go.training`, `go.zdr`, `go.limited_regions`, `go.monthly_usage` | по 37 | объект `go` отсутствует |

Цена существует для каждой непосредственно наблюдённой пары
modality/direction ниже; отсутствие text input/output у части Zen моделей не
доказывает отсутствие иной цены. Успешный список не доказывает полноту
inventory, tiers, cache или privacy. `go` privacy — наличие поля, не оценка
его значения и не доказательство privacy Zen.

| Zen modality.direction | `unit` | число моделей |
|---|---|---:|
| audio.input | minute / отсутствует | 8 / 10 |
| audio.output | отсутствует | 2 |
| image.input | image / отсутствует | 4 / 1 |
| image.output | image / отсутствует | 3 / 2 |
| text.input | character / отсутствует | 4 / 110 |
| text.output | отсутствует | 108 |
| video.output | second / отсутствует | 4 / 3 |

Для Go: text.input и output без `unit` по 37, audio.input без `unit` 1.
Отсутствие `unit` не трактуется здесь как доказанная единица. Агрегаты
получены локально с `json.loads(..., parse_float=str)`; отдельный повторный
разбор с подклассами строк для `parse_float` и `parse_int` отличает JSON
числа от настоящих строк и сохраняет запись числового литерала. Указанные
счётчики относятся только к прямым `cost.<modality>.<direction>.price`,
не к вложенным cache/tier/multiplier. По `normalize.ts` выше наблюдаемые
4 character, 8 minute и 4 image input рискуют маркировкой `tokens`; image
output и video output пропускаются. Качество сопоставления зависит от того,
примет ли конвертер конкретное значение.

### Изолированные localhost и mock-пробы 02:51–02:53 UTC

Пустые временные профиль и cwd, отдельные HOME/USERPROFILE/APPDATA/
LOCALAPPDATA/XDG/TEMP/TMP, минимальное окружение и конфигурация только во
временной папке. Провайдер — исключительно `127.0.0.1`, OpenAI-compatible;
без настоящих credentials. Использовался пакет
`@opencode/ai/providers/openai-compatible` с base URL
`http://127.0.0.1:<port>/v1`; Python mock на `POST /v1/chat/completions`
возвращал поток `text/event-stream` (SSE). Все конфиги, логи и тестовые
данные остались временными. Команды запуска через указанный выше Desktop CLI:
`serve --hostname 127.0.0.1 --port <ephemeral> --print-logs --log-level debug`
и `run --standalone --print-logs --log-level debug --model <mock/model> Hello`,
где `Hello` — синтетический аргумент.
Порт выбирался через bind к нулю и освобождался перед стартом, поэтому есть
небольшое окно гонки; фактическое соединение подтверждено.

| Проба; относительно собственного launch | Наблюдаемые отметки, мс |
|---|---|
| отдельный serve | bootstrap БД во временном профиле: начало 603, окончание 626; аутентифицированный `GET /api/info` 200: 676 |
| serve shutdown | CTRL_BREAK: 22 мс, код Windows `0xC000013A`; graceful cleanup не подтверждён |
| standalone normal | `location services booted`: 622; POST mock: 1513 и 1522; mock закончил ответы: 1513 и 1522; CLI завершился exit 0: 2023 |
| standalone slow (задержка mock 2000 мс) | location booted: 481; POST: 930 и 939; ответы: 2930 и 2939; CLI exit 0: 3364 |

Время launch измерено монотонными часами; времена log marker относительно
wall-clock launch и могут иметь погрешность часов/округления. Два POST могли
быть разными внутренними запросами; их назначение не идентифицировано.
При первой serve-пробе неавторизованный `/api/info` возвращал 401, затем
отдельная чистая проба с временным случайным паролем и Basic auth получила
200; пароль и тело ответа не публикуются. После CTRL_BREAK процесс завершился;
mock остановлен. `location services booted` и bootstrap — не plugin setup.
`setup`, hook, refresh commit, завершение работы Cleanup и порядок относительно
dispatch не измерены; возможность задержки dispatch setup/async — **unknown**.
Slow не заменяет offline. Реальные Desktop, интерактивный TUI, shared/remote,
reload, отдельные title/compaction/generate и WS остаются uncovered.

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
  вместо подмены токенами. Добавить fixtures очищенных payload, в том числе
  синтетические JSON-строки цен, нули и все наблюдавшиеся размерности B10.
* Для collector/schema различать created/updated/completed, доказанное
  структурное событие и текстовый кандидат, uncertainty, source и scope;
  тестировать дедупликацию и отсутствие вывода приватного содержимого.
* Phase iv: не заявлять охват и неблокирующий dispatch до замеров всех путей;
  предусмотреть uncovered, non-blocking refresh, коррекции `supersedes`,
  ограниченный cleanup и отдельное согласование прав writer.

`dated-tariff-rules.md` не изменён: повторный успешный срез и частичные
структурные/lifecycle наблюдения не
опровергают его явно датированные наблюдения или архитектурные допущения.
§4.4 остаётся закрытым, plugin — `observe`; никаких правил активации не меняли.

## Дополнение 18.12.2026: Desktop 2.6.3, hot reload и default-off observer

Срез на работающем OpenCode Desktop 2.6.3 (`opencode.log`,
`~/.local/share/opencode/log/`). Продуктовый код и базы не менялись; это
наблюдения, а не полный lifecycle-контракт.

| Проверка | Статус | Измерено / не доказано |
|---|---|---|
| Перезагрузка серверной половины плагина | measured | при изменении файлов локального плагина лог многократно пишет `loading plugin` для `packages/opencode-plugin/src/index.ts` и `watcher subscribe` на его файлы; приложение не перезапускалось |
| Перезагрузка оконной половины (Psychoscript GUI) | partial | после правок `gui/init.js` пилюля изменила поведение без перезапуска приложения (сообщение владельца); ревизии и точные времена до/после не снимались |
| RPC-контракт индикатора | measured | прямой `POST /api/rpc/modeltally-indicator/getIndicator` с `{"input":{}}` → 200 и реальные данные индикатора; с `{}` → 400 `rpc.invalid_input: Expected object` |
| Вызов индикатора из окна после последней ревизии | partial | в логе после 06:37Z нет `getIndicator`, но успешные RPC-ответы в INFO-лог не пишутся (видны только ошибки 400). Прямой запрос с `{"input":{}}` → 200; отсутствие строк в логе не доказывает отсутствие вызова |
| Observer при default-off | measured | `observationEnabled` по умолчанию выключен; до включения в dev sidecar `launch` содержал 0 строк |
| Положительный launch/heartbeat | measured | с временно включённым `observationEnabled` (одобрение владельца) создана строка `launch`: `anchor=window`, `source=client`, `refresh_status=confirmed`, `launched_at=2026-12-18T08:09:31.804Z`; heartbeat обновился через 60 с (`08:10:31.803Z`). После возврата настройки heartbeat прекратился, но `closed_at` остался null и на 08:11:34Z: close при reload/dispose не зафиксирован (best-effort), строка остаётся открытой до recovery/lease |
| Настройка возвращена | measured | `opencode.json` восстановлен из backup; `/api/plugin/gui` снова показывает только `mode: observe` |
| Каталог хоста | measured | `GET /api/model` вернул 153 модели; отключённые в конфиге модели (`gpt-5.6-luna`, `iceman-contributor-free`) отсутствуют; записи содержат `enabled` и `status`. Это каталог хоста, но не доказательство полноты всех account/workspace/enterprise policy |
