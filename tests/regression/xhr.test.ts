import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError } from '../../src/index';

const URL = 'https://api.example.com/resource';

type ProgressListener = (event: any) => void;

function textBuffer(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer;
}

class FakeXMLHttpRequest {
  static instances: FakeXMLHttpRequest[] = [];
  static responder: ((xhr: FakeXMLHttpRequest) => void) | undefined;

  method = '';
  url = '';
  async = true;
  requestHeaders: Record<string, string> = {};
  status = 200;
  statusText = 'OK';
  responseType = '';
  response: any = null;
  withCredentials = false;
  timeout = 0;
  body: any;
  aborted = false;

  private rawHeaders = '';
  private listeners = new Map<string, Set<ProgressListener>>();

  upload = {
    listeners: new Map<string, Set<ProgressListener>>(),
    addEventListener: (type: string, listener: ProgressListener) => {
      if (!this.upload.listeners.has(type)) this.upload.listeners.set(type, new Set());
      this.upload.listeners.get(type)!.add(listener);
    },
  };

  constructor() {
    FakeXMLHttpRequest.instances.push(this);
  }

  open(method: string, url: string, async = true): void {
    this.method = method;
    this.url = url;
    this.async = async;
  }

  setRequestHeader(key: string, value: string): void {
    this.requestHeaders[key.toLowerCase()] = value;
  }

