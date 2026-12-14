import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError, type Plugin } from '../../src/index';

const URL = 'https://api.example.com/plugins';

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('plugins', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls setup once with options and onInit once', async () => {
    const setup = vi.fn();
    const onInit = vi.fn(async () => { });
    const plugin: Plugin<{ flag: string }> = {
      name: 'test-plugin',
      setup,
      onInit,
    };

    const api = createSafeFetch({ retry: 0, timeout: 0 });
    const result = api.plugin(plugin, { flag: 'on' });

    expect(result).toBe(api);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(setup).toHaveBeenCalledWith(api, { flag: 'on' });
    expect(onInit).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    expect(onInit).toHaveBeenCalledTimes(1);
  });

  it('rejects a duplicate plugin name with SafeFetchError', () => {
    const plugin: Plugin = { name: 'duplicate', setup: () => { } };
    const api = createSafeFetch({ retry: 0, timeout: 0 });

    api.plugin(plugin);

    expect(() => api.plugin(plugin)).toThrow(SafeFetchError);
    expect(() => api.plugin({ name: 'duplicate', setup: () => { } })).toThrow(
      /already registered/
    );
  });

  it('releases the name when setup throws', () => {
    const api = createSafeFetch({ retry: 0, timeout: 0 });
    const broken: Plugin = {
      name: 'broken',
      setup: () => {
        throw new Error('setup failed');
      },
    };

    expect(() => api.plugin(broken)).toThrow('setup failed');

    const fixed: Plugin = { name: 'broken', setup: () => { } };
    expect(() => api.plugin(fixed)).not.toThrow();
  });

  it('lets a plugin add middleware through the instance', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    const api = createSafeFetch({ retry: 0, timeout: 0, fetch: fetchMock });

    let calls = 0;
    const plugin: Plugin = {
      name: 'logging',
      setup(instance) {
        instance.use(async (_ctx, next) => {
          calls++;
          await next();
        });
      },
    };

    api.plugin(plugin);
    await api.get(URL);

    expect(calls).toBe(1);
  });

  it('ignores failures from async onInit without breaking the instance', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    const api = createSafeFetch({ retry: 0, timeout: 0, fetch: fetchMock });

    api.plugin({
      name: 'failing-init',
      setup: () => { },
      onInit: async () => {
        throw new Error('warmup failed');
      },
    });

    await Promise.resolve();
    await expect(api.get(URL)).resolves.toEqual({ ok: true });
  });
});
