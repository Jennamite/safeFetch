import type { TelemetryEvent } from '../types';

type TelemetryListener = (event: TelemetryEvent) => void | Promise<void>;

export class Telemetry {
  private listeners = new Set<TelemetryListener>();

  /**
   * Добавляет слушатель событий телеметрии.
   * Возвращает функцию для удаления слушателя.
   */
  on(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Удаляет слушатель.
   */
  off(listener: TelemetryListener): void {
    this.listeners.delete(listener);
  }

  /**
   * Отправляет событие всем слушателям без блокировки вызывающего кода.
   *
   * Реализация намеренно на микрозадачах: порядок request → response/error
   * сохраняется, слушатели всё ещё не задерживают сетевой запрос, но
   * макрозадачи (setTimeout) больше не держат процесс живым.
   */
  emit(event: TelemetryEvent): void {
    for (const listener of this.listeners) {
      queueMicrotask(() => {
        try {
          const result = listener(event);
          if (result && typeof result.catch === 'function') {
            result.catch(() => {
              // Игнорируем внутренние ошибки слушателей
            });
          }
        } catch {
          // Игнорируем синхронные ошибки слушателей
        }
      });
    }
  }
}
