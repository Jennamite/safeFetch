import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/index';

const BASE_URL = 'https://api.example.com';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('external AbortSignal', () => {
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

  it('does not serve cached data when the signal is already aborted', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ secret: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    await api.get('/me');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();

    await expect(
      api.get('/me', { signal: controller.signal })
    ).rejects.toMatchObject({ isAbort: true });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('propagates an external abort into the transport', async () => {
    mockFetch.mockImplementation((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;

        if (!signal) {
          reject(new Error('request signal was not passed to fetch'));
          return;
        }

        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));

        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const controller = new AbortController();
    const promise = api.get('/slow', { signal: controller.signal });

    setTimeout(() => controller.abort(), 10);

    await expect(promise).rejects.toMatchObject({ isAbort: true });
  });

  it('rejects an aborted dedupe follower without cancelling the leader', async () => {
    let resolveLeader: ((response: Response) => void) | undefined;

    mockFetch.mockImplementation(() => {
      return new Promise<Response>(resolve => {
        resolveLeader = resolve;
      });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });
    const leader = api.get('/dedupe');

    await delay(10);

    const controller = new AbortController();
    const follower = api.get('/dedupe', { signal: controller.signal });
    const followerAssertion = expect(follower).rejects.toMatchObject({ isAbort: true });

    await delay(10);
    controller.abort();

    await followerAssertion;
    resolveLeader?.(jsonResponse({ leader: true }));

    await expect(leader).resolves.toEqual({ leader: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not leak a concurrency slot when a queued request is aborted', async () => {
    let active = 0;
    let maxSeen = 0;

    mockFetch.mockImplementation(async () => {
      active++;
      maxSeen = Math.max(maxSeen, active);
      await delay(100);
      active--;
      return jsonResponse({ ok: true });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    const first = api.get('/q', { concurrency: { max: 1 }, dedupe: false });
    await delay(10);

    const controller = new AbortController();
    const second = api.get('/q', {
      concurrency: { max: 1 },
      dedupe: false,
      signal: controller.signal,
    });
    const secondAssertion = expect(second).rejects.toMatchObject({ isAbort: true });

    await delay(10);
    controller.abort();
    await secondAssertion;

    await first;
    await api.get('/q', { concurrency: { max: 1 }, dedupe: false });

    expect(maxSeen).toBe(1);
  });

  it('applies timeout while a request is waiting in the concurrency queue', async () => {
    let calls = 0;

    mockFetch.mockImplementation(async () => {
      calls++;
      const current = calls;
      await delay(current === 1 ? 120 : 0);
      return jsonResponse({ call: current });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    const first = api.get('/slow', { concurrency: { max: 1 }, dedupe: false });
    await delay(10);

    const second = api.get('/slow', {
      concurrency: { max: 1 },
      dedupe: false,
      timeout: 30,
    });

    await expect(second).rejects.toMatchObject({
      isAbort: true,
      message: 'Request timeout',
    });

    await expect(first).resolves.toEqual({ call: 1 });
    await expect(
      api.get('/slow', { concurrency: { max: 1 }, dedupe: false })
    ).resolves.toEqual({ call: 2 });
  });

  it('never exceeds the configured concurrency limit', async () => {
    let active = 0;
    let maxSeen = 0;

    mockFetch.mockImplementation(async () => {
      active++;
      maxSeen = Math.max(maxSeen, active);
      await delay(30);
      active--;
      return jsonResponse({ ok: true });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    await Promise.all([
      api.get('/same', { concurrency: { max: 1 }, dedupe: false }),
      api.get('/same', { concurrency: { max: 1 }, dedupe: false }),
    ]);

    expect(maxSeen).toBe(1);
  });
});
