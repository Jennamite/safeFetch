import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/index';

const BASE_URL = 'https://api.example.com';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function serverError(): Response {
  return new Response('Server Error', { status: 500 });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('retry', () => {
  let originalFetch: typeof fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('honors retry from createSafeFetch defaults', async () => {
    mockFetch
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 2, retryDelay: 0 });

    await expect(api.get('/flaky')).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('uses the default exponential delay when retryDelay is not set', async () => {
    vi.useFakeTimers();

    mockFetch
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 2 });
    const promise = api.get('/default-delay');

    await vi.advanceTimersByTimeAsync(5000);

    await expect(promise).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry when retry is 0', async () => {
    mockFetch.mockResolvedValue(serverError());

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 0 });

    await expect(api.get('/no-retry')).rejects.toMatchObject({ status: 500 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('allows per-request retry override', async () => {
    mockFetch
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 0 });

    await expect(api.get('/override', { retry: 1, retryDelay: 0 })).resolves.toEqual({ ok: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry 4xx responses', async () => {
    mockFetch.mockResolvedValue(new Response('Not Found', { status: 404 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 2, retryDelay: 0 });

    await expect(api.get('/missing')).rejects.toMatchObject({ status: 404 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('calls retryOn for POST and can retry an unsafe method', async () => {
    const retryOn = vi.fn((_err: unknown, _response?: Response, _method?: string) => true);

    mockFetch
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(jsonResponse({ created: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 1, retryDelay: 0 });

    await expect(
      api.post('/items', { name: 'x' }, { retryOn })
    ).resolves.toEqual({ created: true });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(retryOn).toHaveBeenCalledTimes(1);
    expect(retryOn.mock.calls[0]?.[2]).toBe('POST');
  });

  it('stops retrying when retryOn returns false', async () => {
    mockFetch.mockResolvedValue(serverError());

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 2, retryDelay: 0 });

    await expect(
      api.get('/custom', { retryOn: () => false })
    ).rejects.toMatchObject({ status: 500 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('passes attempt numbers to a custom retryDelay function', async () => {
    const attempts: number[] = [];

    mockFetch.mockResolvedValue(serverError());

    const api = createSafeFetch({
      baseUrl: BASE_URL,
      retry: 2,
      retryDelay: (attempt) => {
        attempts.push(attempt);
        return 0;
      },
    });

    await expect(api.get('/attempts')).rejects.toMatchObject({ status: 500 });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(attempts).toEqual([1, 2]);
  });

  it('exposes metadata.retryCount to request hooks', async () => {
    const seenAttempts: number[] = [];

    mockFetch
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(serverError())
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 2, retryDelay: 0 });
    api.onRequest(ctx => {
      seenAttempts.push(ctx.metadata.retryCount);
    });

    await api.get('/hook-attempts');

    expect(seenAttempts).toEqual([0, 1, 2]);
  });

  it('aborts during backoff and does not start another attempt', async () => {
    mockFetch.mockResolvedValue(serverError());

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 3, retryDelay: 200 });
    const controller = new AbortController();
    const promise = api.get('/abort-backoff', { signal: controller.signal });
    const assertion = expect(promise).rejects.toMatchObject({ isAbort: true });

    await delay(20);
    controller.abort();

    await assertion;
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry a timeout by default', async () => {
    let calls = 0;

    mockFetch.mockImplementation((_url, init) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        }
      });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 2, retryDelay: 0 });

    await expect(
      api.get('/timeout', { timeout: 20 })
    ).rejects.toMatchObject({ isAbort: true, isTimeout: true });

    expect(calls).toBe(1);
  });

  it('can retry a timeout when retryOn explicitly allows it', async () => {
    let calls = 0;

    mockFetch.mockImplementation((_url, init) => {
      calls++;

      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true }
            );
          }
        });
      }

      return Promise.resolve(jsonResponse({ ok: true }));
    });

    const api = createSafeFetch({ baseUrl: BASE_URL, retry: 1, retryDelay: 0 });

    await expect(
      api.get('/timeout-retry', { timeout: 20, retryOn: err => err.isTimeout })
    ).resolves.toEqual({ ok: true });

    expect(calls).toBe(2);
  });
});
