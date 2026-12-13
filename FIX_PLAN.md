# safe-fetch: последовательный план исправлений

> Этот файл — самодостаточный контекст для нового окна.  
> В новом чате достаточно: «Прочитай `FIX_PLAN.md` и начни с фазы N».  
> Не нужно заново проводить аудит и объяснять проект.

## 0. Цель

Привести `@jennamite/safe-fetch` к предсказуемому API-контракту:

- `api.get<T>()` возвращает `Promise<T>`, а не `T | FetchResult<T>`;
- `returnMeta: true` — единственный способ получить `FetchResult<T>`;
- кэш, дедупликация, батчинг и сеть дают **одинаковый публичный результат** при одинаковых опциях;
- `api.use()` действительно оборачивает запрос, а не выполняется после него;
- ключи кэша/дедупликации учитывают identity-заголовки;
- retry, abort, polling, XHR и `createClient` работают так, как написано в README;
- каждый этап отдельно собирается, тестируется и коммитится.

Основная архитектурная причина текущих багов: `ctx.data` одновременно является сырым ответом, распарсенным результатом, payload'ом кэша и публичным return-value. Финализация (`validateStatus`, `parse`, `returnMeta`) находится в `ResponseMiddleware`, который обходится short-circuit слоями `cache`/`dedupe`/`batch`.

---

## 1. Baseline: что зафиксировать до изменений

Текущее состояние (проверено):

- `npx tsc --noEmit` — проходит;
- `npx vitest run` — 42/43, `tests/fetch.test.ts` содержит живой запрос к `jsonplaceholder`; тест `DELETE /posts/1` падает по таймауту 5 с;
- `package-lock.json` и `pnpm-lock.yaml` расходятся; в `package.json` нет `jsdom`, хотя `vitest.config.ts` использует `environment: 'jsdom'`;
- `dist/` в git не хранится (`.gitignore`), собирается через `prepack`;
- публичные типы в `dist/index.d.ts` содержат `Promise<T | FetchResult<T>>`.

### Команды baseline

```bash
git status
git checkout -b fix/safe-fetch-contract
npm ci            # или pnpm install — выбрать один менеджер, см. фазу 11
npx tsc --noEmit
npx vitest run
npm run build
```

### Правила работы

1. Одна фаза — один или несколько маленьких коммитов. Не смешивать типы, pipeline и кэш в одном коммите.
2. После каждой фазы: `npx tsc --noEmit`, `npx vitest run`, `npm run build`.
3. Не удалять публичные методы/опции без deprecation-периода.
4. Сначала добавить регрессионный тест, потом менять код (кроме чисто типовых фаз).
5. Все новые тесты — детерминированные, без реальной сети.
6. Не трогать `dist/` вручную.

---

## 2. Решения, которые нужно принять до кода (ADR)

Зафиксировать в `docs/adr/0001-api-contract.md` или прямо в этом файле.

### ADR-1. Как типизировать `returnMeta`

**Рекомендация:** overload'ы, сохраняя обратную совместимость.

```ts
type BaseOptions = Omit<FetchOptions, 'returnMeta'>;

interface SafeFetchInstance {
  <T = any>(url: string, options?: BaseOptions & { returnMeta?: false }): Promise<T>;
  <T = any>(url: string, options: BaseOptions & { returnMeta: true }): Promise<FetchResult<T>>;
  <T = any>(url: string, options: FetchOptions): Promise<T | FetchResult<T>>;
  // get/post/put/patch/del — аналогично
}
```

- `returnMeta` остаётся в `FetchOptions` для BC.
- Третий overload нужен для переменных типа `FetchOptions`, где `returnMeta: boolean` не литерал.
- Альтернатива на будущий мажор: отдельный `api.getMeta<T>()`, а `returnMeta` удалить.

Почему не `FetchReturn<T, O>` с conditional type: при `options?: FetchOptions` получается `T | FetchResult<T>` снова, а без явного generic — неудобный `unknown`. Overload'ы дают лучший DX и точное сужение.

### ADR-2. Где финализировать ответ

**Рекомендация:** `responseMiddleware` поднимается **выше** `cache`/`dedupe`/`batch`, чтобы финализация выполнялась для любого источника ответа.

Целевой порядок (сверху вниз, onion):

```text
hooks (error, before, after)
telemetry
user middleware (api.use)
polling
mutationInvalidation
timeout
concurrency
query
body
response/finalize       <-- validateStatus, parse, returnMeta
dedupe
batch
cache                   <-- хранит СЫРОЙ Response/payload
fetch                   <-- транспорт
```

`prepend` остаётся в самом начале (для BC).

### ADR-3. Что хранит кэш

**Рекомендация:** сырые байты ответа + статус + headers, а не `ctx.data`.

- На miss: `cache` стоит ниже `response`, поэтому тело ещё не прочитано; можно `await ctx.response.clone().arrayBuffer()`.
- На hit: `cache` восстанавливает `Response` из байтов; `response` выше парсит его заново под опции конкретного вызова.
- `returnMeta`, `raw`, `parse` больше не нужно включать в ключ кэша.
- Для больших бинарных ответов кэш остаётся opt-in (`cache: 'memory'`).

### ADR-4. Какие заголовки входят в ключ по умолчанию

**Рекомендация:** `DEFAULT_INCLUDE_HEADERS = ['authorization', 'cookie', 'x-api-key', 'accept-language']`.

- Явный `includeHeaders: []` означает «не учитывать заголовки» (осознанный выбор пользователя).
- В README описать риск shared-кэша между пользователями.
- Для SSR добавить рекомендацию: отдельный инстанс на tenant/пользователя или всегда учитывать auth.

### ADR-5. Судьба polling

