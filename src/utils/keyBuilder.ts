import { stableStringify, filterUndefinedDeep } from './helpers';

export interface BuildKeyOptions {
  url: string;
  method: string;
  query?: Record<string, any> | undefined;
  body?: any;
  headers?: HeadersInit | undefined;
  includeHeaders?: readonly string[] | undefined;
}

// Используем единый безопасный разделитель для всей библиотеки
export const CACHE_KEY_SEP = '\x00';

/**
 * Заголовки, которые по умолчанию участвуют в ключе кэша и дедупликации.
 *
 * Без этого два пользователя с разными токенами могли получить один и тот же
 * закэшированный ответ. Явный `includeHeaders: []` отключает эту привязку.
 */
export const DEFAULT_INCLUDE_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'accept-language',
] as const;

const RELATIVE_URL_BASE = 'http://safe-fetch.local';

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};

  const obj: Record<string, string> = {};

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      obj[key.toLowerCase()] = value;
    });
    return obj;
  }

  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (key) {
        obj[key.toLowerCase()] = value;
      }
    }
    return obj;
  }

  // 🔥 ИСПРАВЛЕНИЕ: Безопасный перебор без зацепа свойств прототипа (for...in)
  if (typeof headers === 'object' && headers !== null) {
    const entries = Object.entries(headers);
    for (const [key, value] of entries) {
      obj[key.toLowerCase()] = String(value);
    }
  }

  return obj;
}

/**
 * Приводит URL к каноническому виду:
 * - добавляет query-параметры из опций;
 * - сортирует параметры, чтобы порядок не влиял на ключ;
 * - отбрасывает hash;
 * - для относительных URL оставляет только pathname + search.
 */
export function canonicalizeUrl(url: string, query?: Record<string, any>): string {
  const hasProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
  const isProtocolRelative = url.startsWith('//');

  try {
    const parsed = new URL(
      isProtocolRelative ? `https:${url}` : url,
      hasProtocol || isProtocolRelative ? undefined : RELATIVE_URL_BASE
    );

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) {
          parsed.searchParams.set(key, String(value));
        }
      }
    }

    // Стабильный порядок параметров: `/x?b=2&a=1` и `/x?a=1&b=2` — один ресурс.
    parsed.searchParams.sort();

    if (hasProtocol) return parsed.toString();
    if (isProtocolRelative) return `//${parsed.host}${parsed.pathname}${parsed.search}`;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    // На случай нестандартного URL оставляем строку как есть.
    return url;
  }
}

export function buildCacheKey(options: BuildKeyOptions): string {
  const {
    url,
    method,
    query,
    body,
    headers,
    includeHeaders = DEFAULT_INCLUDE_HEADERS,
  } = options;

  const canonicalUrl = canonicalizeUrl(url, query);

  let bodyString = '';
  if (body != null) {
    if (typeof body === 'string') bodyString = body;
    else if (body instanceof FormData) bodyString = 'formdata';
    else if (body instanceof Blob) bodyString = `blob:${body.size}`;
    else if (body instanceof URLSearchParams) bodyString = body.toString();
    else if (typeof body === 'object') {
      bodyString = stableStringify(filterUndefinedDeep(body));
    }
  }

  let headerString = '';
  if (includeHeaders.length > 0) {
    const headerObj = normalizeHeaders(headers);
    const relevant: Record<string, string> = {};

    for (const name of includeHeaders) {
      const lower = name.toLowerCase();
      if (headerObj[lower] !== undefined) {
        relevant[lower] = headerObj[lower];
      }
    }

    headerString = stableStringify(relevant);
  }

  return [
    method.toUpperCase(),
    canonicalUrl,
    bodyString,
    headerString,
  ].join(CACHE_KEY_SEP);
}

/**
 * Проверяет, что ключ принадлежит указанному HTTP-методу.
 * Публично используется инвалидацией, чтобы не дублировать формат ключа.
 */
export function keyMatchesMethod(key: string, method?: string): boolean {
  if (!method) return true;
  return key.startsWith(`${method.toUpperCase()}${CACHE_KEY_SEP}`);
}

export function parseCacheKey(key: string): { method: string; url: string } {
  // 🔥 ИСПРАВЛЕНИЕ: Используем экспортируемую константу CACHE_KEY_SEP
  const parts = key.split(CACHE_KEY_SEP, 2);
  if (parts.length < 2) {
    throw new Error(`Invalid cache key: ${key}`);
  }
  const method = parts[0]!;
  const url = parts[1]!;
  return { method, url };
}
