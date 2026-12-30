# Client entry

[Source](../../index.client.tsx)

## Features

- Registers a Settings screen and conversation controls with a shared error reporter.
- Releases both registrations when Paseo unloads the client.

## Relationships

- **[Conversation controls](conversation.md)** — Passes the host client and reporter to the control installer.
- **[Settings screen](settings.md)** — Supplies the registered screen with surface props and the reporter context.
- **[Client utilities](common.md)** — Provides the transport for reporting client defects.
- **[Server entry](server.md)** — Forwards client defect reports through the plugin RPC boundary.
- **[Shared contracts](shared.md)** — Uses the defect report definition to address the server handler.
