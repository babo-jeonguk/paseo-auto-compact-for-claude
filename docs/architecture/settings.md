# Settings screen

[Source](../../client/settings/)

## Features

- Saves global and provider switches, token threshold and idle delay through Paseo settings using the revision the user edited.
- Groups scheduled conversations by provider. Offers a retry when the [listing fails](../runtime.md#refresh-and-reconnect).

## Relationships

- **[Client sync](sync.md)** — Subscribes to state changes for the host whose list is visible.
- **[Client utilities](common.md)** — Requests input formatting and refresh timing.
- **[Server entry](server.md)** — Requests the conversation list through [listRpc](../../shared/rpc.ts). Settings edits go directly to Paseo.
- **[Shared contracts](shared.md)** — Reads the setting definitions, defaults and numeric limits used to validate edits.
