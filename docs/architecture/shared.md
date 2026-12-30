# Shared contracts

[Source](../../shared/)

## Features

- Defines [RPC and subscription shapes](../../shared/rpc.ts), [settings](../../shared/settings.ts) and operation status helpers for both entries.
- Classifies conversations for discovery and execution. Closed conversations qualify only for history.
- Supplies the [observer protocol](../../shared/observer.ts) and ordinary-turn rules used in the embedded build.

## Relationships

This module has no outgoing plugin dependencies. Its callers supply the inputs and own the effects.
