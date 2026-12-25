# Development

## Set up a checkout

Use Git and Node.js 24 or later. Run the remaining commands from the repository root.

```sh
git clone https://github.com/babo-jeonguk/paseo-auto-compact-for-claude.git
cd paseo-auto-compact-for-claude
npm ci --ignore-scripts
```

## Execution

Paseo loads two entries. [The client](../index.client.tsx) presents the controls. [The server](../index.server.ts) observes activity and runs compaction even when the conversation view is closed.

```text
Paseo app             Paseo daemon                 Claude session

Controls -- actions --> Plugin server -- /compact --> Claude Code
Settings <-- status ---       ^                           |
                              |                           v
                              +-------- activity ---- Observer Mod
```

The observer runs inside Claude Code. It reports activity and checks compaction requests. Paseo owns the session and delivers the command. See the [runtime contract](runtime.md) for scheduling, outcomes and recovery.

### Where to make a change

Arrows below show import direction. A module can import a lower layer along its path, including types. The two entry points connect the independent branches.

```text
server/                                  client/

reservation              paseo           conversation     settings
     |                     |                   |             |
     v                     v                   +------+------+
compaction              observer                      |
     |                     |                          v
     +----------+----------+                         sync
                |                                     |
                v                                     v
              state                                 common
                |
                v
             runtime
```

- **Server policy** belongs in `reservation/` for scheduling and status, or `compaction/` for individual operations. Keep host and Claude integration in `paseo/` and `observer/`. The branches share durable records and contracts through `state/`. General services such as clocks and logging live in `runtime/`.
- **Client views** belong in `conversation/` or `settings/`. Put discovery and refresh behavior in `sync/` and reusable presentation utilities in `common/`.
- **Shared contracts** used across environments belong in [shared/](../shared/). The client and server can both import from it. Neither imports the other, and shared modules depend on neither.

When adding a layer, update the import boundaries in [ESLint](../eslint.config.mjs). Keep unit tests beside the module they cover. Use [tests/](../tests/) for cross-module tests, shared fixtures and external suites.

## Local installation

Point the Paseo CLI at an isolated development daemon. Install the checkout once.

```sh
paseo plugin install .
```

Follow the [observer procedure](#observer-changes) if its inputs changed. Use the [check selection guide](testing.md#choose-the-checks) for the rest of the edit.

```text
Observer inputs --> Rebuild and check compatibility --+
                                                      v
Other plugin code -----------------------------> Run local checks
                                                      |
                                                      v
                                               Reload the plugin
                                                      |
                                                      v
                                      Reopen if the observer changed
```

Reload the plugin on the same daemon.

```sh
paseo plugin reload auto-compact-for-claude
```

A running Claude session keeps its original observer until reopened. Exercise the affected controls in Paseo.

## Observer changes

The plugin embeds the observer. Changes to [its source](../server/observer/observer-source.mjs), the shared modules it imports or the [generator](../scripts/build-observer.mjs) can change the build identity.

1. Run `npm run build:observer` from the repository root. Keep LF endings and include the regenerated [asset](../server/observer/observer-assets.generated.ts) with its inputs.
2. If the build ID changed, add the new ID to `READABLE_BUILDS` in the [observer tests](../server/observer/observer.test.ts). Keep the previous ID in `compatibleBuilds` in the [ledger reader](../server/observer/observer-ledger.ts) while its format remains compatible. For a breaking change, follow the [upgrade requirements](../CODING_STANDARDS.md#generated-and-checked-files).
3. Run the [observer checks](testing.md#focused-edit-checks). Confirm that the generated asset matches its inputs and sessions on supported older builds remain readable.

## Packaging and releases

Before packaging, [choose the checks](testing.md#choose-the-checks) for the change. For a blocked native run, see [test cleanup](testing.md#reports-and-failure-handling).

### Inspect the package

```sh
npm run check:observer
npm pack --dry-run --ignore-scripts
```

Check that the committed observer is current and the package includes the plugin entries, source, documentation and assets. Resolve relative links to files and assets within the public repository. Use absolute URLs for external public sources. Skipping package scripts lets you inspect the checkout without regenerating files.

Distribute through GitHub Releases. Keep the version in `package.json` and `package-lock.json` aligned and prefix the release tag with `v`. The private package flag prevents npm publication. Paseo can install a published Git tag using `--ref`.
