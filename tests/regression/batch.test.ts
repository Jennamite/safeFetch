import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError } from '../../src/index';

const BATCH_URL = 'https://api.example.com/batch';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function batchBody(mockFetch: ReturnType<typeof vi.fn>, index = 0): any {
  const init = mockFetch.mock.calls[index]?.[1] as RequestInit;
  return JSON.parse(init.body as string);
}

describe('batch', () => {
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

  it('merges two POST requests into one fetch with JSON Content-Type', async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      return jsonResponse({ data: body.batch.map((_: unknown, index: number) => ({ id: index })) });
    });

    const api = createSafeFetch();

    const [first, second] = await Promise.all([
      api.post(BATCH_URL, { a: 1 }, { batch: true }),
      api.post(BATCH_URL, { b: 2 }, { batch: true }),
    ]);

    expect(first).toEqual({ id: 0 });
    expect(second).toEqual({ id: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const headers = new Headers((mockFetch.mock.calls[0]?.[1] as RequestInit).headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(batchBody(mockFetch).batch).toHaveLength(2);
  });

  it('accepts a plain array response', async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      return jsonResponse(body.batch.map((_: unknown, index: number) => ({ id: `item-${index}` })));
    });

    const api = createSafeFetch();

    const [first, second] = await Promise.all([
      api.post(BATCH_URL, { a: 1 }, { batch: true }),
      api.post(BATCH_URL, { b: 2 }, { batch: true }),
    ]);

    expect(first).toEqual({ id: 'item-0' });
    expect(second).toEqual({ id: 'item-1' });
  });

  it('wraps batched data in a returnMeta envelope', async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      return jsonResponse({ data: body.batch.map((_: unknown, index: number) => ({ id: index })) });
    });

    const api = createSafeFetch();

    const result = await api.post(BATCH_URL, { a: 1 }, { batch: true, returnMeta: true });

    expect(result).toMatchObject({
      data: { id: 0 },
      status: 200,
      statusText: 'OK',
    });
    expect(result.headers.get('content-type')).toBe('application/json');
  });

  it('stores per-item status and error in metadata', async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      return jsonResponse({
        data: body.batch.map((_: unknown, index: number) => ({
          status: 201 + index,
          data: { id: index },
          ...(index === 0 ? { error: 'partial' } : {}),
        })),
      });
    });

    const api = createSafeFetch();
    let seen: any;

    api.use(async (ctx, next) => {
      await next();
      seen = ctx.metadata.batch;
    });

    await api.post(BATCH_URL, { a: 1 }, { batch: true });

    expect(seen).toEqual({ index: 0, status: 201, error: 'partial' });
  });

  it('waits batchMaxWaitMs and merges requests from different ticks', async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      return jsonResponse({ data: body.batch.map((_: unknown, index: number) => ({ id: index })) });
    });

    const api = createSafeFetch();

    const first = api.post(BATCH_URL, { a: 1 }, { batch: true, batchMaxWaitMs: 20 });
    await delay(5);
    const second = api.post(BATCH_URL, { b: 2 }, { batch: true, batchMaxWaitMs: 20 });

    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual({ id: 0 });
    expect(secondResult).toEqual({ id: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(batchBody(mockFetch).batch).toHaveLength(2);
  });

  it('rejects only the aborted item and still flushes the rest', async () => {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse((init as RequestInit).body as string);
      return jsonResponse({ data: body.batch.map((_: unknown, index: number) => ({ id: index })) });
    });

    const api = createSafeFetch();
    const controller = new AbortController();

    const aborted = api.post(
      BATCH_URL,
      { a: 1 },
      { batch: true, batchMaxWaitMs: 20, signal: controller.signal }
    );
    const survived = api.post(BATCH_URL, { b: 2 }, { batch: true, batchMaxWaitMs: 20 });

    await delay(5);
    controller.abort();

    await expect(aborted).rejects.toMatchObject({ isAbort: true });
    await expect(survived).resolves.toEqual({ id: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(batchBody(mockFetch).batch).toHaveLength(1);
  });

  it('rejects the whole batch on response length mismatch', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ data: [] }));

    const api = createSafeFetch({ retry: 0 });

    await expect(api.post(BATCH_URL, { a: 1 }, { batch: true })).rejects.toBeInstanceOf(
      SafeFetchError
    );
    await expect(
      api.post(BATCH_URL, { a: 1 }, { batch: true })
    ).rejects.toThrow(/length mismatch/);
  });
});
