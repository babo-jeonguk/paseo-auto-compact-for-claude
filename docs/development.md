# Development

## Set up a checkout

Use Git and Node.js 24 or later. Run the remaining commands from the repository root.

```sh
git clone https://github.com/babo-jeonguk/paseo-auto-compact-for-claude.git
cd paseo-auto-compact-for-claude
npm ci --ignore-scripts
```

Use the [architecture map](architecture/architecture.md) to locate the modules involved in a change. Keep unit tests beside the module they cover. Use [tests/](../tests/) for cross-module tests, shared fixtures and external suites.

## Local installation

Point the Paseo CLI at an isolated development daemon. Install the checkout once.

```sh
paseo plugin install .
```

Follow the [observer procedure](#observer-changes) if its inputs changed. Use the check selection guide in `docs/testing.md` for the rest of the edit.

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
2. If the build ID changed, add the new ID to `READABLE_BUILDS` in the [observer tests](../server/observer/observer.test.ts). Keep the previous ID in `compatibleBuilds` in the [ledger reader](../server/observer/observer-ledger.ts) while its format remains compatible. For a breaking change, follow the upgrade requirements in `CODING_STANDARDS.md`.
3. Run the observer checks in `docs/testing.md`. Confirm that the generated asset matches its inputs and sessions on supported older builds remain readable.

## Packaging and releases

Before packaging, choose the checks in `docs/testing.md` for the change. For a blocked native run, see test cleanup in `docs/testing.md`.

### Inspect the package

```sh
npm run check:observer
npm pack --dry-run --ignore-scripts
```

Check that the committed observer is current and the package includes the plugin entries, source, documentation and assets. Resolve relative links to files and assets within the public repository. Use absolute URLs for external public sources. Skipping package scripts lets you inspect the checkout without regenerating files.

Distribute through GitHub Releases. Keep the version in `package.json` and `package-lock.json` aligned and prefix the release tag with `v`. The private package flag prevents npm publication. Paseo can install a published Git tag using `--ref`.