**Рекомендация на 3.x:** polling вынести из дефолтного pipeline и заменить на явную подписку/`onPoll` callback.  
**Минимальный BC-вариант:** оставить `pollInterval`, но:

- запускать polling только если передан `onPoll` callback;
- останавливать таймер по внешнему `AbortSignal`;
- чистить таймер при abort/ошибке;
- не обновлять `ctx.data` «в никуда».

### ADR-6. Semver

Изменения типов и семантики кэша/`use`/`returnMeta` — **major** (`3.0.0`).  
Если нужен быстрый релиз, можно выпустить `2.1.0` с overload'ами и deprecation, но тогда:

- не менять порядок middleware в миноре;
- не менять формат cache entry;
- явно указать в CHANGELOG, что старый union больше не возвращается.

---

## 3. Инварианты, которые должны выполняться после каждой фазы

1. `api('/x')` и `api.get<T>('/x')` без `returnMeta` возвращают `Promise<T>`, не envelope.
2. `returnMeta: true` возвращает `FetchResult<T>` и на сети, и на cache hit, и на dedupe hit, и на batch.
3. `raw: true` / `api.raw()` возвращает `Response`, независимо от cache hit.
4. Одинаковые эффективные запросы дают одинаковый ключ кэша/дедупликации; разные auth-заголовки — разные ключи.
5. `api.use()` middleware видит запрос **до** отправки; на cache/dedupe hit тоже вызывается.
6. Любая ошибка на публичной границе — `SafeFetchError` (кроме deliberate user abort? abort тоже `SafeFetchError`).
7. После завершения запроса не остаётся таймеров/слушателей, кроме явно запрошенного polling/подписки.
8. `npx tsc --noEmit` и `npm run build` зелёные; unit-тесты не ходят в интернет.
9. Публичные имена методов и опций сохранены; удаления — только в major с deprecation.

---

## 4. Карта проблем → фазы

| Проблема | Фаза |
|---|---|
| `T \| FetchResult<T>`, `body` не принимает объект | 1 |
| Утечка auth через cache/dedupe, `invalidate(method)` не работает | 2 |
| `api.use()` после fetch, abort не доходит до очередей | 3 |
| retry из defaults игнорируется, `retryOn` мёртв | 4 |
| `returnMeta` + cache/raw/parse, финализация обходится | 5 |
| `createClient`: две реализации, глубокие пути, `//` | 6 |
| batch обходит финализацию, нет Content-Type, maxWait | 7 |
| XHR игнорирует `validateStatus`, парсит иначе | 8 |
| polling течёт и бесполезен | 9 |
| Ошибки не всегда `SafeFetchError`, дублирование парсинга, плагины | 10 |
| lockfile'ы, jsdom, LICENSE, README, live-тесты | 11 |

---

# Фазы

## Фаза 0. Тестовый harness и воспроизводимость

**Цель:** сделать так, чтобы дальнейшие изменения проверялись быстро и одинаково.

### Файлы

- `package.json`
- `vitest.config.ts`
- `tests/fetch.test.ts` → `tests/integration/fetch.integration.test.ts`
- новый `tests/integration/README.md` (как запускать)
- `.github/workflows/ci.yml` (если есть CI)

### Шаги

1. Выбрать один package manager.
   - Если npm: оставить `package-lock.json`, удалить `pnpm-lock.yaml`.
   - Если pnpm: оставить `pnpm-lock.yaml`, удалить `package-lock.json`, добавить `jsdom` в `package.json`, перегенерировать lock.
   - Рекомендация: npm, потому что `node_modules` уже в npm-раскладке.
2. Добавить `jsdom` в `devDependencies` (или заменить `environment: 'jsdom'` на `'node'` и держать jsdom только для XHR-тестов; проще добавить).
3. Добавить скрипты:

```json
{
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:unit": "vitest run --exclude tests/integration/**",
    "test:integration": "vitest run tests/integration"
  }
}
```

4. Перенести живой `tests/fetch.test.ts` в `tests/integration/` и обернуть:

```ts
const runIntegration = !!process.env.SAFE_FETCH_INTEGRATION;
describe.skipIf(!runIntegration)('safeFetch integration', () => { /* ... */ });
```

5. Добавить пустой `tests/regression/` под будущие тесты.
6. Зафиксировать baseline в PR-описании.

### Acceptance

- `npm run typecheck` — зелёный.
- `npm run test:unit` — зелёный без интернета.
- `npm run test:integration` — пропускается без env.
- `npm run build` — зелёный.

**Риск:** минимальный. **Rollback:** вернуть тесты/скрипты.

---

## Фаза 1. Публичный типовой контракт

**Цель:** убрать `T | FetchResult<T>` из обычных вызовов и починить `body`.

### Файлы

- `src/types.ts`
- `src/core/SafeFetch.ts`
- `src/client/createClient.ts` (только сигнатуры, если нужно)
- `tests/regression/types.test.ts`
- `Readme.md` (раздел API)

### Шаги

1. В `FetchOptions` переопределить тело:

```ts
export interface FetchOptions extends Omit<RequestInit, 'cache'> {
  /** Тело запроса. Объекты сериализуются в JSON. */
  body?: unknown;
  // ...
}
```

2. Добавить helper:

```ts
export type FetchOptionsWithoutMeta = Omit<FetchOptions, 'returnMeta'>;
```

3. Заменить сигнатуры в `SafeFetchInstance`:

