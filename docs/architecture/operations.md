# Compaction

[Source](../../server/compaction/)

## Features

- Evaluates dispatch policy and tracks [operation identity](../runtime.md#acceptance-and-identity) independently of the countdown.
- Distinguishes an unsent request from one that may have reached Claude. Uses [completion evidence](../runtime.md#completion-evidence) to resolve uncertain work without sending twice.
- Applies [retention](../runtime.md#history-retention) to completed operations and receipts.

## Relationships

- **[Paseo gateway](gateway.md)** — Requests a send or inspection through the supplied sender and releases preparations when safe.
- **[State](state.md)** — Uses the store and identity helpers to persist transitions and resolve duplicate requests.
- **[Observer service](observer.md)** — Requests receipt deletion and orphan sweeps through the supplied cleanup callbacks.
- **[Runtime services](runtime.md)** — Bounds waits and reports late failures.
- **[Shared contracts](shared.md)** — Uses common operation result and pending-state rules.
