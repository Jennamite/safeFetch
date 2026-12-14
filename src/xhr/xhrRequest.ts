import { SafeFetchError } from '../errors';
import type { FetchOptions } from '../types';

interface XHRRequestOptions {
  url: string;
  method: string;
  options: FetchOptions;
  requestId: string;
  signal?: AbortSignal;
  onDownloadProgress?: (progress: number) => void;
  onUploadProgress?: (progress: number) => void;
  credentials?: RequestCredentials;
}

export interface XHRRawResult {
  body: ArrayBuffer;
  headers: Headers;
  status: number;
  statusText: string;
}

function toArrayBuffer(value: any): ArrayBuffer {
  if (value == null) return new ArrayBuffer(0);

  // `instanceof` не работает для ArrayBuffer из другого realm (jsdom/iframe),
  // поэтому проверяем по внутреннему тегу.
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]' || ArrayBuffer.isView(value)) {
    const source = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value as ArrayBuffer);
    const copy = new Uint8Array(source.byteLength);
    copy.set(source);
    return copy.buffer;
  }

  if (typeof value === 'string') {
    return new TextEncoder().encode(value).buffer;
  }

  return new ArrayBuffer(0);
}

/**
 * Выполняет XHR-запрос и возвращает только сырые данные ответа.
 *
 * Парсинг тела, `returnMeta` и проверка статуса выполняются общим
 * finalizer'ом выше по pipeline — так же, как для fetch.
 */
export function xhrRequest({
  url,
  method,
  options,
  requestId,
  signal,
  onDownloadProgress,
  onUploadProgress,
  credentials,
}: XHRRequestOptions): Promise<XHRRawResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    // Всегда получаем сырое тело: парсинг делает finalizer.
    xhr.responseType = 'arraybuffer';

    xhr.open(method, url, true);

    if (credentials === 'include' || credentials === 'same-origin') {
      xhr.withCredentials = true;
    } else {
      xhr.withCredentials = false;
    }

    const headers = new Headers(options.headers);
    headers.set('X-Request-Id', requestId);
    headers.forEach((value, key) => xhr.setRequestHeader(key, value));

    // Таймаут не выставляем: за него отвечает TimeoutMiddleware + abort,
    // чтобы не было двух конкурирующих таймеров.

    let onAbort: (() => void) | null = null;

    const cleanupSignalListener = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    if (signal) {
      if (signal.aborted) {
        reject(new SafeFetchError('Request cancelled', { isAbort: true }));
        return;
      }

      onAbort = () => {
        try { xhr.abort(); } catch { /* ignore */ }
        cleanupSignalListener();
        reject(new SafeFetchError('Request cancelled', { isAbort: true }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (onDownloadProgress) {
      xhr.addEventListener('progress', (e) => {
        if (e.lengthComputable) onDownloadProgress(e.loaded / e.total);
      });
    }

    if (onUploadProgress && xhr.upload) {
      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) onUploadProgress(e.loaded / e.total);
      });
    }

    xhr.onload = () => {
      cleanupSignalListener();

      const responseHeaders = new Headers();
      const allHeaders = xhr.getAllResponseHeaders();
      if (allHeaders) {
        allHeaders.trim().split(/[\r\n]+/).forEach(line => {
          const separatorIndex = line.indexOf(':');
          if (separatorIndex !== -1) {
            const key = line.substring(0, separatorIndex).trim();
            const value = line.substring(separatorIndex + 1).trim();
            if (key) responseHeaders.set(key, value);
          }
        });
      }

      resolve({
        body: toArrayBuffer(xhr.response),
        headers: responseHeaders,
        status: xhr.status,
        statusText: xhr.statusText,
      });
    };

    xhr.onerror = () => {
      cleanupSignalListener();
      reject(new SafeFetchError('Network Error', { isRetryable: true }));
    };

    xhr.onabort = () => {
      cleanupSignalListener();
      reject(new SafeFetchError('Request cancelled', { isAbort: true }));
    };

    let requestBody: XMLHttpRequestBodyInit | Document | null | undefined = undefined;
    const body = options.body;
    if (body !== null && body !== undefined) {
      if (body instanceof ReadableStream) {
        cleanupSignalListener();
        reject(new SafeFetchError('ReadableStream body is not supported in XHR'));
        return;
      }
      requestBody = body as any;
    }

    xhr.send(requestBody);
  });
}
