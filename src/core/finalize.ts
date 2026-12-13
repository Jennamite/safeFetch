import type { FetchOptions, RequestContext } from '../types';
import { SafeFetchError } from '../errors';
import { throwIfAborted } from '../utils/abort';

export interface ParsedErrorBody {
  message: string;
  body: any;
}

/**
 * Извлекает человекочитаемое сообщение и тело из неуспешного Response.
 * Единая реализация для FetchMiddleware и finalizeResponse, чтобы не
 * дублировать эвристики разбора ошибок.
 */
export async function parseErrorBody(response: Response): Promise<ParsedErrorBody> {
  let errorBody = '';
  let parsedBody: any = '';
  let errorMessage = `HTTP ${response.status}: ${response.statusText || 'Bad Request'}`;

  try {
    const cloned = response.clone();
    errorBody = await cloned.text();
    parsedBody = errorBody;

    if (errorBody) {
      try {
        const parsed = JSON.parse(errorBody);
        if (parsed) {
          parsedBody = parsed;

          // Массив ошибок (валидация форм) — берём сообщение первого элемента.
          if (Array.isArray(parsed) && parsed.length > 0) {
            const firstErr = parsed[0];
            const message = firstErr?.message || firstErr?.error;
            if (message) errorMessage = String(message);
          } else if (typeof parsed === 'object') {
            const nestedError = parsed.error;
            const possibleMessage =
              parsed.message ||
              (typeof nestedError === 'object' && nestedError !== null ? nestedError.message : null) ||
              parsed.detail ||              // Python/FastAPI
              parsed.error_description ||   // OAuth2
              (typeof parsed.error === 'string' ? parsed.error : null) ||
              parsed.err;                   // Go

            if (possibleMessage) {
              errorMessage = Array.isArray(possibleMessage)
                ? String(possibleMessage[0])
                : String(possibleMessage);
            }
          }
        }
      } catch {
        // Тело не JSON (plain text) — сообщение остаётся дефолтным,
        // оригинальный текст доступен через error.body.
      }
    }
  } catch {
    parsedBody = 'Unable to read error response body';
  }

  return { message: errorMessage, body: parsedBody };
}

/**
 * Создаёт SafeFetchError для ответа, не прошедшего validateStatus.
 */
export async function createHttpError(
  response: Response,
  request?: Request
): Promise<SafeFetchError> {
  const { message, body } = await parseErrorBody(response);

  return new SafeFetchError(message, {
    status: response.status,
    statusText: response.statusText || 'Bad Request',
    response,
    body,
    request,
    isRetryable: response.status >= 500,
  });
}

export async function parseBody(
  response: Response,
  parse: FetchOptions['parse']
): Promise<any> {
  if (parse === 'json') return await response.json();
  if (parse === 'text') return await response.text();
  if (parse === 'blob') return await response.blob();
  if (parse === 'arrayBuffer') return await response.arrayBuffer();
  if (typeof parse === 'function') return await parse(response);

  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    try {
      return await response.json();
    } catch {
      return await response.text();
    }
  }

  if (contentType.includes('text/')) return await response.text();

  if (
    contentType.includes('application/octet-stream') ||
    contentType.startsWith('image/') ||
    contentType.startsWith('video/') ||
    contentType.startsWith('audio/')
  ) {
    return await response.blob();
  }

  const text = await response.text();

  if (!text) return '';

  if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return text;
}

/**
 * Превращает сырой Response в публичный результат запроса.
 *
 * Должен вызываться выше кэша/дедупликации/батчинга, чтобы те хранили
 * и передавали сырой ответ, а не зависящий от опций `ctx.data`.
 */
export async function finalizeResponse(ctx: RequestContext): Promise<void> {
  if (ctx.options.raw) {
    ctx.data = ctx.response;
    return;
  }

  const response = ctx.response;

  if (!response) {
    throw new SafeFetchError('No response received', {
      request: ctx.request,
    });
  }

  throwIfAborted(ctx);

  const validateStatus =
    ctx.options.validateStatus ?? ((status: number) => status >= 200 && status < 300);

  if (!validateStatus(response.status)) {
    throw await createHttpError(response, ctx.request);
  }

  if (ctx.data === undefined) {
    try {
      ctx.data = await parseBody(response, ctx.options.parse);
    } catch {
      throw new SafeFetchError('Failed to parse response body', {
        status: response.status,
        statusText: response.statusText || undefined,
        response,
        request: ctx.request,
        isRetryable: false,
      });
    }
  }

  if (ctx.options.returnMeta && ctx.data !== undefined) {
    ctx.data = {
      data: ctx.data,
      requestId: ctx.metadata.requestId,
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    };
  }
}
