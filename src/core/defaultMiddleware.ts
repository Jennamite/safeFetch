import type { Middleware } from '../types';
import type { SafeFetch } from './SafeFetch';
import { timeoutMiddleware } from '../timeout/TimeoutMiddleware';
import { concurrencyMiddleware } from '../concurrency/ConcurrencyMiddleware';
import { queryMiddleware } from '../query/QueryMiddleware';
import { bodyMiddleware } from '../body/BodyMiddleware';
import { dedupeMiddleware } from '../dedupe/DedupeMiddleware';
import { batchMiddleware } from '../batch/BatchMiddleware';
import { cacheMiddleware, mutationInvalidationMiddleware } from '../cache/CacheMiddleware';
import { fetchMiddleware } from '../fetch/FetchMiddleware';
import { responseMiddleware } from '../response/ResponseMiddleware';
import { telemetryMiddleware } from '../telemetry/TelemetryMiddleware';
import { pollingMiddleware } from '../polling/PollingMiddleware';

export function defaultMiddleware(instance: SafeFetch): Middleware[] {
  return [
    // 1. Сквозные глобальные обертки (Должны гарантированно перехватывать все ошибки и успехи сверху вниз)
    telemetryMiddleware(instance.telemetry),
    pollingMiddleware(instance),
    mutationInvalidationMiddleware(instance.cache),

    // 2. Таймаут должен покрывать в том числе ожидание в очереди concurrency,
    // поэтому он стоит выше слоя конкурентности.
    timeoutMiddleware(),
    concurrencyMiddleware(instance.concurrencyController),

    // 3. Инфраструктурные слои подготовки данных
    queryMiddleware(),
    bodyMiddleware(),

    // 4. Оптимизационные слои (Дедупликация должна стоять ВЫШЕ кэша, чтобы перехватывать параллельные запросы)
    dedupeMiddleware(instance.dedupeManager),
    batchMiddleware(instance.batchProcessor, instance),

    // 5. Финализация ответа (parse/raw/returnMeta/validateStatus).
    // Стоит выше кэша, чтобы кэш хранил сырой Response, а не зависящий от опций ctx.data.
    responseMiddleware(),

    // 6. Кэш хранит сырое тело и отдаёт новый Response на каждый хит
    cacheMiddleware(instance.cache, instance),

    // 7. Исполнитель (Конечная точка пайплайна, дальше которой прохода по цепочке next() нет)
    fetchMiddleware(),
  ];
}
