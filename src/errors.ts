export class SafeFetchError extends Error {
  public readonly status: number | undefined;
  public readonly statusText: string | undefined;
  public readonly response: Response | undefined;
  public readonly body: any;
  public readonly request: Request | undefined;
  public readonly isAbort: boolean;
  public readonly isTimeout: boolean;
  public readonly isRetryable: boolean;

  constructor(
    message: string,
    options: {
      // 🔥 Исправление: добавляем `| undefined` к свойствам аргумента
      status?: number | undefined;
      statusText?: string | undefined;
      response?: Response | undefined;
      body?: any; // any уже покрывает undefined
      request?: Request | undefined;
      isAbort?: boolean | undefined;
      isTimeout?: boolean | undefined;
      isRetryable?: boolean | undefined;
    } = {}
  ) {
    super(message);

    Object.setPrototypeOf(this, SafeFetchError.prototype);

    this.name = 'SafeFetchError';

    Object.defineProperty(this, 'message', {
      configurable: true,
      enumerable: true,
      value: message,
      writable: true
    });

    this.status = options.status;
    this.statusText = options.statusText;
    this.response = options.response;
    this.body = options.body;
    this.request = options.request;
    
    this.isAbort = options.isAbort ?? false;
    this.isTimeout = options.isTimeout ?? false;
    this.isRetryable = options.isRetryable ?? false;

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }
}

/**
 * Проверяет, что значение является SafeFetchError (включая копии из другого realm).
 */
export function isSafeFetchError(error: unknown): error is SafeFetchError {
  return error instanceof SafeFetchError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as any).name === 'SafeFetchError' &&
      typeof (error as any).message === 'string');
}

export interface ToSafeFetchErrorOptions {
  request?: Request | undefined;
  isAbort?: boolean;
  isRetryable?: boolean;
}

/**
 * Приводит произвольную ошибку к SafeFetchError.
 * Уже готовые SafeFetchError возвращаются без изменений.
 */
export function toSafeFetchError(
  error: unknown,
  options: ToSafeFetchErrorOptions = {}
): SafeFetchError {
  if (isSafeFetchError(error)) return error;

  const candidate = error as any;
  const isAbort = options.isAbort ?? (
    candidate?.name === 'AbortError' ||
    (typeof DOMException !== 'undefined' &&
      candidate instanceof DOMException &&
      candidate.name === 'AbortError')
  );

  const message = typeof candidate?.message === 'string' && candidate.message
    ? candidate.message
    : typeof error === 'string' && error
      ? error
      : 'Unknown error';

  return new SafeFetchError(message, {
    request: options.request,
    isAbort,
    isRetryable: options.isRetryable ?? false,
  });
}