```ts
export interface SafeFetchInstance {
  <T = any>(url: string, options?: FetchOptionsWithoutMeta & { returnMeta?: false }): Promise<T>;
  <T = any>(url: string, options: FetchOptionsWithoutMeta & { returnMeta: true }): Promise<FetchResult<T>>;
  <T = any>(url: string, options: FetchOptions): Promise<T | FetchResult<T>>;

  get: {
    <T = any>(url: string, options?: Omit<FetchOptionsWithoutMeta, 'method' | 'body'> & { returnMeta?: false }): Promise<T>;
    <T = any>(url: string, options: Omit<FetchOptionsWithoutMeta, 'method' | 'body'> & { returnMeta: true }): Promise<FetchResult<T>>;
    <T = any>(url: string, options?: Omit<FetchOptions, 'method' | 'body'>): Promise<T | FetchResult<T>>;
  };

  // post/put/patch/del — аналогично; raw остаётся Promise<Response>
}
```

4. Сделать то же для публичного класса `SafeFetch` (его методы видны в `dist/index.d.ts`). Внутреннюю реализацию `request` можно оставить `Promise<any>` с cast, но публичная сигнатура должна быть overload'ами.

5. Не менять runtime. `request()` по-прежнему возвращает `ctx.data as T`; `returnMeta` обрабатывается в `ResponseMiddleware`.

6. Добавить type-тесты через `expectTypeOf` из `vitest`:

```ts
import { expectTypeOf, it } from 'vitest';
import { createSafeFetch, type FetchResult } from '../../src/index';

interface User { id: number }

it('get without meta returns T', () => {
  const api = createSafeFetch();
  expectTypeOf(api.get<User>('/u')).toEqualTypeOf<Promise<User>>();
  expectTypeOf(api.get<User>('/u', { returnMeta: false })).toEqualTypeOf<Promise<User>>();
});

it('get with meta returns FetchResult<T>', () => {
  const api = createSafeFetch();
  expectTypeOf(api.get<User>('/u', { returnMeta: true })).toEqualTypeOf<Promise<FetchResult<User>>>();
});

it('object body is accepted', () => {
  const api = createSafeFetch();
  expectTypeOf(api('/x', { method: 'POST', body: { name: 'John' } })).toBeAny();
});
```

7. Проверить внешним сниппетом (не в проекте):

```ts
const user = await api.get<User>('/users/1');
user.id; // должно компилироваться
```

### Acceptance

- `npx tsc --noEmit` — зелёный.
- `expectTypeOf`-тесты — зелёные.
- `dist/index.d.ts` после `npm run build` больше не содержит `Promise<T | FetchResult<T>>` в обычных overload'ах.
- Existing runtime tests не изменены.

**Риск:** narrowing типа может сломать код, который ожидал union. Это описано в CHANGELOG как breaking.  
**Rollback:** откатить только `types.ts`/сигнатуры; runtime не затронут.

---

## Фаза 2. Ключи кэша/дедупликации, безопасность, инвалидация

**Цель:** разные пользователи не получают чужие данные; одинаковые эффективные запросы дают одинаковый ключ.

### Файлы

- `src/utils/keyBuilder.ts`
- `src/cache/CacheMiddleware.ts`
- `src/dedupe/DedupeMiddleware.ts`
- `src/cache/MemoryCache.ts`
- `src/core/SafeFetch.ts` (только если нужен revalidate)
- `tests/regression/keys.test.ts`
- `tests/regression/cache.test.ts`

### Шаги

1. В `keyBuilder.ts` добавить:

```ts
export const DEFAULT_INCLUDE_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'accept-language',
] as const;
```

2. Применять default только если `includeHeaders === undefined`:

```ts
const effectiveIncludeHeaders = includeHeaders === undefined
  ? [...DEFAULT_INCLUDE_HEADERS]
  : includeHeaders;
```

Явный `[]` оставить как «не учитывать заголовки».

3. Канонизировать URL и query, чтобы `/x?page=1` и `/x` + `{ query: { page: 1 } }` давали один ключ:

- распарсить URL (для относительного — с placeholder-хостом, как в `QueryMiddleware`);
- собрать `URLSearchParams` из URL и `query` (query-опция перекрывает URL-параметр, как делает `QueryMiddleware`);
- отсортировать параметры по имени/значению;
- в ключ писать pathname + отсортированный search, без отдельного `queryString`.

4. `stableStringify`: добавить типовые префиксы, чтобы `1` и `"1"` не совпадали:

```ts
if (typeof obj === 'string') return `s:${JSON.stringify(obj)}`;
if (typeof obj === 'number') return `n:${obj}`;
if (typeof obj === 'boolean') return `b:${obj}`;
if (typeof obj === 'bigint') return `i:${obj}`;
```

5. Исправить `MemoryCache.invalidateByPattern`:

```ts
import { CACHE_KEY_SEP } from '../utils/keyBuilder';

if (method && !key.startsWith(`${method.toUpperCase()}${CACHE_KEY_SEP}`)) {
  match = false;
}
```

6. Переиспользовать один helper для проверки method-префикса в `SafeFetch.revalidate` и `MemoryCache.invalidateByPattern`.

7. Проверить, что `includeHeaders` из `instance.defaults` доходит до cache/dedupe (сейчас доходит, но закрепить тестом).

### Тесты

- Два запроса с `Authorization: Bearer A` и `Bearer B` + `cache: 'memory'` → два сетевых вызова, разные ответы.
- То же для параллельных запросов с дедупликацией.
- Явный `includeHeaders: []` → один вызов (документированное поведение).
- `/x?page=1` и `/x` + `query: { page: 1 }` → один cache key / один вызов.
- `body: { id: 1 }` и `body: { id: '1' }` → разные ключи.
- `api.invalidate(() => true, { method: 'GET' })` реально очищает GET-кэш.
- `api.invalidate({ tags: ['x'] })` не очищает всё при пустом массиве (см. п. 8).

8. Заодно исправить `SafeFetch.invalidate`:

- `invalidate({ tags: [] })` не должен делать `cache.clear()`;
- если передан и pattern, и tags — явно определить приоритет и задокументировать.

