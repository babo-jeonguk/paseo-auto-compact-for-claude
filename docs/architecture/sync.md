# Client sync

[Source](../../client/sync/)

## Features

- Discovers conversations from Paseo directory and status signals, including changes after [reconnect](../runtime.md#refresh-and-reconnect).
- Selects queries to refresh for a host-wide change or a change to a specific conversation.

## Relationships

- **[Server entry](server.md)** — Opens state and conversation subscriptions through [state events](../../client/sync/state-events.ts).
- **[Client utilities](common.md)** — Requests refresh delays and reports subscription or refresh failures.
- **[Shared contracts](shared.md)** — Checks provider identity and eligibility before offering controls.
