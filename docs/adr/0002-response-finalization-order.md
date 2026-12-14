# ADR-2. Порядок финализации ответа

- Статус: принято
- Дата: 2026-12-14

## Контекст

`parse`, `raw`, `returnMeta` и `validateStatus` должны работать одинаково для
сети, кэша, дедупликации и batch. Если finalize стоит ниже этих слоёв, каждый
источник начинает дублировать логику и расходиться в поведении.

## Решение

`ResponseMiddleware` располагается выше `dedupe`, `batch` и `cache`:

```text
hooks (error, before, after)
telemetry
user middleware (api.use)
polling
mutationInvalidation
timeout
concurrency
query
body
response/finalize       <-- validateStatus, parse, returnMeta
dedupe
batch
cache                   <-- сырой Response/body
fetch                   <-- транспорт
```

`prepend` остаётся самым внешним слоем для обратной совместимости.

## Последствия

- Каждый запрос финализируется по собственным опциям, даже если ответ пришёл из
  общего кэша или batch.
- `returnMeta`, `raw` и `parse` не входят в ключ кэша.
- Пользовательские middleware видят запрос до отправки и вызываются на hit.
