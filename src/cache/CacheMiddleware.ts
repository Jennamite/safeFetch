import type { Middleware } from '../types';
import type { SafeFetch } from '../core/SafeFetch';
import type { CacheEntry } from './MemoryCache';
import { MemoryCache } from './MemoryCache';
import { buildCacheKey } from '../utils/keyBuilder';
import { isSafeMethod } from '../utils/helpers';
import { throwIfAborted } from '../utils/abort';

function createCachedResponse(entry: CacheEntry): Response {
  // 204/205/304 не могут иметь тело по спецификации Fetch.
  const nullBodyStatus = entry.status === 204 || entry.status === 205 || entry.status === 304;

  return new Response(nullBodyStatus ? null : entry.body.slice(0), {
    status: entry.status,
    statusText: entry.statusText,
    headers: new Headers(entry.headers),
  });
}

export function cacheMiddleware(cache: MemoryCache, instance: SafeFetch): Middleware {
  return async (ctx, next) => {
    // Учитываем глобальные дефолтные настройки инстанса
    const cacheMode = ctx.options.cache ?? instance.defaults.cache;
    const cacheTTL = ctx.options.cacheTTL ?? instance.defaults.cacheTTL ?? 5 * 60 * 1000;
    const force = ctx.options.force ?? false;
    const staleWhileRevalidate = ctx.options.staleWhileRevalidate ?? false;

    const {
      method,
      query,
      body,
      tags = [],
      includeHeaders: requestIncludeHeaders,
    } = ctx.options;

    // Кэшируем только безопасные методы (GET/HEAD) и только при режиме 'memory'
    if (!isSafeMethod(method) || cacheMode !== 'memory') {
      await next();
      return;
    }

    const includeHeaders = requestIncludeHeaders ?? instance.defaults.includeHeaders;

    // Строим ключ строго на основе сетевых параметров
    const key = buildCacheKey({
      url: ctx.url,
      method: method!,
      query,
      body,
      headers: ctx.options.headers,
      includeHeaders,
    });

    // SWR: проверяем наличие устаревшего кэша
    if (staleWhileRevalidate && !force) {
      const staleEntry = cache.get(key, true);
      if (staleEntry) {
        const refreshKey = `refresh:${key}`;
        if (!instance.refreshPending.has(refreshKey)) {
          const { pollInterval, ...refreshOptions } = ctx.options;

          const refreshController = new AbortController();
          const onAbort = () => refreshController.abort(ctx.controller.signal.reason);
          ctx.controller.signal.addEventListener('abort', onAbort, { once: true });

          const refreshPromise = (async () => {
            try {
              await instance.request(ctx.url, {
                ...refreshOptions,
                force: true,
                staleWhileRevalidate: false,
                signal: refreshController.signal,
              });
            } catch {
              // игнорируем фоновые ошибки
            } finally {
              instance.refreshPending.delete(refreshKey);
              ctx.controller.signal.removeEventListener('abort', onAbort);
            }
          })();
          instance.refreshPending.set(refreshKey, refreshPromise);
        }

        ctx.data = undefined;
        ctx.response = createCachedResponse(staleEntry);
        ctx.metadata.cacheHit = true;
        ctx.metadata.stale = true;
        throwIfAborted(ctx);
        return;
      }
    }

    // Обычное чтение кэша
    if (!force) {
      const cached = cache.get(key);
      if (cached) {
        ctx.data = undefined;
        ctx.response = createCachedResponse(cached);
        ctx.metadata.cacheHit = true;
        throwIfAborted(ctx);
        return;
      }
    }

    // Нет кэша или force: выполняем запрос
    await next();

    // Сохраняем сырой успешный ответ. Финализация (parse/raw/returnMeta)
    // происходит выше кэша, поэтому запись не зависит от опций запроса.
    if (!ctx.error && ctx.response) {
      const status = ctx.response.status;

      if (status >= 200 && status < 300) {
        try {
          const cachedBody = await ctx.response.clone().arrayBuffer();

          cache.set(key, {
            body: cachedBody,
            headers: ctx.response.headers,
            status,
            statusText: ctx.response.statusText,
            ttl: cacheTTL,
            tags,
            originalUrl: ctx.url,
            originalOptions: ctx.options,
          });
        } catch {
          // Не превращаем успешный ответ в ошибку из-за проблем кэширования.
        }
      }
    }
  };
}

export function mutationInvalidationMiddleware(cache: MemoryCache): Middleware {
  return async (ctx, next) => {
    await next();
    const { method, tags } = ctx.options;
    const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    if (isMutation && tags && tags.length) {
      cache.invalidateByTags(tags);
    }
  };
}
