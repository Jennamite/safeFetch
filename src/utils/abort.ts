import { SafeFetchError } from '../errors';
import type { RequestContext } from '../types';

/**
 * Приводит причину отмены (DOMException, SafeFetchError, строку, symbol)
 * к единому SafeFetchError с флагом isAbort.
 */
export function toAbortError(reason: unknown, request?: Request): SafeFetchError {
  if (reason instanceof SafeFetchError) return reason;

  let message = 'Request aborted';

  if (typeof reason === 'string' && reason) {
    message = reason;
  } else if (
    reason &&
    typeof reason === 'object' &&
    typeof (reason as { message?: unknown }).message === 'string' &&
    (reason as { message: string }).message
  ) {
    message = (reason as { message: string }).message;
  }

  return new SafeFetchError(message, {
    isAbort: true,
    request,
  });
}

/**
 * Бросает SafeFetchError, если контекст уже отменён.
 * Нужен после pipeline, чтобы отмена не терялась на cache/dedupe hit.
 */
export function throwIfAborted(ctx: RequestContext): void {
  if (ctx.controller.signal.aborted) {
    throw toAbortError(ctx.controller.signal.reason, ctx.request);
  }
}
