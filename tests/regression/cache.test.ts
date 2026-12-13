import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/index';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('cache and dedupe identity isolation', () => {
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

  it('does not share cached responses between different Authorization headers', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ user: 'A' }))
      .mockResolvedValueOnce(jsonResponse({ user: 'B' }));

    const api = createSafeFetch({ baseUrl: 'https://api.example.com', cache: 'memory' });

    const userA = await api.get('/me', { headers: { Authorization: 'Bearer A' } });
    const userB = await api.get('/me', { headers: { Authorization: 'Bearer B' } });

    expect(userA).toEqual({ user: 'A' });
    expect(userB).toEqual({ user: 'B' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('reuses the cached response for the same Authorization header', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ user: 'A' }));

    const api = createSafeFetch({ baseUrl: 'https://api.example.com', cache: 'memory' });
    const options = { headers: { Authorization: 'Bearer A' } };

    const first = await api.get('/me', options);
    const second = await api.get('/me', options);

    expect(first).toEqual(second);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not share deduped responses between different Authorization headers', async () => {
    let sequence = 0;
    mockFetch.mockImplementation(async () => {
      const id = ++sequence;
      await new Promise(resolve => setTimeout(resolve, 10));
      return jsonResponse({ id });
    });

    const api = createSafeFetch({ baseUrl: 'https://api.example.com' });

    const [userA, userB] = await Promise.all([
      api.get('/me', { headers: { Authorization: 'Bearer A' } }),
      api.get('/me', { headers: { Authorization: 'Bearer B' } }),
    ]);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(new Set([userA.id, userB.id])).toEqual(new Set([1, 2]));
  });

  it('dedupes parallel requests with the same Authorization header', async () => {
    mockFetch.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return jsonResponse({ id: 1 });
    });

    const api = createSafeFetch({ baseUrl: 'https://api.example.com' });
    const options = { headers: { Authorization: 'Bearer A' } };

    const [first, second] = await Promise.all([
      api.get('/me', options),
      api.get('/me', options),
    ]);

    expect(first).toEqual({ id: 1 });
    expect(second).toEqual({ id: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('respects includeHeaders configured on the instance defaults', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ tenant: 'a' }))
      .mockResolvedValueOnce(jsonResponse({ tenant: 'b' }));

    const api = createSafeFetch({
      baseUrl: 'https://api.example.com',
      cache: 'memory',
      includeHeaders: ['x-tenant'],
    });

    const tenantA = await api.get('/data', { headers: { 'X-Tenant': 'a' } });
    const tenantB = await api.get('/data', { headers: { 'X-Tenant': 'b' } });

    expect(tenantA).toEqual({ tenant: 'a' });
    expect(tenantB).toEqual({ tenant: 'b' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('treats includeHeaders: [] as an explicit opt-out', async () => {
    const api = createSafeFetch({ baseUrl: 'https://api.example.com', cache: 'memory', includeHeaders: [] });
    mockFetch.mockImplementation(async () => jsonResponse({ shared: true }));

    const userA = await api.get('/me', { headers: { Authorization: 'Bearer A' } });
    const userB = await api.get('/me', { headers: { Authorization: 'Bearer B' } });

    expect(userA).toEqual(userB);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('cache invalidation', () => {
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

  it('invalidates only the requested method', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ value: 1 }));

    const api = createSafeFetch({ baseUrl: 'https://api.example.com', cache: 'memory' });

    await api.get('/data');
    await api.get('/data');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    api.invalidate(() => true, { method: 'POST' });
    await api.get('/data');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    api.invalidate(() => true, { method: 'GET' });
    await api.get('/data');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('clears only the requested method when no pattern is given', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ value: 1 }));

    const api = createSafeFetch({ baseUrl: 'https://api.example.com', cache: 'memory' });

    await api.get('/data');
    await api.get('/data');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    api.invalidate({ method: 'POST' });
    await api.get('/data');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    api.invalidate({ method: 'GET' });
    await api.get('/data');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not clear the whole cache for an explicitly empty tag list', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ value: 1 }));

    const api = createSafeFetch({ baseUrl: 'https://api.example.com', cache: 'memory' });

    await api.get('/tagged', { tags: ['x'] });

    api.invalidate({ tags: [] });
    await api.get('/tagged', { tags: ['x'] });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    api.invalidate({ tags: ['x'] });
    await api.get('/tagged', { tags: ['x'] });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('shares a cache entry between URL query and query option', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ ok: true }));

    const api = createSafeFetch({
      baseUrl: 'https://api.example.com',
      cache: 'memory',
    });

    await api.get('/users?page=1');
    await api.get('/users', { query: { page: 1 } });

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
