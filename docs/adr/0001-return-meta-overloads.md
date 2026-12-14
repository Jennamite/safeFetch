# ADR-1. Перегрузки `returnMeta`

- Статус: принято
- Дата: 2026-12-14

## Контекст

`FetchOptions.returnMeta` исторически делал тип результата широким:
`Promise<T | FetchResult<T>>` даже там, где `returnMeta` не передан.

## Решение

Использовать overload'ы:

```ts
type BaseOptions = Omit<FetchOptions, 'returnMeta'>;

interface SafeFetchInstance {
  <T = any>(url: string, options?: BaseOptions & { returnMeta?: false }): Promise<T>;
  <T = any>(url: string, options: BaseOptions & { returnMeta: true }): Promise<FetchResult<T>>;
  <T = any>(url: string, options: FetchOptions): Promise<T | FetchResult<T>>;
}
```

Третий overload нужен для переменных типа `FetchOptions`, где `returnMeta` —
`boolean`, а не литерал. `returnMeta` остаётся в `FetchOptions` для обратной
совместимости.

## Последствия

- Без `returnMeta` TypeScript выводит `Promise<T>`, без ручного приведения.
- `returnMeta: true` даёт `Promise<FetchResult<T>>`.
- Динамические опции остаются честным union.
- Отдельный `getMeta()` не вводится; это возможный путь для будущего мажора.
