import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError } from '../../src/index';

const URL = 'https://api.example.com/errors';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('error normalization', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wraps an invalid Request URL into SafeFetchError', async () => {
    const api = createSafeFetch({ retry: 0, timeout: 0 });

    const error = await api.get('http://[invalid-url').catch(err => err);

    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error.name).toBe('SafeFetchError');
    expect(typeof error.message).toBe('string');
  });

  it('wraps non-SafeFetchError thrown by user middleware', async () => {
    const api = createSafeFetch({ retry: 0, timeout: 0 });

    api.use(async () => {
      throw new Error('middleware boom');
    });

    const error = await api.get(URL).catch(err => err);

    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error.message).toBe('middleware boom');
  });

  it('converts thrown strings from middleware into SafeFetchError', async () => {
    const api = createSafeFetch({ retry: 0, timeout: 0 });

    api.use(async () => {
      throw 'plain string failure';
    });

    const error = await api.get(URL).catch(err => err);

    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error.message).toBe('plain string failure');
  });

  it('keeps the parsed backend body when wrapping HTTP errors', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: 'nope', code: 'E_NOPE' }, 422)
    );

    const api = createSafeFetch({ retry: 0, timeout: 0, fetch: fetchMock });

    const error = await api.get(URL).catch(err => err);

    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error.status).toBe(422);
    expect(error.body).toEqual({ message: 'nope', code: 'E_NOPE' });
    expect(error.response).toBeInstanceOf(Response);
  });

  it('marks network failures as retryable SafeFetchError', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });

    const api = createSafeFetch({ retry: 0, timeout: 0, fetch: fetchMock });

    const error = await api.get(URL).catch(err => err);

    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error.message).toBe('Failed to fetch');
    expect(error.isRetryable).toBe(true);
    expect(error.isAbort).toBe(false);
  });
});
