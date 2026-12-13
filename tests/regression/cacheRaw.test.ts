import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/index';

const BASE_URL = 'https://api.example.com';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('raw response cache', () => {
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

  it('does not leak a returnMeta envelope into a plain cache hit', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 1 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    const meta = await api.get('/item', { returnMeta: true });
    expect(meta).toMatchObject({ data: { id: 1 }, status: 200 });

    await expect(api.get('/item')).resolves.toEqual({ id: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('adds meta to a cache hit created by a plain request', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 2 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    await expect(api.get('/item')).resolves.toEqual({ id: 2 });

    const meta = await api.get('/item', { returnMeta: true });
    expect(meta).toMatchObject({ data: { id: 2 }, status: 200 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('serves a raw Response from a cache hit', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 3 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    await expect(api.get('/item')).resolves.toEqual({ id: 3 });

    const response = await api.get<Response>('/item', { raw: true });
    expect(response).toBeInstanceOf(Response);
    await expect(response.text()).resolves.toBe(JSON.stringify({ id: 3 }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('parses a cached raw response on the first plain request', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 4 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    const response = await api.get<Response>('/item', { raw: true });
    await expect(response.text()).resolves.toBe(JSON.stringify({ id: 4 }));

    await expect(api.get('/item')).resolves.toEqual({ id: 4 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('returns independent Response objects for repeated raw hits', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 5 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    await api.get('/item');
    const first = await api.get<Response>('/item', { raw: true });
    const second = await api.get<Response>('/item', { raw: true });

    await expect(first.text()).resolves.toBe(JSON.stringify({ id: 5 }));
    await expect(second.text()).resolves.toBe(JSON.stringify({ id: 5 }));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('caches binary bodies without corruption', async () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    mockFetch.mockResolvedValueOnce(
      new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    const first = await api.get<ArrayBuffer>('/file', { parse: 'arrayBuffer' });
    const second = await api.get<ArrayBuffer>('/file', { parse: 'arrayBuffer' });

    expect(new Uint8Array(first)).toEqual(bytes);
    expect(new Uint8Array(second)).toEqual(bytes);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('round-trips binary bodies through serialize/hydrate', async () => {
    const bytes = new Uint8Array([0, 5, 127, 128, 200, 255]);
    mockFetch.mockResolvedValueOnce(
      new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    );

    const firstApi = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    await firstApi.get<ArrayBuffer>('/file', { parse: 'arrayBuffer' });

    const snapshot = JSON.parse(JSON.stringify(firstApi.serializeCache()));
    const secondApi = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    secondApi.hydrateCache(snapshot);

    const restored = await secondApi.get<ArrayBuffer>('/file', { parse: 'arrayBuffer' });

    expect(new Uint8Array(restored)).toEqual(bytes);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('supports blob parsing on a cache hit', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('blob body', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    );

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    const first = await api.get<Blob>('/blob', { parse: 'blob' });
    const second = await api.get<Blob>('/blob', { parse: 'blob' });

    await expect(first.text()).resolves.toBe('blob body');
    await expect(second.text()).resolves.toBe('blob body');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('revalidates a cached request using sanitized original options', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ value: 1 }))
      .mockResolvedValueOnce(jsonResponse({ value: 2 }));

    const api = createSafeFetch({
      baseUrl: BASE_URL,
      cache: 'memory',
      headers: { Authorization: 'Bearer A' },
    });

    await expect(api.get('/item')).resolves.toEqual({ value: 1 });
    await expect(api.get('/item')).resolves.toEqual({ value: 1 });

    await api.revalidate('/item');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    await expect(api.get('/item')).resolves.toEqual({ value: 2 });
  });

  it('handles 204 responses without body', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204, statusText: 'No Content' }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    const first = await api.get<Response>('/empty', { raw: true });
    const second = await api.get<Response>('/empty', { raw: true });

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    await expect(second.text()).resolves.toBe('');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not cache non-2xx responses', async () => {
    mockFetch.mockResolvedValue(new Response('nope', { status: 404, statusText: 'Not Found' }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory', retry: 0 });

    await expect(api.get('/missing')).rejects.toMatchObject({ status: 404 });
    await expect(api.get('/missing')).rejects.toMatchObject({ status: 404 });

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('serializes and hydrates cache without re-fetching', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 6 }));

    const firstApi = createSafeFetch({
      baseUrl: BASE_URL,
      cache: 'memory',
      headers: { Authorization: 'Bearer A' },
    });

    await expect(firstApi.get('/item')).resolves.toEqual({ id: 6 });

    const snapshot = JSON.parse(JSON.stringify(firstApi.serializeCache()));

    const secondApi = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    secondApi.hydrateCache(snapshot);

    await expect(
      secondApi.get('/item', { headers: { Authorization: 'Bearer A' } })
    ).resolves.toEqual({ id: 6 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('hydrates a snapshot in the legacy data format', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ fresh: true }));

    const seedApi = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    await seedApi.get('/item', { headers: { Authorization: 'Bearer A' } });

    const [key, seeded] = Object.entries(seedApi.serializeCache())[0]!;

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    api.hydrateCache({
      [key]: {
        data: { legacy: true },
        requestId: 'old',
        headers: seeded.headers,
        status: 200,
        statusText: 'OK',
        expires: Date.now() + 60_000,
        tags: [],
        originalUrl: seeded.originalUrl,
        originalOptions: { method: 'GET', headers: { Authorization: 'Bearer A' } },
      },
    });

    await expect(api.get('/item', { headers: { Authorization: 'Bearer A' } })).resolves.toEqual({
      legacy: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not serve an expired hydrated entry', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ stale: true }))
      .mockResolvedValueOnce(jsonResponse({ fresh: true }));

    const seedApi = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    await seedApi.get('/item', { headers: { Authorization: 'Bearer A' } });

    const [key, entry] = Object.entries(seedApi.serializeCache())[0]!;

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    api.hydrateCache({
      [key]: {
        ...entry,
        expires: Date.now() - 1,
      },
    });

    await expect(api.get('/item', { headers: { Authorization: 'Bearer A' } })).resolves.toEqual({
      fresh: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps cache keys independent from returnMeta/raw/parse', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 7 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    await api.get('/item', { returnMeta: true });
    await api.get('/item', { raw: true });
    await api.get('/item', { parse: 'json' });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('refreshes stale data in the background', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ version: 1 }))
      .mockResolvedValueOnce(jsonResponse({ version: 2 }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });

    await expect(api.get('/swr', { cacheTTL: 1 })).resolves.toEqual({ version: 1 });
    await delay(5);

    await expect(
      api.get('/swr', { cacheTTL: 60_000, staleWhileRevalidate: true })
    ).resolves.toEqual({ version: 1 });

    await delay(20);

    await expect(api.get('/swr', { cacheTTL: 60_000 })).resolves.toEqual({ version: 2 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('strips non-serializable options from the cache snapshot', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true }));

    const api = createSafeFetch({ baseUrl: BASE_URL, cache: 'memory' });
    const controller = new AbortController();

    await api.get('/item', {
      signal: controller.signal,
      context: { secret: true },
      fetch: mockFetch as unknown as typeof fetch,
      retryOn: () => true,
    });

    const snapshot = api.serializeCache();
    const entry = Object.values(snapshot)[0]!;

    expect(entry.originalOptions.signal).toBeUndefined();
    expect(entry.originalOptions.context).toBeUndefined();
    expect(entry.originalOptions.fetch).toBeUndefined();
    expect(entry.originalOptions.retryOn).toBeUndefined();
    expect(() => JSON.stringify(snapshot)).not.toThrow();
  });
});
