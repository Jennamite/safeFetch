import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/index';

const URL = 'https://api.example.com/live';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('polling', () => {
  let originalFetch: typeof fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    originalFetch = globalThis.fetch;
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('warns and does not poll when onPoll is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { });
    mockFetch.mockImplementation(async () => jsonResponse({ tick: 1 }));

    const api = createSafeFetch();

    await expect(api.get(URL, { pollInterval: 100 })).resolves.toEqual({ tick: 1 });

    await vi.advanceTimersByTimeAsync(1000);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('onPoll'));
  });

  it('delivers each polled result to onPoll without mutating the initial result', async () => {
    let tick = 0;
    mockFetch.mockImplementation(async () => jsonResponse({ tick: ++tick }));

    const api = createSafeFetch();
    const controller = new AbortController();
    const received: any[] = [];

    await expect(
      api.get(URL, {
        pollInterval: 100,
        signal: controller.signal,
        onPoll: data => { received.push(data); },
      })
    ).resolves.toEqual({ tick: 1 });

    await vi.advanceTimersByTimeAsync(100);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ tick: 2 }]);

    await vi.advanceTimersByTimeAsync(100);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(received).toEqual([{ tick: 2 }, { tick: 3 }]);

    controller.abort();
  });

  it('stops the timer after an external abort', async () => {
    let tick = 0;
    mockFetch.mockImplementation(async () => jsonResponse({ tick: ++tick }));

    const api = createSafeFetch();
    const controller = new AbortController();
    const received: any[] = [];

    await api.get(URL, {
      pollInterval: 100,
      signal: controller.signal,
      onPoll: data => { received.push(data); },
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ tick: 2 }]);

    controller.abort();
    await vi.advanceTimersByTimeAsync(1000);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ tick: 2 }]);
  });

  it('keeps polling after a background request fails', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ tick: 1 }))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(jsonResponse({ tick: 3 }));

    const api = createSafeFetch({ retry: 0 });
    const controller = new AbortController();
    const received: any[] = [];

    await api.get(URL, {
      pollInterval: 100,
      signal: controller.signal,
      onPoll: data => { received.push(data); },
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(received).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(received).toEqual([{ tick: 3 }]);

    controller.abort();
  });

  it('does not schedule a timer when the first request fails', async () => {
    mockFetch.mockRejectedValue(new Error('network down'));

    const api = createSafeFetch({ retry: 0 });

    await expect(
      api.get(URL, { pollInterval: 100, onPoll: () => { } })
    ).rejects.toBeInstanceOf(Error);

    await vi.advanceTimersByTimeAsync(1000);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
