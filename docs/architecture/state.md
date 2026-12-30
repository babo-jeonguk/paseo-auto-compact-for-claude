# State

[Source](../../server/state/)

## Features

- Defines the [data layout](../../server/state/data-layout.ts), activity keys and operation identities used across server modules.
- Decodes existing records, caches state and handles [uncertain writes](../runtime.md#persistence-and-shutdown).
- Identifies affected conversations on save and supports broader invalidation when settings change.

## Relationships

- **[Runtime services](runtime.md)** — Requests file reads and durable publication of state and reports storage faults.
- **[Shared contracts](shared.md)** — Validates stored operations against the shared schemas and derives their public status.
