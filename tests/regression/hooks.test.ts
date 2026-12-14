import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError } from '../../src/index';

const URL = 'https://api.example.com/hooks';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('hooks and telemetry', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs request hooks before response hooks', async () => {
    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ ok: true })),
    });

    const order: string[] = [];
    api.onRequest(() => { order.push('request'); });
    api.onResponse(() => { order.push('response'); });

    await expect(api.get(URL)).resolves.toEqual({ ok: true });
    expect(order).toEqual(['request', 'response']);
  });

  it('passes SafeFetchError to error hooks for user middleware failures', async () => {
    const api = createSafeFetch({ retry: 0, timeout: 0 });

    api.use(async () => {
      throw new Error('user middleware failed');
    });

    const errors: SafeFetchError[] = [];
    api.onError((_ctx, error) => { errors.push(error); });

    const rejection = await api.get(URL).catch(err => err);

    expect(rejection).toBeInstanceOf(SafeFetchError);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SafeFetchError);
    expect(errors[0]!.message).toBe('user middleware failed');
  });

  it('delivers HTTP errors to error hooks exactly once', async () => {
    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ error: 'server' }, 500)),
    });

    const errors: SafeFetchError[] = [];
    api.onError((_ctx, error) => { errors.push(error); });

    await expect(api.get(URL)).rejects.toBeInstanceOf(SafeFetchError);

    expect(errors).toHaveLength(1);
    expect(errors[0]!.status).toBe(500);
  });

  it('does not call response hooks when the request fails', async () => {
    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ error: 'server' }, 500)),
    });

    const responseHook = vi.fn();
    api.onResponse(responseHook);

    await expect(api.get(URL)).rejects.toBeInstanceOf(SafeFetchError);
    expect(responseHook).not.toHaveBeenCalled();
  });

  it('removes a hook after unsubscribe', async () => {
    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ ok: true })),
    });

    const hook = vi.fn();
    const unsubscribe = api.onRequest(hook);

    await api.get(URL);
    unsubscribe();
    await api.get(URL);

    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('emits telemetry in request → response order without macrotasks', async () => {
    vi.useFakeTimers();

    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ ok: true })),
    });

    const events: string[] = [];
    api.onTelemetry(event => { events.push(event.type); });

    await api.get(URL);

    // Если бы Telemetry использовала setTimeout, события ещё не успели бы
    // прийти к этому моменту.
    expect(events).toEqual(['request', 'response']);

    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['request', 'response']);
  });

  it('emits an error telemetry event with duration', async () => {
    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ error: 'boom' }, 400)),
    });

    const events: string[] = [];
    let duration = -1;
    api.onTelemetry(event => {
      events.push(event.type);
      if (event.type === 'error') duration = event.duration;
    });

    await expect(api.get(URL)).rejects.toBeInstanceOf(SafeFetchError);

    expect(events).toEqual(['request', 'error']);
    expect(duration).toBeGreaterThanOrEqual(0);
  });

  it('ignores telemetry listener failures', async () => {
    const api = createSafeFetch({
      retry: 0,
      timeout: 0,
      fetch: vi.fn(async () => jsonResponse({ ok: true })),
    });

    const asyncListener = vi.fn(async () => {
      throw new Error('listener failed');
    });
    const syncListener = vi.fn(() => {
      throw new Error('sync listener failed');
    });

    api.onTelemetry(asyncListener);
    api.onTelemetry(syncListener);

    await expect(api.get(URL)).resolves.toEqual({ ok: true });
    await Promise.resolve();

    // Один вызов на request и один на response; ошибки слушателей подавлены.
    expect(asyncListener).toHaveBeenCalledTimes(2);
    expect(syncListener).toHaveBeenCalledTimes(2);
  });
});
