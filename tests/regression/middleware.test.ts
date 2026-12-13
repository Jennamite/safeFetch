import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError } from '../../src/index';

const BASE_URL = 'https://api.example.com';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('user middleware placement', () => {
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

  it('runs before transport and can add request headers', async () => {
    let responseWasUndefinedBeforeNext: boolean | undefined;

    mockFetch.mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('X-Test')).toBe('1');
      return jsonResponse({ ok: true });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    api.use(async (ctx, next) => {
      responseWasUndefinedBeforeNext = ctx.response === undefined;
      const headers = new Headers(ctx.options.headers);
      headers.set('X-Test', '1');
      ctx.options.headers = headers;
      await next();
    });

    await expect(api.get('/test')).resolves.toEqual({ ok: true });

    expect(responseWasUndefinedBeforeNext).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('runs on cache hits', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ cached: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    let calls = 0;

    api.use(async (_ctx, next) => {
      calls++;
      await next();
    });

    await api.get('/cached');
    await api.get('/cached');

    expect(calls).toBe(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('can catch transport errors thrown by the rest of the pipeline', async () => {
    mockFetch.mockRejectedValueOnce(new Error('network down'));

    const api = createSafeFetch({ baseUrl: BASE_URL });
    let caught: unknown;

    api.use(async (_ctx, next) => {
      try {
        await next();
      } catch (err) {
        caught = err;
        throw err;
      }
    });

    await expect(api.get('/error')).rejects.toBeInstanceOf(SafeFetchError);
    expect(caught).toBeInstanceOf(SafeFetchError);
  });
});
