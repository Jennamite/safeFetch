import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/index';

const BASE_URL = 'https://api.example.com';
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

describe('dedupe finalization isolation', () => {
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

  it('finalizes each parallel request with its own returnMeta/raw options', async () => {
    mockFetch.mockImplementation(async () => {
      await delay(10);
      return jsonResponse({ id: 1 });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    const [plain, meta, raw] = await Promise.all([
      api.get('/same'),
      api.get('/same', { returnMeta: true }),
      api.get('/same', { raw: true }),
    ]);

    expect(plain).toEqual({ id: 1 });
    expect(meta).toMatchObject({ data: { id: 1 }, status: 200 });
    expect(raw).toBeInstanceOf(Response);
    await expect((raw as Response).text()).resolves.toBe(JSON.stringify({ id: 1 }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('applies each follower parse mode to its own response clone', async () => {
    mockFetch.mockImplementation(async () => {
      await delay(10);
      return jsonResponse({ id: 2 });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    const [json, text] = await Promise.all([
      api.get('/parse'),
      api.get('/parse', { parse: 'text' }),
    ]);

    expect(json).toEqual({ id: 2 });
    expect(text).toBe(JSON.stringify({ id: 2 }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('gives every raw follower an independently readable body', async () => {
    mockFetch.mockImplementation(async () => {
      await delay(10);
      return jsonResponse({ id: 3 });
    });

    const api = createSafeFetch({ baseUrl: BASE_URL });

    const [first, second, third] = await Promise.all([
      api.get<Response>('/raw', { raw: true }),
      api.get<Response>('/raw', { raw: true }),
      api.get<Response>('/raw', { raw: true }),
    ]);

    await expect(first.text()).resolves.toBe(JSON.stringify({ id: 3 }));
    await expect(second.text()).resolves.toBe(JSON.stringify({ id: 3 }));
    await expect(third.text()).resolves.toBe(JSON.stringify({ id: 3 }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('exposes the raw Response and finalized data to outer middleware', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 4 }));

    const api = createSafeFetch({ baseUrl: BASE_URL });
    let seenResponse: Response | undefined;
    let seenData: unknown;

    api.use(async (ctx, next) => {
      await next();
      seenResponse = ctx.response;
      seenData = ctx.data;
    });

    const result = await api.get('/inspect', { returnMeta: true });

    expect(seenResponse).toBeInstanceOf(Response);
    expect(seenData).toEqual(result);
  });
});

describe('batch finalization', () => {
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

  function mockBatchResponse(): void {
    mockFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init?.body as string);
      return jsonResponse({
        data: body.batch.map((_: unknown, index: number) => ({ id: index })),
      });
    });
  }

  it('returns a FetchResult envelope for a batched request', async () => {
    mockBatchResponse();
    const api = createSafeFetch();

    const result = await api.post(BATCH_URL, { a: 1 }, {
      batch: true,
      returnMeta: true,
    });

    expect(result).toMatchObject({
      data: { id: 0 },
      status: 200,
      statusText: 'OK',
    });
    expect(result.headers.get('x-batch-grounded')).toBe('true');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns a raw Response for a batched request', async () => {
    mockBatchResponse();
    const api = createSafeFetch();

    const response = await api.post<Response>(BATCH_URL, { a: 1 }, {
      batch: true,
      raw: true,
    });

    expect(response).toBeInstanceOf(Response);
    await expect(response.json()).resolves.toEqual({ id: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('applies parse: text to a batched response', async () => {
    mockBatchResponse();
    const api = createSafeFetch();

    const text = await api.post<string>(BATCH_URL, { a: 1 }, {
      batch: true,
      parse: 'text',
    });

    expect(text).toBe(JSON.stringify({ id: 0 }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('finalizes each request in a shared batch independently', async () => {
    mockBatchResponse();
    const api = createSafeFetch();

    const [plain, meta] = await Promise.all([
      api.post(BATCH_URL, { a: 1 }, { batch: true }),
      api.post(BATCH_URL, { b: 2 }, { batch: true, returnMeta: true }),
    ]);

    expect(plain).toEqual({ id: 0 });
    expect(meta).toMatchObject({ data: { id: 1 }, status: 200 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
