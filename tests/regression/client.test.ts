import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, createSafeFetch } from '../../src/index';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestedUrl(mockFetch: ReturnType<typeof vi.fn>, index = 0): string {
  return String(mockFetch.mock.calls[index]?.[0]);
}

function requestedInit(mockFetch: ReturnType<typeof vi.fn>, index = 0): RequestInit {
  return mockFetch.mock.calls[index]?.[1] as RequestInit;
}

describe('createClient', () => {
  let originalFetch: typeof fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    mockFetch = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    globalThis.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('builds a root path without a double slash when baseUrl is absent', async () => {
    const api = createSafeFetch({ baseUrl: 'https://api.example.com' });
    const client = createClient<{ get: (path?: string) => Promise<any> }>(api);

    await client.get('/users');

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/users');
  });

  it('joins a relative root path with baseUrl', async () => {
    const api = createSafeFetch();
    const client = createClient<{ get: (path?: string) => Promise<any> }>(
      api,
      'https://api.example.com'
    );

    await client.get('users');

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/users');
  });

  it('supports deeply nested endpoint segments', async () => {
    const api = createSafeFetch();
    const client = createClient<{
      api: { v1: { users: { get: (path?: string) => Promise<any> } } };
    }>(api, 'https://api.example.com');

    await client.api.v1.users.get();

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/api/v1/users');
  });

  it('sends PATCH with a body and an optional tail path', async () => {
    const api = createSafeFetch();
    const client = createClient<{
      api: { v1: { users: { patch: (path: string | undefined, body: any) => Promise<any> } } };
    }>(api, 'https://api.example.com');

    await client.api.v1.users.patch(undefined, { name: 'Ada' });

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/api/v1/users');
    expect(requestedInit(mockFetch).method).toBe('PATCH');
    expect(requestedInit(mockFetch).body).toBe(JSON.stringify({ name: 'Ada' }));
  });

  it('supports delete', async () => {
    const api = createSafeFetch();
    const client = createClient<{ delete: (path: string) => Promise<any> }>(
      api,
      'https://api.example.com'
    );

    await client.delete('/x');

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/x');
    expect(requestedInit(mockFetch).method).toBe('DELETE');
  });

  it('does not become a thenable and can be awaited safely', async () => {
    const api = createSafeFetch();
    const client = createClient<{ users: { get: () => Promise<any> } }>(api);

    await expect(Promise.resolve(client)).resolves.toBe(client);
    expect((client as any).then).toBeUndefined();
  });

  it('does not throw for Symbol.toStringTag or other reserved props', () => {
    const api = createSafeFetch();
    const client = createClient<Record<string, any>>(api);

    expect(() => (client as any)[Symbol.toStringTag]).not.toThrow();
    expect((client as any)[Symbol.toStringTag]).toBeUndefined();
    expect((client as any).constructor).toBeUndefined();
    expect((client as any).prototype).toBeUndefined();
    expect((client as any).inspect).toBeUndefined();
  });

  it('normalizes a baseUrl with trailing slashes', async () => {
    const api = createSafeFetch();
    const client = createClient<{ users: { get: (path?: string) => Promise<any> } }>(
      api,
      'https://api.example.com/'
    );

    await client.users.get('42');

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/users/42');
  });

  it('encodes path segments', async () => {
    const api = createSafeFetch();
    const client = createClient<Record<string, any>>(api, 'https://api.example.com');

    await client['a b'].get();

    expect(requestedUrl(mockFetch)).toBe('https://api.example.com/a%20b');
  });

  it('produces the same URLs through api.createClient and createClient(api)', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ ok: true }));

    const api = createSafeFetch({ baseUrl: 'https://api.example.com' });

    const fromMethod = api.createClient<{ users: { get: (path?: string) => Promise<any> } }>();
    const fromFactory = createClient<{ users: { get: (path?: string) => Promise<any> } }>(api);

    await fromMethod.users.get('1');
    await fromFactory.users.get('1');

    expect(requestedUrl(mockFetch, 0)).toBe('https://api.example.com/users/1');
    expect(requestedUrl(mockFetch, 1)).toBe('https://api.example.com/users/1');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
