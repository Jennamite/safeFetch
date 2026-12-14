# Changelog

Все заметные изменения проекта документируются в этом файле.

Формат основан на [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/),
проект следует [Semantic Versioning](https://semver.org/lang/ru/).

## [3.0.0] — 2026-12-14

Мажорный релиз: меняются типы `returnMeta`, порядок middleware, формат записей
кэша и семантика polling. Раздел «Миграция» ниже описывает необходимые шаги.

### Breaking changes

- **`returnMeta` и типы результата.** Вместо широкого `Promise<T | FetchResult<T>>`
  используются overload'ы: без `returnMeta` возвращается `Promise<T>`, с
  `returnMeta: true` — `Promise<FetchResult<T>>`, а для динамических опций —
  честный union. Код, который полагался на envelope без `returnMeta`, нужно
  поправить.
- **Порядок middleware.** `api.use(...)` теперь вставляет middleware до ядра
  (polling, cache, dedupe, fetch), а не после него. Пользовательские middleware
  вызываются и на cache/dedupe hit. `api.prepend(...)` остаётся самым внешним
  слоем — до хуков.
- **Кэш хранит сырой ответ.** Запись кэша содержит байты тела, статус, заголовки
  и метаданные, а `parse`, `raw` и `returnMeta` применяются к каждому чтению.
  Снимок `serializeCache()` теперь версионирован (`version: 1`, тело в base64).
  `hydrateCache()` понимает и старый формат с полем `data`.
- **Ключи кэша и дедупликации.** По умолчанию учитываются заголовки
  `authorization`, `cookie`, `x-api-key`, `accept-language`. Параметры запроса
  канонизируются (сортировка, удаление hash). Разные identity-заголовки дают
  разные ключи. Отключить привязку можно явным `includeHeaders: []`.
- **Polling требует подписчика.** `pollInterval` без `onPoll` больше не запускает
  бесконечные фоновые запросы: будет выведено предупреждение, а запрос выполнится
  один раз.
- **Плагины.** Повторная регистрация плагина с тем же `name` бросает
  `SafeFetchError`. `setup` синхронный, `onInit` вызывается один раз и может быть
  асинхронным. Ошибки `onInit` не ломают экземпляр.
- **Ошибки.** Все ошибки на публичной границе приводятся к `SafeFetchError`;
  `onError`-хуки всегда получают `SafeFetchError`. Таймаут остаётся
  `isAbort: true, isTimeout: true` и ретраится только через `retryOn`.
- **Batch.** Пакетный запрос использует собственный таймер на ключ, внутренний
  `Content-Type: application/json` и `returnMeta: false`, `raw: false`,
  `parse: 'json'`. Каждый исходный запрос финализируется отдельно. Ошибки и
  статусы элементов доступны в `ctx.metadata.batch`.
- **Телеметрия.** События доставляются через `queueMicrotask`, а не
  `setTimeout(..., 0)`: порядок `request → response/error` сохраняется, но
  слушатели срабатывают раньше и не удерживают процесс живым.

### Added

- Overload'ы `returnMeta` для `request`, `get`, `post`, `put`, `patch`, `del`,
  `raw` и callable-экземпляра.
- Опция `includeHeaders` для управления identity-заголовками в ключе.
- Опция `batchMaxWaitMs` и обновление `BatchProcessor` через `setDefaults`.
- Опция `onPoll` — явная подписка на результаты polling.
- Отдельный экспорт `createClient(instance, baseUrl)`; `api.createClient(baseUrl)`
  оставлен как deprecated-делегат.
- Поддержка `raw: true` и `returnMeta: true` на cache hit, dedupe hit и после
  batch.
- XHR-транспорт возвращает сырое тело и использует общий finalizer, поэтому
  `parse`, `raw`, `returnMeta` и `validateStatus` работают одинаково для
  `fetch` и `XMLHttpRequest`.
- Тесты регрессии для типов, кэша, ключей, abort, retry, finalize, клиента,
  batch, XHR, polling, ошибок, хуков и плагинов.
- `LICENSE` (MIT), `CHANGELOG.md`, ADR в `docs/adr` и CI-workflow.

### Changed

- `ResponseMiddleware` вынесен выше `dedupe`, `batch` и `cache`: финализация
  выполняется для любого источника ответа.
- `createClient` имеет одну реализацию и нормализует базовый путь и URL.
- `timeout` покрывает всё время запроса, включая ожидание в очереди
  `concurrency`; отдельного `xhr.timeout` больше нет.
- `setDefaults` обновляет `BatchProcessor` при изменении `batchMaxWaitMs`.
- `api.use` и `api.prepend` больше не пересоздают pipeline.

### Fixed

- Кэш и дедупликация смешивали ответы с разными auth-заголовками.
- Инвалидация по методу работала только для точного ключа, теперь — по префиксу.
- `abort` внешнего `AbortSignal` не пробрасывался в контекст запроса, а
  concurrency-очередь могла освобождать слот дважды.
- Ретраи игнорировали изменения опций между попытками и `retryOn`.
- Ошибки пользовательских middleware и строковые throw терялись или не
  приводились к `SafeFetchError`.
- `createClient` по-разному собирал URL в двух реализациях.
- XHR отклонял 4xx/5xx до `validateStatus`, ломал `raw` и парсил тело дважды.
- Polling оставлял таймеры и слушатели после отмены и писал результаты в
  уже завершённый контекст.
- `console.log` из runtime-кода удалён; `Pipeline`, `Timeout` и `Batch` больше
  не шумят в консоли.

### Миграция с 2.x на 3.0

1. Проверьте места, где результат запроса использовался как envelope без
   `returnMeta: true`. Добавьте `returnMeta: true` или читайте данные напрямую.
2. Если middleware полагались на запуск **после** кэша/сети, перенесите их через
   `api.prepend(...)`.
3. Если в одном экземпляре обслуживаются разные пользователи, убедитесь, что
   `includeHeaders` включает нужные заголовки (по умолчанию уже включает
   `authorization` и `cookie`). Явный `includeHeaders: []` допустим только для
   публичных данных.
4. Для polling добавьте `onPoll`; без него останется только первый запрос.
5. Если используется сохранённый снимок кэша, `hydrateCache()` примет старый
   формат, но новые снимки имеют `version: 1`.
6. Проверьте плагины: имя должно быть уникальным, `setup` — синхронным.

## [2.0.3] — 2026-04-03

- Стабильная версия 2.x: SWR-кэш, дедупликация, retry, batch, hooks,
  телеметрия и REST-клиент.