### Acceptance

- Все тесты keys/cache зелёные.
- В README обновлён раздел про `includeHeaders`.
- Существующие тесты кэша/дедупликации проходят.

**Риск:** изменение ключей ломает только in-memory кэш при hot reload; персистентный кэш нужно версионировать.  
**Rollback:** вернуть старый ключ; security-фикс можно оставить отдельно.

---

## Фаза 3. `api.use()` и AbortSignal

**Цель:** пользовательский middleware снова становится middleware, а abort работает во всех слоях.

### Файлы

- `src/core/Pipeline.ts`
- `src/core/SafeFetch.ts`
- `src/core/Context.ts` (если добавляем helper)
- `src/core/defaultMiddleware.ts`
- `src/concurrency/ConcurrencyController.ts`
- `src/concurrency/ConcurrencyMiddleware.ts`
- `src/timeout/TimeoutMiddleware.ts`
- `tests/regression/middleware.test.ts`
- `tests/regression/abort.test.ts`

### Шаги

1. Добавить в `Pipeline`:

```ts
insertAt(index: number, ...middlewares: Middleware[]): this {
  this.middlewares.splice(index, 0, ...middlewares);
  return this;
}
```

2. В `SafeFetch` запомнить позицию вставки пользовательских middleware:

- hooks идут первыми (`createMiddleware()`), telemetry — первым core-слоем;
- `userInsertIndex = hookCount + 1` (после telemetry, до polling);
- `use()` вставляет по этому индексу и увеличивает его;
- `prepend()` вставляет в 0 и увеличивает `userInsertIndex` на количество вставленных, чтобы `use` оставался после telemetry;
- `insertAfter/Before` не публикуем, чтобы не усложнять.

3. Проверить семантику:

```ts
api.use(async (ctx, next) => {
  ctx.options.headers = { ...ctx.options.headers, 'X-Test': '1' };
  await next();
});
```

- header должен попасть в реальный fetch;
- на cache hit middleware должен выполниться;
- ошибка из fetch должна доходить до `try/catch` в middleware.

4. Пробросить внешний `options.signal` в `ctx.controller`:

- в `SafeFetch.request` после создания ctx:
  - если signal уже aborted — бросить `SafeFetchError` с `isAbort: true`;
  - иначе добавить `abort` listener, который делает `ctx.controller.abort(signal.reason)`;
  - удалять listener в `finally` каждого attempt.
- В `ResponseMiddleware`/будущем finalizer и в `request()` после pipeline проверять `ctx.controller.signal.aborted` и бросать abort-ошибку, даже если ответ пришёл из кэша.

5. Исправить `ConcurrencyController.release`:

```ts
release(key: string, token?: any): void {
  if (!token) return;                     // запрос не получал слот
  if (!this.requestState.get(token)) return;
  // ...
}
```

- при abort в очереди обязательно `removeFromQueue` + reject;
- добавить тест: abort ожидающего запроса не увеличивает параллелизм.

6. Переставить timeout **выше** concurrency в `defaultMiddleware`, чтобы таймаут покрывал время в очереди:

```text
timeout
concurrency
query
body
```

- `TimeoutMiddleware` должен корректно распознавать свой timeout после reject из очереди;
- `concurrency.max <= 0` — либо бросать ошибку валидации, либо считать как 1; выбрать и задокументировать.

7. Для dedupe follower добавить гонку с abort:

```ts
const result = await Promise.race([
  existing,
  abortedPromise(ctx.controller.signal).promise,
]);
```

`abortedPromise` уже есть в `src/utils/signals.ts`.

### Тесты

- `use` видит `ctx.response === undefined` до `next()`.
- Header из `use` реально отправлен.
- `use` вызывается на cache hit.
- Ошибка из fetch ловится в `use`.
- `AbortController` отменяет запрос, ожидающий в concurrency.
- Abort во время dedupe follower реджектит follower, leader продолжает.
- Внешний abort до старта + `cache: 'memory'` не возвращает данные.
- Таймаут запроса, стоящего в очереди concurrency, срабатывает.
- `maxActive` никогда не превышает `max`.

### Acceptance

- Все тесты middleware/abort/concurrency зелёные.
- Поведение `prepend` не изменилось.
- README-пример с `use` теперь правдив.

**Риск:** порядок вставки middleware меняет поведение пользовательских слоёв; это осознанный breaking-фикс.  
**Rollback:** вернуть `pipeline.use` в конец; abort-часть можно оставить отдельно.

---

## Фаза 4. Retry

**Цель:** настройки retry из `createSafeFetch`/`setDefaults` работают; `retryOn` используется.

### Файлы

- `src/core/SafeFetch.ts`
- `src/types.ts` (уточнить `retryOn`)
- `tests/regression/retry.test.ts`

### Шаги

1. Убрать чтение `retry`/`retryDelay` из сырых `options`:

```ts
const merged = this.mergeOptions(this.defaults, options);
const retries = merged.retry ?? 0;
const retryDelay = merged.retryDelay ?? defaultRetryDelay;
```

2. Каждый attempt:

- новый `RequestContextImpl` с `merged` (не мутировать пользовательский объект);
- `ctx.metadata.retryCount = attempt`;
- `merged.method` по умолчанию `'GET'`, не мутировать `options`.

3. Логика retry:

```ts
const shouldRetry = (err: SafeFetchError) => {
  if (err.isAbort) return false;
  if (merged.retryOn) return merged.retryOn(err, err.response, merged.method);
  return isSafeMethod(merged.method) && err.isRetryable;
};
```

4. Задержка:

