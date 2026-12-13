# Integration tests

Эти тесты ходят в реальную сеть (JSONPlaceholder) и по умолчанию **пропускаются**.

Запуск:

```bash
# PowerShell
$env:SAFE_FETCH_INTEGRATION = "1"; pnpm test:integration

# bash
SAFE_FETCH_INTEGRATION=1 pnpm test:integration
```

Обычный `pnpm test` / `pnpm test:unit` не должен требовать интернета.
