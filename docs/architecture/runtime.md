# Runtime services

[Source](../../server/runtime/)

## Features

- Separates elapsed deadlines from stored wall-clock times and coordinates [shutdown](../runtime.md#persistence-and-shutdown) with pending file replacements.
- Groups failures and applies [diagnostic rules](../runtime.md#diagnostics) across startup, requests and teardown.

## Relationships

- **[Shared contracts](shared.md)** — Uses common error descriptions, cause handling and host error classification.