- функция `retryDelay(attempt)` — вызывать как есть;
- число — экспоненциальный backoff + jitter;
- если `retryDelay` не задан — использовать дефолт из `index.ts`/`createSafeFetch` (решить: 1000 * 2^(attempt-1), cap 30s, jitter);
- перед `await sleep` проверить abort;
- после `sleep` снова проверить abort.

5. `SafeFetchError`:

- добавить `isTimeout?: boolean` (не ломая существующие поля);
- timeout можно ретраить только если `retryOn` это разрешил; по умолчанию оставить `isAbort: true` и не ретраить.

6. Обновить `ctx.metadata.retryCount` до вызова hooks/telemetry, чтобы они видели номер попытки.

### Тесты

- `createSafeFetch({ retry: 2 })` + два 500 + 200 → 3 fetch-вызова.
- `retry: 0`/`retry: 1`/per-request override.
- 4xx не ретраится.
- POST с `retryOn: () => true` ретраится.
- Abort во время backoff прекращает попытки.
- `retryDelay`-функция вызывается с ожидаемыми attempt.
- `metadata.retryCount` виден в hook/telemetry.

### Acceptance

- Retry-тесты зелёные.
- Default instance и `createSafeFetch` ведут себя одинаково.
- README-таблица соответствует коду.

**Риск:** изменение задержек/количества запросов. Указать в CHANGELOG.  
**Rollback:** вернуть старую формулу, оставив чтение merged options.

---

## Фаза 5. Финализация, порядок pipeline, сырой кэш

**Самая рискованная фаза. Делить на 3–4 коммита.**

### 5A. Вынести финализацию в отдельный модуль

**Файлы:** `src/response/ResponseMiddleware.ts`, новый `src/core/finalize.ts`, `src/core/defaultMiddleware.ts`.

1. Создать `finalizeResponse(ctx)`:

```ts
export async function finalizeResponse(ctx: RequestContext): Promise<void> {
  if (ctx.options.raw) {
    ctx.data = ctx.response;
    return;
  }
  if (!ctx.response) throw new SafeFetchError('No response received', { request: ctx.request });
  throwIfAborted(ctx);
  if (!validateStatus(ctx.response.status)) {
    throw createHttpError(ctx.response, ctx);
  }
  if (ctx.data === undefined) {
    ctx.data = await parseBody(ctx.response, ctx.options.parse);
  }
  if (ctx.options.returnMeta) {
    ctx.data = {
      data: ctx.data,
      requestId: ctx.metadata.requestId,
      headers: ctx.response.headers,
      status: ctx.response.status,
      statusText: ctx.response.statusText,
    };
  }
}
```

2. `ResponseMiddleware` вызывает `await next()` и затем `finalizeResponse(ctx)` (пока в старом месте).

3. Удалить дублирующий разбор ошибок из `ResponseMiddleware`; оставить один `parseErrorBody` helper, которым пользуются fetch/finalizer.

4. Убедиться, что network-путь работает как раньше: `returnMeta`, text/json, ошибки 4xx/5xx.

**Acceptance:** старые тесты + новые тесты meta/parse/raw без cache.

### 5B. Поднять `response` выше `cache`, кэшировать сырой ответ

**Файлы:** `CacheMiddleware.ts`, `MemoryCache.ts`, `defaultMiddleware.ts`, `tests/regression/cache.test.ts`.

1. Порядок: `... body, response, dedupe, batch, cache, fetch` (пока dedupe/batch остаются выше response, но ниже cache? см. 5C).

2. Cache entry:

```ts
interface CacheEntry {
  body: ArrayBuffer;
  headers: [string, string][];
  status: number;
  statusText: string;
  expires: number;
  tags: string[];
  originalUrl: string;
  originalOptions: FetchOptions;
}
```

3. На miss после `await next()`:

- если `ctx.response` есть и статус 2xx:
  - `const body = await ctx.response.clone().arrayBuffer();`
  - сохранить body/headers/status/tags/originalUrl;
- не сохранять `ctx.data`.

4. На hit:

- `new Response(entry.body.slice(0), { status, statusText, headers: new Headers(entry.headers) })`;
- `ctx.response = response; ctx.data = undefined; ctx.metadata.cacheHit = true;`
- вернуться без `next()`, чтобы `response` выше распарсил.

5. SWR:

- stale entry восстанавливать так же;
- фоновый refresh идёт через `instance.request` и обновляет кэш сырым ответом;
- `returnMeta` больше не влияет на ключ.

6. `serializeCache`/`hydrateCache`:

- сериализовать `body` как base64 или массив байтов;
- `headers` — массив пар;
- **не** сохранять `originalOptions` с `signal`, `context`, `fetch`, функциями; хранить whitelist: `{ method, headers, body, query, cache, cacheTTL, tags, parse, raw, includeHeaders }`;
- версионировать формат (`version: 1`).

**Тесты:**

- первый `returnMeta: true`, второй обычный → envelope/данные корректны;
- первый обычный, второй `returnMeta: true` → мета есть;
- `raw` + cache: два независимых `Response`, тело читается дважды;
- `parse: 'blob' | 'arrayBuffer'` + cache;
- cache hit + `use` middleware;
- serialize → hydrate → запрос из кэша;
- expired entry не отдаётся.

### 5C. Поднять `response` выше `dedupe` и `batch`

1. Итоговый порядок:

```text
response
dedupe
batch
cache
fetch
```

2. Dedupe:

- leader после `next()` берёт `ctx.response`, делает `const forFollowers = ctx.response?.clone()`, сохраняет в promise `{ response: forFollowers, data: ctx.data }`;
- follower: `ctx.response = shared.response?.clone(); ctx.data = shared.data;` и возвращается без `next()`;
- `response` выше финализирует каждый ответ отдельно (разные `returnMeta`/`parse`);
- abort follower через `Promise.race` (фаза 3);
- не кэшировать `ctx.data` в dedupe.

