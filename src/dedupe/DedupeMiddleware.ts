import type { Middleware, RequestContext } from '../types';
import { DedupeManager } from './DedupeManager';
import { buildCacheKey } from '../utils/keyBuilder';
import { isSafeMethod } from '../utils/helpers';
import { abortedPromise } from '../utils/signals';
import { toAbortError } from '../utils/abort';
import { SafeFetchError } from '../errors';

export function dedupeMiddleware(manager: DedupeManager): Middleware {
  return async (ctx: RequestContext, next) => {
    const { method, dedupe = true, force = false, query, body, includeHeaders } = ctx.options;

    if (!isSafeMethod(method) || !dedupe || force) {
      await next();
      return;
    }

    // 🔥 ИСПРАВЛЕНИЕ: Безопасное формирование объекта для exactOptionalPropertyTypes
    const buildOptions: any = {
      url: ctx.url,
      method: method!,
      includeHeaders,
    };
    if (query !== undefined) buildOptions.query = filterUndefined(query);
    if (body !== undefined) buildOptions.body = body;
    if (ctx.options.headers !== undefined) buildOptions.headers = ctx.options.headers;

    const key = buildCacheKey(buildOptions);

    const existing = manager.get(key);
    if (existing) {
      // Follower должен уметь отмениться, не дожидаясь лидера.
      const abort = abortedPromise(ctx.controller.signal);

      try {
        // Ожидаем выполнение оригинального запроса
        const result = await Promise.race([existing, abort.promise]);
        // Каждый follower финализируется отдельно: response выше dedupe
        // применит свои parse/raw/returnMeta к собственной копии ответа.
        ctx.response = result.response?.clone();
        ctx.data = result.data;
        ctx.metadata.dedupeHit = true;
        return;
      } catch (err) {
        let error = err;

        // Причина отмены может быть DOMException/symbol — приводим к SafeFetchError.
        if (!(error instanceof SafeFetchError) && ctx.controller.signal.aborted) {
          error = toAbortError(ctx.controller.signal.reason, ctx.request);
        }

        // Если оригинальный запрос упал, фиксируем ошибку в контексте,
        // чтобы отработали хуки onError, и пробрасываем выше.
        if (error instanceof SafeFetchError || (error && (error as any).name === 'SafeFetchError')) {
          ctx.error = error as any;
        }
        throw error;
      } finally {
        abort.cleanup();
      }
    }

    // Создаем промис для дедупликации текущего запроса.
    // Клон делаем до того, как внешний response-middleware прочитает тело лидера.
    const promise = (async () => {
      await next();
      return {
        data: ctx.data,
        response: ctx.response?.clone(),
      };
    })();

    manager.set(key, promise);

    try {
      await promise;
    } finally {
      // Гарантированно очищаем менеджер, как только первый запрос завершился (успешно или с ошибкой)
      manager.delete(key);
    }
  };
}

function filterUndefined(obj: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(obj).filter(([_, v]) => v !== undefined));
}
