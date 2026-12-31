# Conversation controls

[Source](../../client/conversation/)

## Features

- Shows the countdown, availability and [conversation status](../runtime.md#conversation-status) for the selected session.
- Tracks a manual submission by operation ID so the screen can look up its outcome after an interrupted response.

## Relationships

- **[Client sync](sync.md)** — Requests discovery and change notifications for the current host and conversation.
- **[Client utilities](common.md)** — Requests visibility, countdown timing, access messages and formatted values.
- **[Server entry](server.md)** — Reads the session, toggles automation, skips or restores a reservation and submits or looks up a manual operation through [RPC](../../shared/rpc.ts).
- **[Shared contracts](shared.md)** — Interprets pending and terminal results to decide whether to keep looking up an operation.
