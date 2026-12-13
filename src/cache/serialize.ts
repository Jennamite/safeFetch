import type { FetchOptions } from '../types';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Кодирует ArrayBuffer в base64 без зависимости от Buffer/btoa.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let output = '';

  for (let i = 0; i < bytes.length; i += 3) {
    const byte0 = bytes[i]!;
    const byte1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const byte2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (byte0 << 16) | (byte1 << 8) | byte2;

    output += BASE64_CHARS[(triple >> 18) & 0x3f]!;
    output += BASE64_CHARS[(triple >> 12) & 0x3f]!;
    output += i + 1 < bytes.length ? BASE64_CHARS[(triple >> 6) & 0x3f]! : '=';
    output += i + 2 < bytes.length ? BASE64_CHARS[triple & 0x3f]! : '=';
  }

  return output;
}

/**
 * Декодирует base64 в ArrayBuffer без зависимости от Buffer/atob.
 */
export function base64ToArrayBuffer(value: string): ArrayBuffer {
  const input = value.replace(/[^A-Za-z0-9+/=]/g, '');
  let length = input.length;

  while (length > 0 && input[length - 1] === '=') length--;

  const bytes = new Uint8Array(Math.floor((length * 6) / 8));
  let buffer = 0;
  let bits = 0;
  let index = 0;

  for (let i = 0; i < length; i++) {
    const code = input.charCodeAt(i);
    let sextet: number;

    if (code >= 65 && code <= 90) sextet = code - 65;
    else if (code >= 97 && code <= 122) sextet = code - 97 + 26;
    else if (code >= 48 && code <= 57) sextet = code - 48 + 52;
    else if (code === 43) sextet = 62; // +
    else if (code === 47) sextet = 63; // /
    else continue;

    buffer = (buffer << 6) | sextet;
    bits += 6;

    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (buffer >> bits) & 0xff;
      buffer &= (1 << bits) - 1;
    }
  }

  return bytes.buffer;
}

/**
 * Преобразует данные старого формата кэша (`data`) в сырое тело.
 */
export function legacyDataToArrayBuffer(data: unknown): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;

  if (ArrayBuffer.isView(data)) {
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength));
    return bytes.buffer;
  }

  const text = typeof data === 'string'
    ? data
    : data == null
      ? ''
      : JSON.stringify(data);

  return new TextEncoder().encode(text).buffer;
}

function headersToObject(headers: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function isSerializableBody(body: unknown): boolean {
  if (body == null) return true;
  if (typeof body === 'string') return true;
  if (typeof body === 'number' || typeof body === 'boolean') return true;
  if (Array.isArray(body)) return true;
  return Object.prototype.toString.call(body) === '[object Object]';
}

const ORIGINAL_OPTION_KEYS = [
  'method',
  'headers',
  'body',
  'query',
  'cache',
  'cacheTTL',
  'tags',
  'parse',
  'raw',
  'includeHeaders',
] as const;

/**
 * Оставляет только безопасные для сериализации/повторного запроса опции.
 * Убирает signal, context, fetch и функции.
 */
export function sanitizeOriginalOptions(options: FetchOptions = {}): FetchOptions {
  const result: FetchOptions = {};

  for (const key of ORIGINAL_OPTION_KEYS) {
    const value = options[key];

    if (value === undefined || typeof value === 'function') continue;

    if (key === 'headers') {
      result.headers = headersToObject(value as HeadersInit);
      continue;
    }

    if (key === 'body' && !isSerializableBody(value)) continue;

    (result as any)[key] = value;
  }

  return result;
}
