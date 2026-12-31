# Server entry

[Source](../../index.server.ts)

## Features

- Registers settings, lifecycle hooks, RPC handlers and subscriptions. A periodic timer keeps automation running when the app is closed.
- Applies a common [error boundary](../runtime.md#diagnostics) to requests and subscriptions and releases acquired resources on shutdown or failed startup.

## Relationships

- **[Paseo gateway](gateway.md)** — Supplies the host service, attaches hook connections and obtains account-scoped callers.
- **[Observer service](observer.md)** — Starts an [interactive open](../runtime.md#session-setup) and passes the provider decision for launch preparation.
- **[Scheduler](reservation.md)** — Routes turn events, invalidations, settings changes, ticks and caller-scoped requests to the scheduler.
- **[State](state.md)** — Creates the store and connects saves and settings changes to subscriptions.
- **[Runtime services](runtime.md)** — Creates the reporter and durable writer, then closes and drains writes during teardown.
- **[Shared contracts](shared.md)** — Registers the settings, request and subscription definitions and checks provider configuration.
