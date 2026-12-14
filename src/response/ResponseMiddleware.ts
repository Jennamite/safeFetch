import type { Middleware } from '../types';
import { isSafeFetchError } from '../errors';
import { finalizeResponse } from '../core/finalize';

export function responseMiddleware(): Middleware {
  return async (ctx, next) => {
    try {
      await next();

      // Нижние слои могли зафиксировать ошибку, не пробрасывая её.
      if (ctx.error) return;

      await finalizeResponse(ctx);
    } catch (err) {
      if (isSafeFetchError(err)) {
        ctx.error = err;
      }
      throw err;
    }
  };
}