3. Batch:

- batch создаёт **сырой** `Response` с JSON-телом и `Content-Type: application/json`;
- не устанавливает `ctx.data` напрямую (или ставит, но finalizer должен уметь это обработать);
- `response` выше применяет `returnMeta`, `parse`, `validateStatus`;
- внутренний batch-запрос вызывает `instance.request` с `returnMeta: false`, `raw: false`, `parse: 'json'`, чтобы всегда получить данные, а не envelope;
- ошибки/статусы элементов не теряются (если сервер отдаёт статусы — пробросить; иначе документировать, что batch-контракт возвращает только данные).

4. Проверить, что cache hit больше не зависит от `returnMeta`/`raw`/`parse` в ключе.

**Acceptance:**

- Новые тесты finalize/cache/dedupe/batch.
- Все старые тесты.
- `ctx.data` после pipeline — всегда публичный результат; `ctx.response` — сырой ответ.

**Риск:** самый высокий. Обязательно отдельные коммиты 5A/5B/5C и прогон после каждого.  
**Rollback:** откатить 5C, затем 5B; 5A можно оставить.

---

## Фаза 6. `createClient`

**Цель:** одна реализация, корректные пути на всех уровнях.

### Файлы

- `src/client/createClient.ts`
- `src/core/SafeFetch.ts`
- `src/types.ts` (если нужно)
- `tests/regression/client.test.ts`

### Шаги

1. Сделать standalone `createClient` единственной реализацией.
2. Исправить корневой путь:

```ts
const basePath = parts.length ? '/' + parts.map(encodeURIComponent).join('/') : '';
const fullPath = `${basePath}${path ? (path.startsWith('/') ? path : `/${path}`) : ''}`;
```

3. Нормализовать `baseUrl` и путь без двойных слэшей.
4. Guard'ы: `symbol`, `then`, `constructor`, `prototype`, `inspect`.
5. `SafeFetch.createClient` сделать делегатом:

```ts
createClient = <T extends Record<string, any>>(baseUrl?: string): T =>
  createClient<T>(this._instance, baseUrl);
```

6. Типы: `createClient<T>(instance, baseUrl?)`; schema-методы возвращают то, что объявлено в T (это responsibility пользователя), но runtime не должен ломаться.
7. Добавить deprecation в README: «используйте экспортируемый `createClient`».

### Тесты

- `client.get('/users')` без baseUrl → `/users`, не `//users`.
- `client.get('users')` с baseUrl.
- `client.api.v1.users.get()`.
- `client.api.v1.users.patch(undefined, body)` → метод PATCH + body.
- `client.delete('/x')`.
- `await client` не уходит в бесконечный thenable.
- `client[Symbol.toStringTag]` не падает.
- baseUrl с trailing slash.

### Acceptance

- Все client-тесты зелёные.
- `api.createClient` и `createClient(api)` дают одинаковый URL.

**Риск:** средний; меняется поведение Proxy.  
**Rollback:** вернуть старую standalone-реализацию, delegating-метод отключить.

---

## Фаза 7. Batch

**Цель:** батчинг использует общий finalizer, корректный Content-Type и настройки ожидания.

### Файлы

- `src/batch/BatchProcessor.ts`
- `src/batch/BatchMiddleware.ts`
- `src/types.ts` (если нужно)
- `tests/regression/batch.test.ts`

### Шаги

1. Content-Type:

```ts
const mergedBatchOptions: FetchOptions = {
  ...batchOptions,
  method: 'POST',
  body: JSON.stringify(batchBody),
  headers: mergeHeaders(batchOptions.headers, { 'Content-Type': 'application/json' }),
  batch: false,
  returnMeta: false,
  raw: false,
  parse: 'json',
  context: { ...batchOptions.context, __batchKey: key },
};
```

2. `batchMaxWaitMs`:

- читать `ctx.options.batchMaxWaitMs` при добавлении;
- таймеры хранить по ключу (`Map<string, Timeout>`), а не один глобальный;
- при flush очищать таймер ключа.

3. Не устанавливать `ctx.data` напрямую; создавать `Response` с JSON-телом и `Content-Type: application/json`, `status: 200`.
4. Если сервер возвращает массив статусов/ошибок — сохранить их в `ctx.metadata.batch` и/или в теле synthetic Response.
5. Проверить длину массива, тип, отсутствие данных.
6. Abort элемента: слушать `ctx.controller.signal` (уже проброшен из внешнего в фазе 3); при abort удалять из очереди и реджектить.
7. Для `batch: true` без `batchKey` сохранить текущую группировку по URL (или задокументировать).

### Тесты

- два POST batch → один fetch, Content-Type `application/json`.
- `returnMeta: true` на batch → envelope снаружи, данные внутри.
- `batchMaxWaitMs: 20` ждёт и объединяет запросы из разных тиков.
- abort одного элемента не ломает остальные.
- length mismatch → SafeFetchError.
- ответ `{ data: [...] }` и просто массив.

**Риск:** меняется контракт synthetic Response; проверить кэш/финализацию.  
**Rollback:** оставить новый Content-Type/таймеры, вернуть старый synthetic data.

---

## Фаза 8. XHR

**Цель:** XHR-ветка ведёт себя так же, как fetch.

### Файлы

- `src/xhr/xhrRequest.ts`
- `src/fetch/FetchMiddleware.ts`
- `tests/regression/xhr.test.ts`

### Шаги

1. `xhrRequest` не должен реджектить по HTTP-статусу. Реджект только:

- network error;
- abort;
- timeout;
- ошибка парсинга (лучше отдать в finalizer).

2. Всегда получать сырое тело:

