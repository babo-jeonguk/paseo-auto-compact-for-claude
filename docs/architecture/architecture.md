# Architecture

Auto Compact for Claude runs in the Paseo app, the Paseo daemon and a Claude Code Mod. The daemon owns scheduling. Closing the app leaves automatic compaction running.

## Modules

| Module | Responsibility |
| --- | --- |
| [Client entry](client.md) | Installs the plugin surfaces in the Paseo app. |
| [Conversation controls](conversation.md) | Shows live controls or a closed conversation’s saved outcome. |
| [Settings screen](settings.md) | Edits automation defaults and shows scheduled counts by provider. |
| [Client sync](sync.md) | Keeps discovery and cached views aligned with host and plugin events. |
| [Client utilities](common.md) | Supplies presentation, timing and diagnostic helpers to the app. |
| [Server entry](server.md) | Connects the Paseo daemon to plugin work and owns its lifetime. |
| [Scheduler](reservation.md) | Decides when a reply warrants a reservation and what status callers see. |
| [Compaction](operations.md) | Tracks an automatic or manual operation from admission through recovery. |
| [Paseo gateway](gateway.md) | Combines host state and native evidence and delivers commands through Paseo. |
| [Observer service](observer.md) | Manages the files that connect a daemon instance to Claude launches. |
| [Claude Mod](mod.md) | Observes ordinary turns and checks compaction inside Claude Code. |
| [State](state.md) | Owns saved plugin records, their identities and change notifications. |
| [Runtime services](runtime.md) | Provides clocks, file operations, deadlines and reporting for the daemon. |
| [Shared contracts](shared.md) | Defines the vocabulary and reusable rules that cross execution environments. |

## Relationships

The first path traces a manual request through preparation and observation. The gateway sends `/compact` through Paseo. The Mod checks it inside Claude Code. The map includes injected services, RPCs and files. It omits return values, type-only imports and external host APIs.

```text
Client entry --> Conversation controls --> Server entry --> Scheduler
                                                               |
                                                               v
Claude Mod <--> Observer service <-- Paseo gateway <------- Compaction

Client entry          --> Settings screen, Client utilities, Server entry, Shared contracts
Conversation controls --> Client sync, Client utilities, Shared contracts
Settings screen       --> Client sync, Client utilities, Server entry, Shared contracts
Client sync           --> Server entry, Client utilities, Shared contracts
Client utilities      --> Shared contracts

Server entry          --> Paseo gateway, Observer service, State, Runtime services, Shared contracts
Scheduler             --> Paseo gateway, State, Observer service, Runtime services, Shared contracts
Compaction            --> State, Observer service, Runtime services, Shared contracts
Paseo gateway         --> State, Runtime services, Shared contracts
Observer service      --> State, Runtime services, Shared contracts
Claude Mod            --> Shared contracts
State                 --> Runtime services, Shared contracts
Runtime services      --> Shared contracts
```

## Import boundaries

The [client](../../index.client.tsx) and [server](../../index.server.ts) entries connect their respective modules. The client and server import shared code independently. Shared code imports neither side.

Within each side, [ESLint](../../eslint.config.mjs) defines the permitted folder imports, including types. Update `folderImports` when introducing a layer. A runtime connection can cross an import boundary through an injected interface. The operation worker receives a sender from the server wiring and can request dispatch without importing the Paseo gateway.
