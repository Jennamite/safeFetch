import { Pipeline } from './Pipeline';
import { RequestContextImpl } from './Context';
import type {
  SafeFetchInstance,
  FetchOptions,
  FetchResult,
  Middleware,
  Plugin,
  OnRequestHook,
  OnResponseHook,
  OnErrorHook,
  TelemetryEvent,
  RequestOptions,
  MetaRequestOptions,
} from '../types';
import { SafeFetchError } from '../errors';
import { MemoryCache } from '../cache/MemoryCache';
import { DedupeManager } from '../dedupe/DedupeManager';
import { ConcurrencyController } from '../concurrency/ConcurrencyController';
import { BatchProcessor } from '../batch/BatchProcessor';
import { Telemetry } from '../telemetry/Telemetry';
import { HooksManager } from '../hooks/HooksManager';
import { defaultMiddleware } from './defaultMiddleware';
import { mergeHeaders } from '../utils/helpers';
import { isSafeMethod } from '../utils/helpers';
import { keyMatchesMethod } from '../utils/keyBuilder';
import { toAbortError, throwIfAborted } from '../utils/abort';

const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

export function defaultRetryDelay(attempt: number): number {
  const exponential = Math.min(
    DEFAULT_RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1),
    DEFAULT_RETRY_MAX_DELAY_MS
  );
  // Небольшой jitter, чтобы пачка клиентов не ретраила синхронно.
  return exponential + Math.random() * Math.min(100, exponential * 0.1);
}

export class SafeFetch {
  private pipeline: Pipeline;
  private hooksManager: HooksManager;
  private _instance: SafeFetchInstance;
  private userInsertIndex = 0;

  public defaults: Partial<FetchOptions>;
  public cache: MemoryCache;
  public dedupeManager: DedupeManager;
  public concurrencyController: ConcurrencyController;
  public batchProcessor: BatchProcessor;
  public telemetry: Telemetry;
  public readonly refreshPending = new Map<string, Promise<any>>();

  constructor(defaults: Partial<FetchOptions> = {}) {
    this.defaults = { ...defaults };
    this.cache = new MemoryCache(this.defaults.maxCacheSize ?? 50);
    this.dedupeManager = new DedupeManager();
    this.concurrencyController = new ConcurrencyController();
    this.batchProcessor = new BatchProcessor(this.defaults.batchMaxWaitMs);
    this.telemetry = new Telemetry();
    this.hooksManager = new HooksManager();

    this.pipeline = new Pipeline();
    const hookMiddlewares = this.hooksManager.createMiddleware();
    this.pipeline.use(...hookMiddlewares);
    // hooks -> telemetry -> [user middleware] -> polling -> ...
    this.userInsertIndex = hookMiddlewares.length + 1;
    this.pipeline.use(...defaultMiddleware(this));

    // Создаём callable обёртку
    const fetcher = (url: string, options?: FetchOptions) => this.request(url, options);
    Object.assign(fetcher, {
      get: this.get.bind(this),
      post: this.post.bind(this),
      put: this.put.bind(this),
      patch: this.patch.bind(this),
      del: this.del.bind(this),
      raw: this.raw.bind(this),
      use: this.use.bind(this),
      prepend: this.prepend.bind(this),
      plugin: this.plugin.bind(this),
      setDefaults: this.setDefaults.bind(this),
      onRequest: this.onRequest.bind(this),
      onResponse: this.onResponse.bind(this),
      onError: this.onError.bind(this),
      invalidate: this.invalidate.bind(this),
      revalidate: this.revalidate.bind(this),
      onCacheEvent: this.onCacheEvent.bind(this),
      onTelemetry: this.onTelemetry.bind(this),
      hydrateCache: this.hydrateCache.bind(this),
      serializeCache: this.serializeCache.bind(this),
      createClient: this.createClient.bind(this),
    });
    this._instance = fetcher as SafeFetchInstance;
  }

  async request<T = any>(url: string, options?: RequestOptions): Promise<T>;
  async request<T = any>(url: string, options: MetaRequestOptions): Promise<FetchResult<T>>;
  async request<T = any>(url: string, options?: FetchOptions): Promise<T | FetchResult<T>>;
  async request<T = any>(url: string, options: FetchOptions = {}): Promise<T | FetchResult<T>> {
    const baseOptions = this.mergeOptions(this.defaults, options);
    const method = (baseOptions.method ?? 'GET').toUpperCase();
    baseOptions.method = method;

    const retries = Math.max(0, Math.floor(baseOptions.retry ?? 0));
    const retryDelay = baseOptions.retryDelay;
    const retryOn = baseOptions.retryOn;

    let attempt = 0;

    const getDelay = (retryAttempt: number): number => {
      if (typeof retryDelay === 'function') {
        const value = retryDelay(retryAttempt);
        return Number.isFinite(value) ? Math.max(0, value) : 0;
      }

      if (typeof retryDelay === 'number') {
        if (retryDelay <= 0) return 0;
        const exponential = retryDelay * Math.pow(2, retryAttempt - 1);
        return exponential + Math.random() * Math.min(50, exponential * 0.1);
      }

      return defaultRetryDelay(retryAttempt);
    };

    const shouldRetry = (err: SafeFetchError): boolean => {
      // Обычная отмена не ретраится никогда. Таймаут помечен отдельно,
      // чтобы его можно было разрешить через retryOn.
      if (err.isAbort && !err.isTimeout) return false;

      if (retryOn) {
        return retryOn(err, err.response, method);
      }

      if (err.isAbort) return false;
      return isSafeMethod(method) && err.isRetryable;
    };

    const sleepBeforeRetry = async (delayMs: number): Promise<void> => {
      const signal = baseOptions.signal;

      if (signal?.aborted) throw toAbortError(signal.reason);
      if (delayMs <= 0) return;

      if (!signal) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        return;
      }

      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          cleanup();
          reject(toAbortError(signal.reason));
        };

