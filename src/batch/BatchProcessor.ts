import type { RequestContext, FetchOptions } from '../types';
import type { SafeFetch } from '../core/SafeFetch';
import { SafeFetchError } from '../errors';
import { mergeHeaders } from '../utils/helpers';

interface BatchRequest {
  ctx: RequestContext;
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  signal?: AbortSignal;
  cleanup?: () => void;
}

export class BatchProcessor {
  private pending = new Map<string, BatchRequest[]>();
  private flushing = new Set<string>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private maxWaitMs: number;

  constructor(maxWaitMs?: number) {
    this.maxWaitMs = maxWaitMs ?? 0;
  }

  setMaxWaitMs(maxWaitMs?: number): void {
    this.maxWaitMs = maxWaitMs ?? 0;
  }

  async add(key: string, ctx: RequestContext, instance: SafeFetch): Promise<any> {
    // Вспомогательная функция для настройки AbortSignal на элементе очереди
    const setupAbort = (item: BatchRequest, reject: (reason?: any) => void) => {
      if (ctx.controller.signal.aborted) {
        reject(new SafeFetchError('Request cancelled', { isAbort: true, request: ctx.request }));
        return false;
      }

      const onAbort = () => {
        this.removeFromQueue(key, item);
        reject(new SafeFetchError('Request cancelled', { isAbort: true, request: ctx.request }));
      };

      ctx.controller.signal.addEventListener('abort', onAbort, { once: true });
      item.signal = ctx.controller.signal;
      item.cleanup = () => ctx.controller.signal.removeEventListener('abort', onAbort);
      return true;
    };

    if (this.flushing.has(key)) {
      return new Promise((resolve, reject) => {
        const list = this.pending.get(key) || [];
        const item: BatchRequest = { ctx, resolve, reject };

        // Обработка отмены для элемента, добавленного во время отправки пакета.
        // Новый таймер не нужен: текущий flush перепланирует очередь в finally.
        if (!setupAbort(item, reject)) return;

        list.push(item);
        this.pending.set(key, list);
      });
    }

    return new Promise((resolve, reject) => {
      const list = this.pending.get(key) || [];
      const item: BatchRequest = { ctx, resolve, reject };

      // Настраиваем прерывание по сигналу отмены
      if (!setupAbort(item, reject)) return;

      list.push(item);
      this.pending.set(key, list);

      // Ждём столько, сколько попросил первый запрос этой группы.
      this.scheduleFlush(key, instance, ctx.options.batchMaxWaitMs);
    });
  }

  private scheduleFlush(key: string, instance: SafeFetch, waitMs?: number) {
    if (this.timers.has(key)) return;

    const wait = Math.max(0, waitMs ?? this.maxWaitMs);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.flush(instance, key);
    }, wait);

    this.timers.set(key, timer);
  }

  private async flush(instance: SafeFetch, key: string) {
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(key);
    }

    const requests = this.pending.get(key);
    if (!requests || requests.length === 0) {
      this.pending.delete(key);
      return;
    }

    this.pending.delete(key);
    this.flushing.add(key);

    try {
      const first = requests[0]!;
      const { url, options } = first.ctx;
      const { batchKey, batchMaxWaitMs, signal: _signal, ...batchOptions } = options;

      const batchBody = {
        batch: requests.map(r => {
          // Сериализация Headers, если они представлены инстансом класса Headers
          let serializedHeaders: any = r.ctx.options.headers;
          if (serializedHeaders instanceof Headers) {
            const obj: Record<string, string> = {};
            serializedHeaders.forEach((value, k) => { obj[k] = value; });
            serializedHeaders = obj;
          }

          return {
            url: r.ctx.url,
            method: r.ctx.options.method ?? 'GET',
            headers: serializedHeaders,
            body: r.ctx.options.body,
          };
        }),
      };

      const mergedBatchOptions: FetchOptions = {
        ...batchOptions,
        method: 'POST',
        body: JSON.stringify(batchBody),
        headers: mergeHeaders(batchOptions.headers, { 'Content-Type': 'application/json' }),
        batch: false,
        // Внутренний запрос всегда должен вернуть данные, а не envelope/Response.
        returnMeta: false,
        raw: false,
        parse: 'json',
        context: {
          ...batchOptions.context,
          __batchKey: key,
        },
      };

      const response = await instance.request(url, mergedBatchOptions);

      let parsedResponse = response;
      if (typeof parsedResponse === 'string') {
        try {
          parsedResponse = JSON.parse(parsedResponse);
        } catch {
          // Оставляем как текст
        }
      }

      let dataArray: any[];
      if (Array.isArray(parsedResponse)) {
        dataArray = parsedResponse;
      } else if (parsedResponse && typeof parsedResponse === 'object' && Array.isArray((parsedResponse as any).data)) {
        dataArray = (parsedResponse as any).data;
      } else {
        throw new SafeFetchError('Batch response must be an array or contain "data" array');
      }

      if (dataArray.length !== requests.length) {
        throw new SafeFetchError(
          `Batch response length mismatch: expected ${requests.length}, got ${dataArray.length}`
        );
      }

      for (let i = 0; i < requests.length; i++) {
        const req = requests[i]!;

        // Сначала снимаем обработчик, чтобы предотвратить гонку утечек
        if (req.cleanup) req.cleanup();

        if (req.signal?.aborted) {
          req.reject(new SafeFetchError('Request cancelled', { isAbort: true, request: req.ctx.request }));
          continue;
        }

        const item = dataArray[i];

        if (item === undefined) {
          req.reject(new SafeFetchError(`Batch response item ${i} is missing`));
          continue;
        }

        // Сохраняем по-элементные статусы/ошибки, если сервер их вернул.
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const itemObject = item as any;
          const status = Number(itemObject.status);
          const hasStatus = Number.isFinite(status);

          if (hasStatus || itemObject.error !== undefined) {
            req.ctx.metadata.batch = {
              index: i,
              ...(hasStatus ? { status } : {}),
              ...(itemObject.error !== undefined ? { error: itemObject.error } : {}),
            };
          }
        }

        req.resolve(item);
      }
    } catch (err) {
      for (const req of requests) {
        // Гарантированная очистка слушателей при падении
        if (req.cleanup) req.cleanup();
        req.reject(err);
      }
    } finally {
      this.flushing.delete(key);

      // Запросы, пришедшие во время отправки, образуют следующий пакет.
      const remaining = this.pending.get(key);
      if (remaining && remaining.length > 0) {
        this.scheduleFlush(key, instance, remaining[0]?.ctx.options.batchMaxWaitMs);
      }
    }
  }

  private removeFromQueue(key: string, item: BatchRequest): void {
    const list = this.pending.get(key);
    if (!list) return;
    const index = list.indexOf(item);
    if (index !== -1) list.splice(index, 1);
    if (list.length === 0) this.pending.delete(key);
  }
}