  addEventListener(type: string, listener: ProgressListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: ProgressListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  getAllResponseHeaders(): string {
    return this.rawHeaders;
  }

  send(body?: any): void {
    this.body = body;
    queueMicrotask(() => {
      if (this.aborted) return;
      FakeXMLHttpRequest.responder?.(this);
    });
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.dispatch('abort');
  }

  respond(
    status: number,
    body: string | ArrayBuffer,
    headers: Record<string, string> = {},
    statusText = status >= 200 && status < 300 ? 'OK' : 'Error'
  ): void {
    this.status = status;
    this.statusText = statusText;
    this.rawHeaders = Object.entries(headers)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\r\n');
    this.response = typeof body === 'string' ? textBuffer(body) : body;
    this.dispatch('load');
  }

  emitDownloadProgress(loaded: number, total: number): void {
    this.dispatch('progress', { lengthComputable: true, loaded, total });
  }

  emitUploadProgress(loaded: number, total: number): void {
    this.upload.listeners
      .get('progress')
      ?.forEach(listener => listener({ lengthComputable: true, loaded, total }));
  }

  private dispatch(type: string, event: any = {}): void {
    this.listeners.get(type)?.forEach(listener => listener(event));
    const handler = (this as any)[`on${type}`];
    if (typeof handler === 'function') handler(event);
  }
}

describe('xhr transport', () => {
  const originalXHR = globalThis.XMLHttpRequest;

  beforeEach(() => {
    FakeXMLHttpRequest.instances = [];
    FakeXMLHttpRequest.responder = undefined;
    (globalThis as any).XMLHttpRequest = FakeXMLHttpRequest;
  });

  afterEach(() => {
    (globalThis as any).XMLHttpRequest = originalXHR;
    vi.restoreAllMocks();
  });

  it('treats a 404 as success when validateStatus allows it', async () => {
    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(404, JSON.stringify({ error: 'missing' }), {
        'Content-Type': 'application/json',
      }, 'Not Found');

    const api = createSafeFetch({ retry: 0 });

    const result = await api.get(URL, {
      validateStatus: () => true,
      onDownloadProgress: () => { },
    });

    expect(result).toEqual({ error: 'missing' });
  });

  it('rejects a 400 response with a parsed JSON body', async () => {
    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(400, JSON.stringify({ message: 'bad request', code: 'X' }), {
        'Content-Type': 'application/json',
      }, 'Bad Request');

    const api = createSafeFetch({ retry: 0 });

    const error = await api
      .get(URL, { onDownloadProgress: () => { } })
      .catch(err => err);

    expect(error).toBeInstanceOf(SafeFetchError);
    expect(error.status).toBe(400);
    expect(error.statusText).toBe('Bad Request');
    expect(error.body).toEqual({ message: 'bad request', code: 'X' });
    expect(error.response).toBeInstanceOf(Response);
  });

  it('returns a raw Response for raw: true', async () => {
    const body = JSON.stringify({ ok: true });
    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(200, body, { 'Content-Type': 'application/json' });

    const api = createSafeFetch();

    const response = await api.get<Response>(URL, {
      raw: true,
      onDownloadProgress: () => { },
    });

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(body);
  });

  it('reports upload and download progress', async () => {
    FakeXMLHttpRequest.responder = xhr => {
      xhr.emitUploadProgress(50, 100);
      xhr.emitDownloadProgress(25, 100);
      xhr.respond(200, '{}', { 'Content-Type': 'application/json' });
    };

    const api = createSafeFetch();
    const uploads: number[] = [];
    const downloads: number[] = [];

    await api.post(URL, { a: 1 }, {
      onUploadProgress: progress => uploads.push(progress),
      onDownloadProgress: progress => downloads.push(progress),
    });

    expect(uploads).toEqual([0.5]);
    expect(downloads).toEqual([0.25]);
  });

  it('aborts the underlying XHR and rejects with isAbort', async () => {
    FakeXMLHttpRequest.responder = () => { };

    const api = createSafeFetch();
    const controller = new AbortController();

    const promise = api.get(URL, {
      signal: controller.signal,
      onDownloadProgress: () => { },
    });
    const assertion = expect(promise).rejects.toMatchObject({ isAbort: true });

    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    await assertion;

    expect(FakeXMLHttpRequest.instances[0]?.aborted).toBe(true);
  });

  it('uses TimeoutMiddleware rather than xhr.timeout', async () => {
    FakeXMLHttpRequest.responder = () => { };

    const api = createSafeFetch({ retry: 0 });

    await expect(
      api.get(URL, { timeout: 20, onDownloadProgress: () => { } })
    ).rejects.toMatchObject({ isTimeout: true });

    const xhr = FakeXMLHttpRequest.instances[0]!;
    expect(xhr.timeout).toBe(0);
    expect(xhr.aborted).toBe(true);
  });

  it('preserves credentials as withCredentials', async () => {
    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(200, '{}', { 'Content-Type': 'application/json' });

    const api = createSafeFetch();

    await api.get(URL, {
      credentials: 'include',
      onDownloadProgress: () => { },
    });

    expect(FakeXMLHttpRequest.instances[0]?.withCredentials).toBe(true);
  });

  it('supports text, json, blob and arrayBuffer parsing', async () => {
    const api = createSafeFetch();

    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(200, 'hello', { 'Content-Type': 'text/plain' });
    await expect(
      api.get<string>(URL, { parse: 'text', onDownloadProgress: () => { } })
    ).resolves.toBe('hello');

    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(200, JSON.stringify({ ok: true }), { 'Content-Type': 'application/json' });
    await expect(
      api.get(URL, { parse: 'json', onDownloadProgress: () => { } })
    ).resolves.toEqual({ ok: true });

    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(200, 'blob-body', { 'Content-Type': 'text/plain' });
    const blob = await api.get<Blob>(URL, { parse: 'blob', onDownloadProgress: () => { } });
    expect(blob).toBeInstanceOf(Blob);
    await expect(blob.text()).resolves.toBe('blob-body');

    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    FakeXMLHttpRequest.responder = xhr =>
      xhr.respond(200, bytes.buffer, { 'Content-Type': 'application/octet-stream' });
    const result = await api.get<ArrayBuffer>(URL, {
      parse: 'arrayBuffer',
      onDownloadProgress: () => { },
    });
    expect(new Uint8Array(result)).toEqual(bytes);
  });
});