        if (signal.aborted) {
          onAbort();
          return;
        }

        timer = setTimeout(() => {
          cleanup();
          resolve();
        }, delayMs);

        signal.addEventListener('abort', onAbort, { once: true });
      });

      if (signal.aborted) throw toAbortError(signal.reason);
    };

    while (true) {
      const mergedOptions = this.mergeOptions(this.defaults, options);
      mergedOptions.method = method;

      const ctx = new RequestContextImpl(url, mergedOptions);
      ctx.metadata.retryCount = attempt;

      const removeExternalAbort = this.bindExternalSignal(ctx, mergedOptions.signal);

      try {
        await this.pipeline.run(ctx);
        // Кэш/дедупликация могут вернуть ответ без ResponseMiddleware,
        // поэтому отмену проверяем ещё раз на публичной границе.
        throwIfAborted(ctx);
        if (ctx.error) throw ctx.error;
        return ctx.data as T;
      } catch (err) {
        if (!(err instanceof SafeFetchError)) throw err;
        if (attempt >= retries || !shouldRetry(err)) throw err;

        attempt++;
        await sleepBeforeRetry(getDelay(attempt));
        // продолжаем цикл – новая попытка с новым контекстом
      } finally {
        removeExternalAbort?.();
      }
    }
  }

  /**
   * Пробрасывает внешний AbortSignal в контекст запроса.
   * Возвращает функцию очистки слушателя для текущей попытки.
   */
  private bindExternalSignal(
    ctx: RequestContextImpl,
    externalSignal?: AbortSignal | null
  ): (() => void) | undefined {
    if (!externalSignal) return undefined;

    if (externalSignal.aborted) {
      throw toAbortError(externalSignal.reason, ctx.request);
    }

    const onAbort = () => {
      if (!ctx.controller.signal.aborted) {
        ctx.controller.abort(externalSignal.reason);
      }
    };

    externalSignal.addEventListener('abort', onAbort, { once: true });
    return () => externalSignal.removeEventListener('abort', onAbort);
  }

  use(...middlewares: Middleware[]): SafeFetchInstance {
    this.pipeline.insertAt(this.userInsertIndex, ...middlewares);
    this.userInsertIndex += middlewares.length;
    return this._instance;
  }

  prepend(...middlewares: Middleware[]): SafeFetchInstance {
    this.pipeline.prepend(...middlewares);
    this.userInsertIndex += middlewares.length;
    return this._instance;
  }

  plugin<T>(plugin: Plugin<T>, options?: T): SafeFetchInstance {
    plugin.setup(this._instance, options);
    return this._instance;
  }

  get: SafeFetchInstance['get'] = (url, options) =>
    this.request(url, { ...options, method: 'GET' });

  post: SafeFetchInstance['post'] = (url, body, options) =>
    this.request(url, { ...options, method: 'POST', body });

  put: SafeFetchInstance['put'] = (url, body, options) =>
    this.request(url, { ...options, method: 'PUT', body });

  patch: SafeFetchInstance['patch'] = (url, body, options) =>
    this.request(url, { ...options, method: 'PATCH', body });

  del: SafeFetchInstance['del'] = (url, options) =>
    this.request(url, { ...options, method: 'DELETE' });

  raw = (url: string, options?: Omit<FetchOptions, 'raw'>): Promise<Response> =>
    this.request<Response>(url, { ...options, raw: true, returnMeta: false }) as Promise<Response>;

  onRequest = (hook: OnRequestHook) => this.hooksManager.addRequestHook(hook);
  onResponse = (hook: OnResponseHook) => this.hooksManager.addResponseHook(hook);
  onError = (hook: OnErrorHook) => this.hooksManager.addErrorHook(hook);

  invalidate(
    patternOrOptions?: string | RegExp | ((key: string) => boolean) | { tags?: string[]; method?: string },
    options?: { tags?: string[]; method?: string }
  ): void {
    let pattern: string | RegExp | ((key: string) => boolean) | undefined;
    let opts: { tags?: string[]; method?: string } | undefined;

    if (typeof patternOrOptions === 'object' && !(patternOrOptions instanceof RegExp) && !(patternOrOptions instanceof Function)) {
      opts = patternOrOptions;
    } else {
      pattern = patternOrOptions as any;
      opts = options;
    }

    const { tags, method } = opts || {};
    const hasTags = opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'tags');

    // Явный `tags` (даже пустой) означает инвалидацию только по тегам.
    // Это не даёт `invalidate({ tags: [] })` неожиданно очистить весь кэш.
    if (hasTags) {
      if (tags && tags.length) {
        this.cache.invalidateByTags(tags);
      }
      return;
    }

    if (pattern !== undefined) {
      this.cache.invalidateByPattern(pattern, method);
      return;
    }

    // `invalidate({ method: 'GET' })` — очистка только выбранного метода.
    if (method) {
      this.cache.invalidateByPattern(() => true, method);
      return;
    }

    this.cache.clear();
  }

  revalidate = async (pattern?: string | RegExp | ((key: string) => boolean), options?: { tags?: string[]; method?: string }) => {
    const keysToRevalidate: string[] = [];
    const { tags, method } = options || {};
    const hasTags = options !== undefined && Object.prototype.hasOwnProperty.call(options, 'tags');

    if (hasTags) {
      if (tags && tags.length) {
        this.cache.forEach((key, entry) => {
          if (entry.tags.some(t => tags!.includes(t))) keysToRevalidate.push(key);
        });
      }
    } else if (pattern !== undefined) {
      this.cache.forEach((key) => {
        let match = false;
        if (typeof pattern === 'function') match = pattern(key);
        else if (pattern instanceof RegExp) match = pattern.test(key);
        else match = key.includes(pattern);

        if (!keyMatchesMethod(key, method)) match = false;

        if (match) keysToRevalidate.push(key);
      });
    } else {
      this.cache.forEach((key, entry) => {
        if (keyMatchesMethod(key, method)) keysToRevalidate.push(key);
      });
    }

    const promises = keysToRevalidate.map(async (key) => {
      const entry = this.cache.getEntry(key);
      if (!entry) return;

      this.cache.delete(key);
      try {
        await this.request(entry.originalUrl, {
          ...entry.originalOptions,
          force: true,
        });
      } catch {
        // ignore
      }
    });
    await Promise.allSettled(promises);
  };


  onCacheEvent = (event: 'invalidate' | 'set' | 'delete', listener: (key: string, entry?: any) => void) =>
    this.cache.on(event, listener);

  onTelemetry = (listener: (event: TelemetryEvent) => void) => this.telemetry.on(listener);

  hydrateCache = (data: Record<string, any>) => this.cache.hydrate(data);
  serializeCache = () => this.cache.serialize();

  createClient = <T extends Record<string, any>>(baseUrl?: string): T => {
    const client: any = {};
    const buildPath = (path: string) => (baseUrl ? `${baseUrl}${path.startsWith('/') ? path : `/${path}`}` : path);
    const methods: Array<'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'> = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

    const proxy = new Proxy(client, {
      get: (target, prop: string) => {
        if (target[prop]) return target[prop];
        for (const method of methods) {
          if (prop === method.toLowerCase()) {
            return (path: string, data?: any, opts?: FetchOptions) => {
              const options: FetchOptions = { ...opts, method };
              if (data && (method === 'POST' || method === 'PUT' || method === 'PATCH')) options.body = data;
              return this.request(buildPath(path), options);
            };
          }
        }
        if (typeof prop === 'string') {
          return new Proxy(() => { }, {
            get: (_, subProp: string) => {
              return (path?: string, data?: any, opts?: FetchOptions) => {
                const fullPath = `/${prop}${path ? `/${path}` : ''}`;
                return this.request(buildPath(fullPath), { ...opts, method: subProp.toUpperCase() as any, body: data });
              };
            },
          });
        }
        return undefined;
      },
    });
    return proxy as T;
  };


  setDefaults(defaults: Partial<FetchOptions>): SafeFetchInstance {
    // Глубокое слияние заголовков
    const newDefaults = { ...this.defaults, ...defaults };
    if (defaults.headers || this.defaults.headers) {
      newDefaults.headers = mergeHeaders(this.defaults.headers, defaults.headers);
    }
    this.defaults = newDefaults;

    if (defaults.maxCacheSize !== undefined) {
      this.cache.setMaxSize(defaults.maxCacheSize);
    }
    return this._instance;
  }

  private mergeOptions(defaults: Partial<FetchOptions>, options: FetchOptions): FetchOptions {
    const result: FetchOptions = { ...defaults, ...options };

    // 🔥 ДОБАВИТЬ ЭТУ СТРОКУ: Если передан маркер обхода полинга, вычищаем его из результата
    if (options.pollInterval === undefined || (options as any)._skipGlobalPoll) {
      delete result.pollInterval;
    }

    if (defaults.headers || options.headers) {
      result.headers = mergeHeaders(defaults.headers, options.headers);
    }

    return result;
  }
}

export function createSafeFetch(defaultOptions: Partial<FetchOptions> = {}): SafeFetchInstance {
  return new SafeFetch(defaultOptions)['_instance'];
}