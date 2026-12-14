import type { Middleware, FetchOptions } from '../types';
import type { SafeFetch } from '../core/SafeFetch';

export function pollingMiddleware(instance: SafeFetch): Middleware {
  return async (ctx, next) => {
    // Берем pollInterval с учетом дефолтных настроек инстанса
    const pollInterval = ctx.options.pollInterval ?? instance.defaults.pollInterval;
    const onPoll = ctx.options.onPoll;

    if (!pollInterval || pollInterval <= 0) {
      await next();
      return;
    }

    // Без подписчика polling превращался в бесконечную сеть после resolve.
    if (!onPoll) {
      console.warn('[safeFetch] pollInterval is ignored without an onPoll callback');
      await next();
      return;
    }

    // Выполняем самый первый (базовый) запрос
    await next();

    // Если первый запрос упал с ошибкой, полинг не запускаем
    if (ctx.error) return;

    const externalSignal = ctx.options.signal;
    let stopped = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      delete ctx.metadata.pollTimer;
    };

    const removeListeners = () => {
      ctx.controller.signal.removeEventListener('abort', onAbort);
      externalSignal?.removeEventListener('abort', onAbort);
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimer();
      removeListeners();
    };

    const onAbort = () => stop();

    const isAborted = () =>
      stopped || ctx.controller.signal.aborted || externalSignal?.aborted === true;

    const schedule = () => {
      if (isAborted()) return;

      timeoutId = setTimeout(poll, pollInterval);
      ctx.metadata.pollTimer = timeoutId;
    };

    const poll = async () => {
      timeoutId = null;
      if (isAborted()) return;

      try {
        const { pollInterval: _poll, onPoll: _onPoll, ...optionsWithoutPoll } = ctx.options;

        const pollOptions: FetchOptions = { ...optionsWithoutPoll };
        // Маркер обхода глобальных настроек, чтобы дочерний запрос не включил polling снова.
        if (instance.defaults.pollInterval) {
          (pollOptions as any)._skipGlobalPoll = true;
        }
        if (externalSignal) {
          pollOptions.signal = externalSignal;
        }

        const result = await instance.request(ctx.url, pollOptions);

        // Не обновляем ctx.data после resolve: данные отдаём подписчику.
        if (!isAborted()) {
          await onPoll(result, ctx);
        }
      } catch {
        /* Игнорируем фоновые ошибки сети и ошибки callback, polling продолжается */
      } finally {
        schedule();
      }
    };

    ctx.controller.signal.addEventListener('abort', onAbort, { once: true });
    externalSignal?.addEventListener('abort', onAbort, { once: true });

    schedule();
  };
}
