# Claude Mod

[Source](../../server/observer/observer-source.mjs)

## Features

- Tracks ordinary activity and pending input from Claude events. Checks [request isolation](../runtime.md#request-isolation) when a compaction command arrives.
- Observes command progress and context reset to distinguish completion from an unconfirmed result.

## Relationships

- **Observer service** — Writes launch activity, heartbeat, faults and operation receipts for the daemon to read.
- **[Shared contracts](shared.md)** — Uses the embedded turn tracker, request parsers and queue to interpret events and serialize saves.
