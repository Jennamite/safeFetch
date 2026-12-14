import type { SafeFetchInstance, FetchOptions, RequestMethod } from '../types';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/**
 * Свойства, которые Proxy не должен превращать в сегменты пути:
 * `then` ломает await, остальные — служебные для JS и инструментов.
 */
const RESERVED_PROPS = new Set(['then', 'constructor', 'prototype', 'inspect']);

function joinUrl(baseUrl: string | undefined, path: string): string {
  if (!baseUrl) return path;

  const base = baseUrl.replace(/\/+$/, '');

  if (!path) return base || '/';

  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * Собирает путь из накопленных сегментов и необязательного хвоста.
 * Для корневого клиента basePath пустой, поэтому `/users` не превращается в `//users`.
 */
function buildPath(parts: string[], tail?: string): string {
  const basePath = parts.length
    ? '/' + parts.map(segment => encodeURIComponent(segment)).join('/')
    : '';
  const suffix = tail ? (tail.startsWith('/') ? tail : `/${tail}`) : '';

  return `${basePath}${suffix}`;
}

/**
 * Создаёт рекурсивный REST-клиент поверх экземпляра safeFetch.
 *
 * ```ts
 * const client = createClient<MyApi>(api, 'https://api.example.com');
 * await client.api.v1.users.get();
 * ```
 */
export function createClient<T extends Record<string, any>>(
  instance: SafeFetchInstance,
  baseUrl?: string
): T {
  const createSubProxy = (parts: string[]): any => {
    // Функция-заглушка делает прокси вызываемым (callable)
    const targetFn = () => { };

    return new Proxy(targetFn, {
      get(_, prop: string | symbol) {
        if (typeof prop === 'symbol' || RESERVED_PROPS.has(prop)) {
          return undefined;
        }

        const lowerProp = prop.toLowerCase();

        if ((HTTP_METHODS as readonly string[]).includes(lowerProp)) {
          const method = prop.toUpperCase() as RequestMethod;

          return (path?: string, data?: any, options?: Omit<FetchOptions, 'method' | 'body'>) => {
            const fullPath = buildPath(parts, path);
            const fetchOptions: FetchOptions = {
              ...options,
              method,
            };

            if (data !== undefined && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
              fetchOptions.body = data;
            }

            return instance(joinUrl(baseUrl, fullPath), fetchOptions);
          };
        }

        // Не HTTP-метод — это следующий сегмент пути API.
        return createSubProxy([...parts, prop]);
      }
    });
  };

  return createSubProxy([]) as T;
}
