# Paseo gateway

[Source](../../server/paseo/)

## Features

- Distinguishes the requesting account from the plugin service when reading agents or sending commands under [host access rules](../runtime.md#access).
- Uses Paseo’s agent send API for `/compact` with the operation ID as message ID. Tracks command boundaries in the live timeline and recent history.

## Relationships

- **[Observer service](observer.md)** — Requests launch and activity checks, prepares a request before dispatch, reads receipts and results, and retires preparations.
- **[Runtime services](runtime.md)** — Applies deadlines to host calls and signals when the host answers.
- **[Shared contracts](shared.md)** — Checks provider and conversation eligibility and classifies host responses.
- **[State](state.md)** — Compares observed activity with the expected target using the [state model](../../server/state/model.ts).