- `xhr.responseType = 'arraybuffer'`;
- возвращать `{ body: ArrayBuffer, headers, status, statusText }`.

3. В `FetchMiddleware` XHR-ветка:

```ts
const xhrResult = await xhrRequest(...);
const response = new Response(xhrResult.body, {
  status: xhrResult.status,
  statusText: xhrResult.statusText,
  headers: xhrResult.headers,
});
ctx.response = response;
await next();
```

Не устанавливать `ctx.data` и не валидировать статус вручную — это делает finalizer.

4. `raw` и `parse` работают через общий finalizer.
5. `onUploadProgress`/`onDownloadProgress` сохранить.
6. Таймаут: либо убрать `xhr.timeout` и полагаться на `TimeoutMiddleware` + abort, либо привести ошибку к тому же `SafeFetchError`/`isTimeout`. Не иметь два конкурирующих таймера.
7. `credentials`/`withCredentials` сохранить.

### Тесты

- XHR 404 с `validateStatus: () => true` → успех.
- XHR 400 с JSON-телом → `SafeFetchError` с `body`-объектом.
- `raw: true` → Response.
- progress callbacks.
- abort.
- text/json/blob/arrayBuffer.

**Риск:** jsdom XHR может отличаться от браузера; тестировать через фейковый `XMLHttpRequest` или jsdom с осторожностью.  
**Rollback:** вернуть старую XHR-ветку.

---

## Фаза 9. Polling

**Цель:** либо убрать утечку, либо сделать polling полезным.

### Рекомендуемый вариант (3.x)

1. Убрать `pollingMiddleware` из `defaultMiddleware`.
2. Добавить явный API:

```ts
api.subscribe<T>(url: string, listener: (data: T) => void, options?: FetchOptions): () => void;
```

или `onPoll` callback в `FetchOptions`.

3. Возвращать unsubscribe; останавливать таймер по abort и unsubscribe.

### Минимальный BC-вариант

- оставить `pollInterval`;
- запускать polling только если задан `onPoll` (иначе `console.warn`/no-op);
- таймер хранить в ctx и очищать по abort;
- пробросить внешний signal в ctx.controller (фаза 3);
- не обновлять `ctx.data` после resolve — отдавать данные в callback/telemetry;
- тесты с `vi.useFakeTimers`.

### Acceptance

- Нет таймеров после abort/unsubscribe.
- Callback получает данные.
- `pollInterval` не запускает бесконечную сеть без подписчика.

**Риск:** изменение поведения опции.  
**Rollback:** вернуть middleware, но оставить очистку таймера.

---

## Фаза 10. Ошибки, hooks, telemetry, plugins, cleanup

**Цель:** убрать оставшиеся расхождения и мёртвый код.

### Файлы

- `src/errors.ts`
- `src/fetch/FetchMiddleware.ts`
- `src/response/ResponseMiddleware.ts`
- `src/hooks/HooksManager.ts`
- `src/telemetry/Telemetry.ts`
- `src/plugins/Plugin.ts`
- `src/types.ts`
- `src/core/SafeFetch.ts`
- `tests/regression/errors.test.ts`
- `tests/regression/hooks.test.ts`
- `tests/regression/plugins.test.ts`

### Шаги

1. `new Request(...)` обернуть в try/catch и приводить к `SafeFetchError`.
2. Ввести `toSafeFetchError(err, ctx)` и использовать в `request`, `fetch`, XHR.
3. `HooksManager` в catch делает `throw safeError`, а не `throw err`.
4. Удалить дублирующий разбор ошибок из `ResponseMiddleware`; оставить один helper.
5. `Telemetry.emit`:

- заменить `setTimeout(..., 0)` на `queueMicrotask` или синхронный вызов с try/catch;
- сохранить порядок request → response/error;
- не держать процесс живым.

6. Плагины:

- одна декларация `Plugin` (в `plugins/Plugin.ts`), `types.ts` реэкспортирует;
- `setup` синхронный (как в plugins/Plugin) или возвращает Promise и тогда `api.plugin` становится async — выбрать;
- вызывать `onInit`;
- защита от duplicate `name`.

7. Удалить мёртвый код:

- `src/retry/RetryMiddleware.ts`, если не используется;
- неиспользуемые импорты `parseCacheKey`, `abortedPromise` (или использовать);
- `console.log` из pipeline/middleware (или заменить на опциональный logger).

8. `setDefaults`:

- обновлять `BatchProcessor` при `batchMaxWaitMs`;
- обновлять `includeHeaders` (если нужно);
- не пересоздавать pipeline.

### Тесты

- invalid URL → `SafeFetchError`.
- ошибка из пользовательского middleware → `SafeFetchError` в hook'е.
- telemetry order и отсутствие задержки.
- plugin setup/onInit вызываются один раз.
- duplicate plugin name.

---

## Фаза 11. Инфраструктура, документация, релиз

### Файлы

- `package.json`
- lockfile (один)
- `LICENSE`
- `Readme.md`
- `CHANGELOG.md`
- `docs/adr/*`
- CI workflow

### Шаги

1. Выбрать package manager и удалить второй lockfile.
2. Добавить `jsdom`/`happy-dom` в devDependencies; проверить `npm ci` с нуля.
3. Добавить `LICENSE` (MIT, имя автора/год).
4. Добавить `CHANGELOG.md`:

- breaking: типы, порядок `use`, cache entry, batch/raw semantics;
- migration notes.

5. Обновить README:

- `returnMeta` overload/`getMeta` (если выбран);
- `use` теперь до запроса;
- `includeHeaders` default;
- cache hit + meta;
- retry defaults;
- `createClient` — один API;
- polling status;
- batch contract/Content-Type;
- XHR.
- убрать утверждения, которых нет в коде.

