import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError } from '../../src/index';

const BASE_URL = 'https://api.example.com';

function jsonResponse(data: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(data), {
    status,
    statusText,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('response finalization', () => {
  let originalFetch: typeof fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('parses JSON by default', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1 }));

    const api = createSafeFetch({ baseUrl: BASE_URL });

    await expect(api.get('/items/1')).resolves.toEqual({ id: 1 });
  });

  it('builds a FetchResult envelope for returnMeta', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1 }, 201, 'Created'));

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const result = await api.get('/items/1', {
      returnMeta: true,
      requestId: 'req-42',
    });

    expect(result).toMatchObject({
      data: { id: 1 },
      requestId: 'req-42',
      status: 201,
      statusText: 'Created',
    });
    expect(result.headers.get('content-type')).toContain('application/json');
  });

  it('honors parse: text', async () => {
    mockFetch.mockResolvedValueOnce(new Response('plain body', { status: 200 }));

    const api = createSafeFetch({ baseUrl: BASE_URL });

    await expect(api.get('/text', { parse: 'text' })).resolves.toBe('plain body');
  });

  it('honors parse: arrayBuffer', async () => {
    mockFetch.mockResolvedValueOnce(new Response('abc', { status: 200 }));

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const result = await api.get<ArrayBuffer>('/bytes', { parse: 'arrayBuffer' });

    expect(result).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(result)).toBe('abc');
  });

  it('honors a custom parse function', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ value: 7 }));

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const parse = vi.fn(async (response: Response) => {
      const data = await response.json();
      return data.value * 2;
    });

    await expect(api.get('/custom', { parse })).resolves.toBe(14);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0]?.[0]).toBeInstanceOf(Response);
  });

  it('returns a raw Response without parsing or status validation', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('not found', { status: 404, statusText: 'Not Found' })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const response = await api.get<Response>('/raw', { raw: true });

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('not found');
  });

  it('exposes api.raw as a shortcut', async () => {
    mockFetch.mockResolvedValueOnce(new Response('raw body', { status: 200 }));

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const response = await api.raw('/raw');

    expect(response).toBeInstanceOf(Response);
    await expect(response.text()).resolves.toBe('raw body');
  });

  it('extracts a backend message and body from a JSON error', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ message: 'Validation failed', code: 'INVALID' }, 422, 'Unprocessable Entity')
    );

    const api = createSafeFetch({ baseUrl: BASE_URL });

    await expect(api.get('/invalid')).rejects.toMatchObject({
      status: 422,
      statusText: 'Unprocessable Entity',
      message: 'Validation failed',
      body: { message: 'Validation failed', code: 'INVALID' },
      isRetryable: false,
    });
  });

  it('marks 5xx errors as retryable', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('Server exploded', { status: 503, statusText: 'Service Unavailable' })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 0 });

    await expect(api.get('/down')).rejects.toMatchObject({
      status: 503,
      isRetryable: true,
      body: 'Server exploded',
    });
  });

  it('keeps the default message for an empty error body', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(null, { status: 404, statusText: 'Not Found' })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 0 });

    await expect(api.get('/missing')).rejects.toMatchObject({
      status: 404,
      message: 'HTTP 404: Not Found',
      body: '',
    });
  });

  it('allows 404 through a custom validateStatus', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ fallback: true }, 404, 'Not Found'));

    const api = createSafeFetch({
      baseUrl: BASE_URL,
      validateStatus: status => status < 500,
    });

    await expect(api.get('/fallback')).resolves.toEqual({ fallback: true });
  });

  it('wraps parse failures in SafeFetchError', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('not json', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const promise = api.get('/broken', { parse: 'json' });

    await expect(promise).rejects.toMatchObject({
      message: 'Failed to parse response body',
      isRetryable: false,
    });
    await expect(promise).rejects.toBeInstanceOf(SafeFetchError);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not re-parse data already prepared below', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('not json', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL });
    api.use(async (ctx, next) => {
      ctx.data = { prepared: true };
      await next();
    });

    await expect(api.get('/prepared', { parse: 'json' })).resolves.toEqual({ prepared: true });
  });
});
