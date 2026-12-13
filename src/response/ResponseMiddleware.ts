import type { Middleware } from '../types';
import { SafeFetchError } from '../errors';
import { finalizeResponse } from '../core/finalize';

export function responseMiddleware(): Middleware {
  return async (ctx, next) => {
    try {
      await next();
    } catch (err) {
      if (err instanceof SafeFetchError || (err && (err as any).name === 'SafeFetchError')) {
        ctx.error = err as any;
      }
      throw err;
    }

    // Нижние слои могли зафиксировать ошибку, не пробрасывая её.
    if (ctx.error) return;

    await finalizeResponse(ctx);
  };
}
