# Testing

Start with the [development setup](development.md#set-up-a-checkout). Run commands from the repository root. Use Windows Node to verify Windows behavior. WSL tests Linux. In PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.

## Choose the checks

Select every applicable row. Separate what you can prove in the checkout from what needs a CI run or an installed release.

```text
Verification
  +-- Local edits ----------> Check the diff and affected behavior
  +-- Pull request ---------> Verify CI on the current head
  +-- Release or upgrade ---> Verify the installed plugin and apps
```

| When | What to verify |
| --- | --- |
| Any edit | Run `git diff --check`. For documentation, check affected links, anchors and claims against their sources. |
| Code or tests | Run [focused checks](#focused-edit-checks) for each affected area. |
| Observer inputs | Follow [observer changes](development.md#observer-changes) before testing the generated build. |
| Manifest, entry points, bundled code, `tsconfig.json` or Paseo pins | Run [bundle compatibility](#bundle-compatibility). |
| UI or observer behavior | [Reload the checkout](development.md#local-installation) and exercise the affected screen. |
| Pull request | Apply the [CI criteria](#ci). For Paseo or Claude interactions, inspect the native simulation logs for each version. |
| Release | Require Check and all [Release E2E jobs](../tests/e2e/README.md#release-e2e) to pass on the same candidate. |
| Paseo upgrade | Run [install, desktop and Android E2E](#install-and-upgrade-e2e) in addition to CI. |

## Fast feedback and isolated runs

### Focused edit checks

Replace the file arguments with the paths affected by your edit. For a rebuilt observer, run `npm run check:observer` and include `server/observer/observer.test.ts` among the affected tests.

```sh
npx --no-install eslint --max-warnings 0 --no-warn-ignored <changed-files>
npm run typecheck
npm run test:focused -- <affected-test-files>
```

For example, `npm run test:focused -- server/observer/cache.test.ts` runs the cache tests. Use `npm run check` for the full local fast suite. CI runs it with the newest SDK on each system. The other SDK versions run `npm run check:sdk`, which leaves out the slow [tooling tests](../tests/support/unit-files.mjs) no SDK version changes.

### Pinned tools

Install the pinned tools once for bundle checks, native simulation and E2E. Repeat after changing their lockfile.

```sh
npm ci --prefix tests/simulation --ignore-scripts
```

### Bundle compatibility

With the [pinned tools](#pinned-tools) installed, run `npm run test:bundle`. It compiles the plugin and loads the server bundle with each pinned Paseo version, including prereleases. It does not start a Claude session.

### Native simulation

Install the [pinned tools](#pinned-tools), then choose the source you want to test. For a single version, the commands below use the minimum supported Paseo release as an example.

| Source | Command |
| --- | --- |
| Current checkout, one version | `npm run test:simulation:0.16.2` |
| Current checkout, all stable pins | `npm run test:simulation` |
| Committed snapshot, one version | `npm run test:snapshot -- --suite simulation --paseo 0.16.2` |
| Committed snapshot, fast checks and full native matrix | `npm run test:release` |

Snapshot runs require Git, a clean checkout and installed root and simulation dependencies matching the selected lockfiles. Use `--ref <commit>` to select another revision. The snapshot stays fixed while the original checkout changes. Both snapshot commands are optional diagnostics. Neither runs the app or upgrade suites.

## What is real and what is simulated

```text
Isolated home and settings                         Loopback only
+-------------------------------------------+      +-----------------+
| Paseo daemon + plugin <--> Claude Code    |----->| Synthetic model |
|                            + observer     |<-----| responses       |
+-------------------------------------------+      +-----------------+
```

The native suite uses real executables, transcripts, plugin state and timers. It requires local port access and no Claude login. Existing conversations and provider settings stay separate.

### Covered behavior

The [native scenarios](../tests/simulation/scenarios.mjs) exercise scheduling, manual compaction, overlapping input, operation identity and recovery against the [runtime contract](runtime.md). The suite checks configured reservation times, then uses short real waits for automatic execution and downtime. Retention checks age isolated records.

### Known limits

These runs cannot establish actual cache retention, usage savings, summary quality or behavior over a full default idle interval. Native simulation does not render the app. Capability-dependent skips are recorded separately from passes. See the [version policy](../tests/simulation/paseo-versions.mjs) for required checks.

## Focused integration checks

The Check workflow runs restart and lifecycle diagnostics weekly on Linux with the oldest and newest stable pins. [Release E2E](../tests/e2e/README.md#release-e2e) runs browser validation on release candidates and qualifying pull requests.

### Restart and browser reconnect checks

Run the full suite on **Linux** with the pinned tools and a local Chromium executable. It checks graceful shutdown, forced termination and browser reconnection without a page reload.

```sh
node --no-maglev tests/simulation/restart-reconnect.mjs \
  --browser /absolute/path/to/chromium
```

This suite’s interruption and recovery checks require Linux, including `--suite graceful-recovery` for resuming an ordinary turn after an orderly stop. On other platforms, select `--suite browser` or `--suite hooks`. Report forced termination as unverified unless a Linux run exercised it.

### Browser validation

Check the packaged web client’s controls and result recovery in Chromium. Supply both browser dependencies.

```sh
node --no-maglev tests/simulation/browser.mjs --paseo 0.16.2 \
  --playwright /absolute/path/to/playwright-core/index.mjs \
  --browser /absolute/path/to/chromium \
  --report-dir /absolute/path/to/results
```

### Session reopening and idle cleanup

Use `reload` for manual compaction after a reload, `automatic` for a scheduled compaction and `cleanup` for idle closure and resume. Cleanup accelerates the idle clock and sweep interval.

```sh
node --no-maglev tests/simulation/lifecycle.mjs reload
node --no-maglev tests/simulation/lifecycle.mjs automatic
node --no-maglev tests/simulation/lifecycle.mjs cleanup
```

## Install and upgrade E2E

Use the [E2E guide](../tests/e2e/README.md) for prerequisites, ref selection and platform commands. These suites install from GitHub, so local edits are outside their coverage.

| Suite | Evidence |
| --- | --- |
| `test:e2e` | Released plugin installation, upgrade, rollback and re-upgrade |
| `test:e2e:desktop` | Released desktop app and its bundled daemon |
| `test:e2e:android` | Released Android app connected to an isolated daemon |

## Reports and failure handling

Start with the report path printed by the runner. Native simulations use `test-results/<platform>-<arch>/paseo-<version>/`. Snapshots use `test-results/snapshots/<sha>-<timestamp>/`. Keep separate report directories when comparing attempts.

1. Check the platform, versions and source fingerprints in `report.json`. For snapshots, confirm the commit in `snapshot.json`.
2. Check setup, individual results and cleanup. A failed prerequisite or resource leak fails the run even if every executed scenario passed. Use `junit.xml` to distinguish failures from skipped or unrun cases.
3. Inspect the daemon logs and the retained temporary directory for a failed or interrupted run. Investigate missing or unexpected plugin reports before rerunning.

The in-memory log check requires a continuous log from each observed daemon. It cannot cover shutdown messages or reliably detect a supervisor replacing a worker. Desktop checks also compare the stopped daemon’s log with its live output. No check can detect every message dropped before recording.

Local native runs share one slot across worktrees. If occupied, inspect the PID in the reported lock directory. After a crash, stop only your own surviving test processes and remove a stale lock only once they are gone.

## Options and version updates

Use `npm run test:simulation:0.16.2 -- --help` for single-version options, including executable overrides, platform assertions and report paths.

- **Paseo** — Update the [tool alias](../tests/simulation/package.json), [version list](../tests/simulation/paseo-versions.mjs) and corresponding [npm script](../package.json). Keep the declared minimum in the matrix. Give a beta alongside a stable release its own script.
- **Claude Code** — Update the native package pin in the same tools manifest. The [update workflow](../.github/workflows/claude-code-update.yml) also tests candidates against the stable matrix.

Regenerate the tools lockfile with `npm install --prefix tests/simulation --ignore-scripts`. For stable Paseo changes or stale SDK locks after root dependency changes, run `npm run sdk-locks:generate` with Node 24 and its npm. Review dependency changes and include the corresponding locks. Verify the simulation logs for the intended versions on Linux and Windows, and for the newest one on macOS.

## CI

[Check](../.github/workflows/check.yml) runs on pull requests, pushes to main, weekly and by manual dispatch. A new push to main or to a PR cancels the previous Check run for main or that same PR, respectively. Weekly and manual runs are independent. Review the run for the current head, including native simulation logs and any changed steps.

```text
Check
  +-- One job per stable pin on Linux and Windows, newest pin on macOS
        +-- Fast SDK checks
        +-- Bundle checks ------ All pinned compilers, in the newest pin's jobs
        +-- Native simulation
```

A failed step leaves the job red, and the independent steps after it still run. Open the failed step to see which check it was.

The weekly run adds the [restart and browser](#restart-and-browser-reconnect-checks), [session reopening](#session-reopening-and-idle-cleanup) and [upgrade](#install-and-upgrade-e2e) suites on Linux with the oldest and newest pins. To run them on a branch, dispatch Check with the `weekly` profile. The separate Release E2E workflow runs full upgrades, desktop, Android and web.

**Ordinary pull requests.** Use the `gate` job. When only macOS is missing because no runner picked it up, the [retry workflow](../.github/workflows/retry-macos.yml) can request one rerun. If GitHub confirms two consecutive unassigned attempts for the same lane and every other job passed, the gate can pass with **macOS unverified** even when the workflow appears failed. Record the gap across the macOS fast, bundle and simulation checks. A test failure, cancellation after starting or missing evidence blocks the exception.

**Releases.** Every job must pass on the candidate main commit, release PR and release merge commit. A macOS coverage warning is insufficient.
