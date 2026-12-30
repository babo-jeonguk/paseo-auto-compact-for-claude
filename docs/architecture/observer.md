# Observer service

[Source](../../server/observer/observer.ts)

## Features

- Prepares or reuses a compatible observer for an [interactive session](../runtime.md#session-setup). Tracks which launch can receive a plugin command.
- Reads the activity ledger, derives [cache evidence](../runtime.md#cache-evidence) from usage metadata and exposes request, receipt and recovery operations.
- Keeps launch cleanup separate from operation history cleanup. See `docs/development.md` for the observer build procedure.

## Relationships

- **[Claude Mod](mod.md)** — Provides the embedded code and launch environment through the open request and publishes prepared requests in launch files.
- **[State](state.md)** — Uses the shared data layout and activity identity helpers to locate and compare evidence.
- **[Runtime services](runtime.md)** — Requests bounded file access, durable writes and reporting of Mod faults.
- **[Shared contracts](shared.md)** — Uses the observer record formats and queue primitives shared with the Mod.