6. Добавить `sideEffects: false`? Осторожно: middleware/instance creation — side effects? Библиотека не должна иметь глобальных side effects; можно, но проверить tree-shaking. Не обязательно.
7. CI:

```yaml
- run: npm ci
- run: npm run typecheck
- run: npm run test:unit
- run: npm run build
- run: npm pack --dry-run
```

8. Проверить `npm pack`:

- в пакет попадают `dist`, README, LICENSE;
- `files` регистр соответствует реальному имени (`README.md` vs `Readme.md` на Linux).
9. Решить semver: `3.0.0` или `2.1.0` (см. ADR-6).

---

## 5. Матрица проверок по фазам

| Фаза | Минимальные команды | Ключевые тесты |
|---|---|---|
| 0 | `npm run typecheck`, `npm run test:unit` | offline suite |
| 1 | + `npm run build` | `tests/regression/types.test.ts` |
| 2 | | `keys.test.ts`, `cache.test.ts` |
| 3 | | `middleware.test.ts`, `abort.test.ts` |
| 4 | | `retry.test.ts` |
| 5A/5B/5C | | `finalize.test.ts`, `cache.test.ts`, `dedupe.test.ts` |
| 6 | | `client.test.ts` |
| 7 | | `batch.test.ts` |
| 8 | | `xhr.test.ts` |
| 9 | | `polling.test.ts` |
| 10 | | `errors.test.ts`, `hooks.test.ts`, `plugins.test.ts` |
| 11 | `npm ci`, `npm pack --dry-run` | smoke |

---

## 6. Рекомендуемый порядок коммитов

1. `chore: add deterministic test harness and lockfile policy`
2. `feat(types): overload returnMeta and allow object bodies`
3. `fix(cache): include identity headers and canonicalize keys`
4. `fix(cache): invalidate by method prefix`
5. `fix(pipeline): insert user middleware before core`
6. `fix(abort): propagate external signal and guard concurrency release`
7. `fix(retry): honor defaults, retryOn and attempt metadata`
8. `refactor(response): extract finalizer`
9. `refactor(cache): store raw responses`
10. `refactor(pipeline): finalize above dedupe/batch`
11. `fix(client): unify createClient and paths`
12. `fix(batch): content-type, maxWait and finalizer integration`
13. `fix(xhr): align status/parse/raw with fetch`
14. `fix(polling): stop leaks or replace with subscribe`
15. `chore: normalize errors, hooks, telemetry, plugins`
16. `docs: update README/CHANGELOG/LICENSE and release`

---

## 7. Быстрый путь, если времени мало

Если нужно починить страницы и безопасность как можно скорее, сделать только:

1. **Фаза 1** — типы (убирает десятки ошибок в страницах).
2. **Фаза 2** — auth в ключах + invalidate (security).
3. **Фаза 3** — `api.use()` + abort (правильный middleware).
4. **Фаза 4** — retry.

Это 4 независимых набора изменений, которые не требуют большого рефакторинга pipeline.  
`returnMeta` + cache, batch, XHR, polling и `createClient` можно оставить на следующие итерации, но **обязательно** задокументировать известные ограничения.

---

## 8. Что считать готовым (Definition of Done)

- [ ] `api.get<User>()` имеет тип `Promise<User>`; `returnMeta: true` — `Promise<FetchResult<User>>`.
- [ ] Объект в `body` компилируется.
- [ ] Два разных `Authorization` не делят cache/dedupe.
- [ ] `invalidate(pattern, { method })` работает.
- [ ] `api.use()` выполняется до fetch и на cache hit.
- [ ] Внешний abort отменяет очередь/дедупликацию/кэш.
- [ ] `retry` из defaults работает; `retryOn` вызывается.
- [ ] `returnMeta`/`raw`/`parse` одинаково работают на сети и cache hit.
- [ ] `createClient` root/deep/patch/delete работают.
- [ ] Batch отправляет `Content-Type: application/json` и уважает `batchMaxWaitMs`.
- [ ] XHR уважает `validateStatus`.
- [ ] Polling не оставляет вечных таймеров.
- [ ] Все публичные ошибки — `SafeFetchError`.
- [ ] `npm run typecheck`, `npm run test:unit`, `npm run build`, `npm pack --dry-run` зелёные.
- [ ] В README нет утверждений, расходящихся с кодом.
- [ ] CHANGELOG содержит breaking changes и migration notes.

---

## 9. Миграционные заметки для пользователей (набросок)

```ts
// Было: тип мог быть union
const user = await api.get<User>('/users/1'); // User | FetchResult<User>

// Стало: без returnMeta — всегда User
const user = await api.get<User>('/users/1'); // User

// Метаданные — только явно
const result = await api.get<User>('/users/1', { returnMeta: true });
result.data.id;

// Если options — переменная с returnMeta: boolean:
const opts: FetchOptions = { returnMeta: flag };
const r = await api.get<User>('/users/1', opts); // User | FetchResult<User> (fallback overload)
```

```ts
// api.use теперь до запроса
api.use(async (ctx, next) => {
  ctx.options.headers = { ...ctx.options.headers, Authorization: token };
  await next();
});
```

```ts
// createClient: один импорт
import { createClient } from '@jennamite/safe-fetch';
const client = createClient<Schema>(api, 'https://api.example.com');
```

---

## 10. Если новое окно начинает работу

Попросить агента:

1. Прочитать `FIX_PLAN.md`.
2. Создать ветку `fix/safe-fetch-contract`.
3. Выполнить фазу 0 и 1.
4. После каждой фазы запускать проверки из раздела 5.
5. Не переходить к следующей фазе, пока текущая не зелёная.
6. Не делать фазу 5 одним коммитом.

Этого достаточно, чтобы не передавать весь проект и весь аудит заново.
