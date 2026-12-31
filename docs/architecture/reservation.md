# Scheduler

[Source](../../server/reservation/)

## Features

- Combines turn hooks and periodic observation to identify new replies and [schedule automatic work](../runtime.md#automatic-compaction).
- Serializes changes to conversation switches, skips and reservations. Produces status rows and scopes reads and actions to the caller.
- Separates a cancellable countdown from an accepted operation that must be tracked to an outcome.

## Relationships

- **[Paseo gateway](gateway.md)** — Requests listings, fresh observations, readiness checks and recovery of leftover preparations.
- **[Compaction](operations.md)** — Supplies candidates for policy checks, submits accepted work and triggers reconciliation and history cleanup.
- **[State](state.md)** — Reads and saves conversation state and subscribes to changes for conversation events.
- **[Observer service](observer.md)** — Schedules pruning of old launches and supplies receipt cleanup callbacks to the history sweep.
- **[Runtime services](runtime.md)** — Sets time limits on reads and reports failures by conversation.
- **[Shared contracts](shared.md)** — Uses the shared queue and operation status rules when coordinating work.
