import { describe, expect, it } from 'vitest';
import {
  buildCacheKey,
  canonicalizeUrl,
  keyMatchesMethod,
} from '../../src/utils/keyBuilder';

describe('cache key builder', () => {
  it('canonicalizes query from URL and query option to the same key', () => {
    const fromUrl = buildCacheKey({
      url: '/users?page=1&sort=asc',
      method: 'GET',
    });
    const fromQuery = buildCacheKey({
      url: '/users',
      method: 'GET',
      query: { page: 1, sort: 'asc' },
    });

    expect(fromUrl).toBe(fromQuery);
  });

  it('sorts query parameters so their order does not matter', () => {
    expect(canonicalizeUrl('/x?b=2&a=1')).toBe('/x?a=1&b=2');
    expect(canonicalizeUrl('/x?a=1&b=2')).toBe('/x?a=1&b=2');
  });

  it('distinguishes number and string body values', () => {
    const numberBody = buildCacheKey({
      url: '/x',
      method: 'POST',
      body: { id: 1 },
    });
    const stringBody = buildCacheKey({
      url: '/x',
      method: 'POST',
      body: { id: '1' },
    });

    expect(numberBody).not.toBe(stringBody);
  });

  it('includes identity headers by default', () => {
    const userA = buildCacheKey({
      url: '/me',
      method: 'GET',
      headers: { Authorization: 'Bearer A' },
    });
    const userB = buildCacheKey({
      url: '/me',
      method: 'GET',
      headers: { Authorization: 'Bearer B' },
    });

    expect(userA).not.toBe(userB);
  });

  it('ignores headers when includeHeaders is explicitly empty', () => {
    const userA = buildCacheKey({
      url: '/me',
      method: 'GET',
      headers: { Authorization: 'Bearer A' },
      includeHeaders: [],
    });
    const userB = buildCacheKey({
      url: '/me',
      method: 'GET',
      headers: { Authorization: 'Bearer B' },
      includeHeaders: [],
    });

    expect(userA).toBe(userB);
  });

  it('supports a custom includeHeaders list', () => {
    const tenantA = buildCacheKey({
      url: '/x',
      method: 'GET',
      headers: { 'X-Tenant': 'a', Authorization: 'Bearer A' },
      includeHeaders: ['x-tenant'],
    });
    const tenantB = buildCacheKey({
      url: '/x',
      method: 'GET',
      headers: { 'X-Tenant': 'b', Authorization: 'Bearer A' },
      includeHeaders: ['x-tenant'],
    });

    expect(tenantA).not.toBe(tenantB);
  });

  it('matches keys by method prefix', () => {
    const key = buildCacheKey({ url: '/x', method: 'GET' });

    expect(keyMatchesMethod(key, 'GET')).toBe(true);
    expect(keyMatchesMethod(key, 'get')).toBe(true);
    expect(keyMatchesMethod(key, 'POST')).toBe(false);
    expect(keyMatchesMethod(key)).toBe(true);
  });
});
