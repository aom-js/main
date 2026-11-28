# Изменения

Одна версия на все пакеты `@aom-js/*`; правила выпуска — [на сайте документации](https://aom.js.org/publishing/).

## 0.3.0

Несовместимый выпуск: данные ошибки получили тип. Остальное — контракт для клиента, который строится из описания API и карты маршрутов: «может быть пустым» по объявленной версии, сокеты, заголовки для браузера.

- `api`: `ErrorMessage.data` — список замечаний `ErrorIssue[]` (было «что угодно»). Замечание повторяет `ValidationError` из class-validator (`property`, `value`, `constraints`, `children`) и добавляет `message` и `refs` — записи `ErrorRef { type, id }`. Классы экспортируются; особый факт приложение добавляет наследником `ErrorIssue` и объявляет ошибку с таким `data` на маршруте.
- `schemer`: `Schemer.validate` больше не кладёт в ошибку `target` — копию всего присланного объекта на каждом уровне вложенности. Ответ `400` на неверный ввод стал меньше; `value` остаётся: значение поля, а у замечания с вложенными — вложенный объект.
- `schemer`: в отрисованной схеме нет слова `nullable` (оно из OpenAPI 3.0, а документ объявлен версией 3.2). Простой тип — `type: ["string", "null"]`; ссылка — `anyOf: [{ $ref }, { type: "null" }]`; перечисление — `null` в `type` и в `enum`; массив — `type: ["array", "null"]`. Параметр `nullable` у `PropertySchema.*` и проверка входящих данных не меняются.
- `transfer`: хеш описателя сервиса шины считается от отрисованных схем, поэтому у сервиса со свойствами `nullable` он изменится при тех же классах — `aom-codegen check` покажет расхождение до перегенерации.
- `router`: сокеты попадают в описание API — раздел-расширение `x-websockets[путь]` с операцией той же формы, что у маршрута. Кадры объявляются существующими декораторами: `@Responses({ status: 101, schema })` — от сервера, `@RequestBody({ schema })` — от клиента.
- `api`: карта маршрутов (`GET /` корневого контроллера) включает сокеты; признак — `method: "sockets"`, маркеры идут через тот же `markersToRoute`.
- `api`: настройка сервера `exposeHeaders` — заголовок `Access-Control-Expose-Headers`. По умолчанию `["Retry-After"]`; свой список заменяет его, пустой — убирает заголовок.
- `visualizer`: читает новую запись «может быть пустым» и операции сокетов из `x-websockets`.

Что изменить в приложении:

- Ошибки с данными привести к списку замечаний: `new ConflictResponse(code, { currencyId })` → `new ConflictResponse(code, [{ property: "currencyId", value: currencyId }])`; список полей — по замечанию на поле; произвольный текст и записи — `[{ message, refs }]`. Свои обёртки с типом конструктора `(message, data?: unknown)` — на `data?: ErrorIssue[]`.
- Клиенту, который читал `nullable` из описания API, — читать `null` в `type` и вариант `{ type: "null" }` в `anyOf`/`oneOf`.
- Клиенту карты маршрутов — учитывать элементы с `method: "sockets"`.
- Точкам-сокетам объявить кадры (`@Responses({ status: 101, … })`). Ошибка описания в цепочке сокета теперь роняет сборку роутера, как у маршрута.
- Клиентов шины, собранных `aom-codegen` от сервисов со свойствами `nullable`, — перегенерировать: хеш описателя сервиса изменился.
- Если клиент на другом адресе читает свои заголовки ответа (например, `Content-Disposition`) — перечислить их в `exposeHeaders` вместе с `Retry-After`.

## 0.2.2

Исправление доступа: экстра-слои нескольких ролей больше не теряются. Прежний API не меняется.

- `api`: `generateAccessMap` объединяет `extra` одной точки как множество — по всем ролям и по повторам точки внутри роли. Раньше списки сливались по позициям: слой, выданный одной ролью, мог пропасть из-за другой, а итог зависел от порядка ролей. `extra: null` больше не стирает накопленный список.

## 0.2.1

Ограничение частоты запросов. Новая возможность, прежний API не меняется.

- `api`: базовый контроллер `RateLimit` — лимит задаёт наследник в `static readonly Limiter`, ключ пишет шаг приложения перед `X.Apply`. При превышении — `TooManyRequestsResponse` (429) с заголовком `Retry-After`; сбой хранилища пробрасывается как есть.
- `api`: библиотека `rate-limiter-flexible` отдаётся из `@aom-js/api` (`RateLimiterMemory`, `RateLimiterRedis`, `RateLimiterPostgres`, `RateLimiterRes` и прочие) — ставить её в приложение не нужно; клиент хранилища создаёт приложение.
- `api`: сторонняя ошибка со статусом 429 получает код `ERROR_TOO_MANY_REQUESTS` вместо общего `ERROR_MESSAGE`.

## 0.2.0

Несовместимый выпуск: статичные члены базовых контроллеров `api` названы с заглавной буквы, как шаги и маршруты. Наследники переименовывают свои поля; переходных имён нет.

- `api`: `BaseAccessController` — `markerName` → `MarkerName`, `allowedAccessTypes` → `AllowedAccessTypes`, `setAccessMark` → `SetAccessMark`. Ключ маркера на маршруте — по-прежнему значение `MarkerName`, сохранённые роли не меняются.
- `api`: `BaseRootController.RouteElement` стал статичным, как `RoutesStructure`: наследник пишет `static readonly RouteElement = ...`. `markersToRoute` получает экземпляр `RouteElement`. Кэш `docsJSON` → `DocsJSON`.
- `api`: контроллер WebSocket-точки держит реестр в `static Sockets` (было `sockets`), в типе `WithWebSockets` — `Sockets` и `SocketsParam`; `WebSocketsController.wssMap` → `WssMap`.
- `api`: `IDController` — `attr` → `Attr`, `pattern` → `Pattern`, `param()` → `Param()`; `toString()` прежний.
- `api`: `BaseVisualizerController.visualizerOptions` → `VisualizerOptions`, защищённый `visualizer()` → `CreateVisualizer()`.

## 0.1.3

Проверка входящих данных стала строже: запросы, которые раньше молча проходили, теперь получают 400.

- `schemer`: `PropertySchema.Type` и `PropertySchema.Any` без `isOptional`, `nullable` и `hidden` требуют значение, как и обещает `required` в схеме; в схеме у них появилось `not: {type: "null"}`.
- `schemer`: `PropertySchema.Boolean` принимает только `true`/`false`, `"true"`/`"false"`, `"1"`/`"0"`; прочее (`"yes"`, `""`, числа) — ошибка проверки. `QueryBoolean` из `api` — так же.
- `schemer`: `PropertySchema.Number` и `Boolean` приводят значение после своих `decorators` и поэлементно при `isArray` — `?ids=1,2` с `TransformToArray()` даёт `[1, 2]`.
- `schemer`: `String`, `Number`, `Boolean`, `Date`, `Any` можно вызывать без аргумента; пустая схема ответа, тела или параметра роняет сборку `Router` ошибкой `OPENAPI_SCHEMA_UNDEFINED_ERROR` с адресом шага.
- `api`: `TransformTrim` обрезает только строки, остальное отдаёт как есть.
- `api`: ответ 404 «адрес не найден» переводится; ожидаемые ответы 4xx сервер больше не печатает в `console.error`.
- `api`: `JSONSchema()` успешного ответа берёт `static description` и `static status` класса; `data` в схеме ошибки необязательное.
- `router`: `FwdRef` в `@Before`, `@After`, `@Next`, `@UseMarker` разворачивается при сборке `Router` — работает для класса ниже по файлу и для циклических импортов. Поля связей шага (`pre_middlewares`, `post_middlewares`, `nextpoint`, `markers`) только для чтения.
- `router`: `@MergeNextTags`, `@IgnoreNextTags`, `@ReplaceNextTags` действуют и без своего `@UseTag`; параметр пути подставляется по ключу, а не по первому совпадению текста (`:id` не задевает `:id2`).
- `holder`: при `@Apply` побеждает ближний класс, а не дальний предок; обычный класс посередине цепочки больше не теряет декораторы предков.

## 0.1.2

- Внутренние зависимости пакетов снова указывают на ту же версию: в 0.1.1 они были закреплены на 0.1.0, и установка 0.1.1 ставила в проект вторые копии `core`, `schemer` и `router`.
- `bun run release` останавливается, если версии пакетов в `bun.lock` отстают от корневой.

## 0.1.1

- Ссылки на документацию ведут на сайт https://aom.js.org/. Не использовать: внутренние зависимости пакетов закреплены на 0.1.0.

## 0.1.0

- Первый выпуск всех пакетов одной версией: `core`, `schemer`, `router`, `transfer`, `holder`, `codegen`, `visualizer`, `api`.
- Впервые в npm: `router`, `codegen`, `holder`, `visualizer`.
- `@aom-js/api` теперь зависит от `@aom-js/router`; прежние выпуски `@aom-js/api` (до `0.0.18`) от него не зависели.
