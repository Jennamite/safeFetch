import { describe, expect, it } from 'vitest';
import {
  createSafeFetch,
  type FetchOptions,
  type FetchResult,
  type SafeFetchInstance,
} from '../../src/index';

interface User {
  id: number;
  name: string;
}

/**
 * Type-only assertions. This function is never called at runtime;
 * it exists so `tsc` verifies the public overloads.
 */
async function _typeAssertions(api: SafeFetchInstance): Promise<void> {
  const user: User = await api.get<User>('/u');
  user.id;

  const meta: FetchResult<User> = await api.get<User>('/u', { returnMeta: true });
  meta.data.id;

  const dynamicOptions: FetchOptions = { returnMeta: true };
  const dynamic: User | FetchResult<User> = await api.get<User>('/u', dynamicOptions);
  void dynamic;

  const created: User = await api.post<User>('/u', { name: 'John' });
  created.id;

  const createdMeta: FetchResult<User> = await api.post<User>(
    '/u',
    { name: 'John' },
    { returnMeta: true }
  );
  createdMeta.data.id;

  const bodyCall: Promise<any> = api('/x', {
    method: 'POST',
    body: { nested: { value: 1 } },
  });
  void bodyCall;

  const raw: Response = await api.raw('/file');
  void raw;
}

describe('public type contract', () => {
  it('keeps the type assertions in this file checked by tsc', () => {
    expect(typeof createSafeFetch).toBe('function');
    expect(typeof _typeAssertions).toBe('function');
  });
});
