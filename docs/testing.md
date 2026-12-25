# Repeatable Linux and Windows simulation

Use **Node 24+**. From this plugin's checkout, install its development dependencies once:

```sh
npm ci --ignore-scripts
```

During development, run the focused edit checks in [development](development.md#packaging-and-releases) and leave the full lint, unit and platform matrix to [CI](#ci).

In Windows PowerShell, `npm.cmd` works when execution policy blocks `npm.ps1`. Run with **Windows Node** to test Windows; WSL Node tests Linux. The runner records `process.platform`, architecture, OS release, Node/Claude/Paseo versions and hashes of the plugin it staged and of the harness.

Install the pinned native tools once with `npm ci --prefix tests/simulation --ignore-scripts` for Paseo **0.16.2**, **0.17.6**, **0.18.2**, **0.19.3**, **0.20.3** and **0.21.1**; `npm run test:bundle` requires them after the changes listed under [Fast feedback and isolated runs](#fast-feedback-and-isolated-runs), and optional local native simulation runs use them too. This needs network access and can take several minutes; later runs reuse them. Nothing is installed globally and no Claude login is required.

## What is real and what is simulated

Each simulation starts the selected stock **Paseo** version, by default the native **Claude Code** version pinned in `tests/simulation/package.json` (the options below can select another executable; the weekly [Claude Code update](#ci) installs a candidate release instead and passes `--expect-claude`, so a lane fails unless the native executable reports that version), and this checkout's actual plugin. The client handshake uses the selected toolchain's real version. Only model responses come from a synthetic loopback HTTP server. Native transcript creation, Mod loading, public RPC, settings persistence, process restart and automatic timers run normally. The fixture reports a 500k context to a 1M model so the real 400k threshold can be exercised without sending a huge prompt.

Each run uses temporary HOME/USERPROFILE, Claude settings, Paseo configuration, agents and ports. The native process receives a synthetic API key and a local model URL. Existing Paseo and Claude sessions/settings are not used. Successful runs stop their process trees and delete the temporary home. Failed runs retain the temporary path in `report.json` for diagnosis.

The automatic timer test first verifies real **55- and 50-minute reservation values**, then uses a one-minute idle setting and waits for the real server timer. A second one-minute wait checks that a reservation which elapsed while the plugin was stopped expires on recovery. There is no test-only product RPC and no edit to the plugin's stored reservation times.

## Restart and browser reconnect checks

The development SDK is the 0.16.2 minimum, and the SDK and native CI matrices test the versions listed under [CI](#ci). The focused restart/reconnect suite uses the 0.16.2 alias installed by the native tools above by default (`--paseo 0.20.3` selects that version), or a separate CLI directory:

```sh
npm install --prefix /tmp/auto-compact-paseo-0162 --ignore-scripts --no-audit --no-fund @getpaseo/cli@0.16.2
node --no-maglev tests/simulation/restart-reconnect.mjs \
  --tools /tmp/auto-compact-paseo-0162 \
  --browser /absolute/path/to/chromium
```

The suite checks completed-request deduplication after restart, interrupted compaction after graceful and forced shutdown, automatic recovery of a running ordinary turn after forced shutdown, actual `addHook` registration by an installed probe plugin, and rendered countdown/progress recovery after a browser connection outage. It uses a local forwarding proxy (`tests/simulation/proxy.mjs`) to disconnect only the browser while the daemon state changes, then reconnects the same document without reloading it. Model responses alone are synthetic.

Use `--suite interrupted|recovery|hooks|browser|restart` to narrow a run and `--report-dir /path/to/results` to preserve separate attempts. Reports include the hashes of the staged plugin and the harness, request counts, conversation/operation evidence, and browser screenshots. The forced-shutdown checks currently require Linux; a Windows invocation must not be reported as equivalent graceful/forced coverage. Desktop Electron and mobile reconnection are separate tests.

`--suite graceful-recovery` separately asserts that a running ordinary Claude turn is automatically resumed after the official `paseo daemon stop` command. In the initial Linux beta investigation this expectation failed: the running record became closed with `resumeOnStartup: false`, and no resume prompt reached the model. This diagnostic is separate from testing the plugin's protection against duplicate compaction and false success. The interrupted-compaction tests inspect the saved recovery eligibility and send an ordinary user message when the host did not retain an automatic recovery candidate.

On a heavily loaded machine, `--minimal-builtins` omits the released server's list of unrelated bundled provider/usage plugins through a test-only module loader. It does not replace the server, plugin runtime, native Claude, or web UI. The report explicitly records this mode and the loader hash. Results in this mode do not establish coexistence with the complete default bundled-plugin set; keep stock-default results separate.

## Covered behavior

| Area | Check |
| --- | --- |
| TTL acquisition | Actual native transcript → observed one-hour TTL → 55-minute reservation |
| Settings | 50-minute delay preserved; context threshold gates automatic dispatch while manual compaction works below it |
| Policies | Global, provider and per-conversation switches act independently |
| Skip/Undo | Original due time restored; stale undo rejected after new input |
| New input | Busy state suppresses old work; completed input earns a new reservation |
| Background agents | Two completion notifications can share one main turn without leaving phantom pending input; that turn earns a new reservation without a new user message |
| In-turn delivery | A background command completes during the main turn; the native transcript confirms absorption and automatic scheduling remains available |
| Background shell | A background shell outlives an explicit compaction; its completion notification arrives as a new turn, leaves no phantom input or active turn and earns a new reservation without a second `/compact` |
| Automatic compact | Real timer, native completion and same session; no repeated idle compaction |
| Manual compact | Explicit Compact now completes in the same session |
| Operation identity | Same-ID retries during execution and after completion do not resend; conflicting input is rejected; history remains queryable after new activity |
| Retention | Stop the plugin, age a completed native operation and seed recent/pending controls; reload deletes eligible history and orphan receipts, preserves controls, and does not resend unchanged activity |
| Input overlap | An explicit interrupt stops the compaction, which is never reported completed; the user's own response remains on the timeline |
| Screen updates | A subscription narrowed to one conversation first receives an event for everything, then an event when Compact now starts and another when it finishes, after which a status read shows the running and then the completed operation; it hears no other conversation. A second client reconnecting by itself through a forwarding proxy has its connection cut during a compaction; after the compaction finishes and the connection returns, its subscription starts again with an event for everything and its status read shows the completed operation |
| Steered and agent input | A steered message, and a message from another agent held past Paseo's two-second batch window, each get their own reply. Claude must have recorded an outcome for the `/compact`, Paseo must show exactly one command row, and the plugin's outcome must be completed exactly when Claude's record and the command's own boundary both show completion. Each overlap makes two model requests, the compaction and the follow-up. The compaction request is answered, the operation completes, and the follow-up request starts no earlier than Claude recorded the completion |
| Thinking level | After a change from low to high and an ordinary reply, Compact now completes on a receipt from the observer it was prepared for; the report records whether the change kept that observer |
| Query restart | Compact now and an automatic reservation right after a pending thinking-level change both report `failed_after_dispatch` promptly, with one `/compact` command, zero compaction model requests and no completed boundary |
| Changing TTL | New 5m/mixed responses are re-detected; later 1h data restores scheduling |
| Missing TTL | Labeled default retains 50/55-minute scheduling |
| Configuration | Explicit settings work; environment takes priority over merged settings |
| Reload | Settings, conversation OFF and session identity preserved without replay; an in-flight operation recovers through its native receipt and exact command boundary without a second model request. After the plugin is disabled and enabled with a live Claude session, the session keeps its observer folder and the next reply gets a reservation; the report records whether Paseo reopened the session (a new observer generation) |
| Leftover request | An expired request left prepared in a running launch refuses only the first manual `/compact`; the next two run as the user's own, each with its own boundary. After a plugin reload, a request left prepared by the previous instance is retired as unsent |
| Concurrent conversations | Two conversations compact at the same time; each operation's receipt and completed command boundary stay with its own conversation, a second request for a held conversation returns the existing operation, and each native session is unchanged |
| Downtime | An already-due reservation expires when the plugin returns |
| Daemon recovery | OFF persists; reopening the same conversation supports a fresh reservation |
| Timeline rewind | Paseo delivers a live rewind, removes the command and boundary from its timeline, and reports a changed Claude session when recovery reads the refetched snapshot. The plugin does not resend the command. |
| Provider switching | Switching away from Claude invalidates its reservation and blocks a request for the current non-Claude conversation. Switching back starts a fresh observer, a new generation in the conversation's observer folder recording the new Claude session, and allows a new compaction. |

Some rows are grouped into one scenario. Stable Paseo versions from 0.19.0 on require timeline rewind and provider switching. Older and prerelease hosts that lack either capability report the corresponding scenario as skipped in the console and test reports. The fast suite separately covers clock jumps/sleep, late delivery, permissions, model changes, corrupted state, UI status/countdown formatting and negative dispatch cases. It also distinguishes reports delivered into a main turn from queued SDK/user prompts, foreign or completed turns, explicit waiting, and aborted/error turns. A negative runner test verifies that Linux cannot be reported as a Windows execution and unrun scenarios cannot be counted as passed.

The retention scenario deliberately edits only the isolated fixture state while the plugin is stopped; it verifies cleanup through actual startup/RPC and native receipt files, without waiting seven real days. The fast suite covers the exact seven-day boundary, pending protection, bounded batches, deletion/commit failures, restart, clock rollback, receipt directory links and unchanged-activity guards.

The suites locate observer evidence independently of the installed plugin and read what its version wrote. A scenario that changes a request or seeds a receipt chooses when and what to write.

This does not measure Anthropic's real cache lifetime, billing savings or summary quality. The default native matrix does not open a browser. The optional browser check below covers the web client; Electron/mobile rendering remains outside that check. Passing controlled input-overlap cases does not prove every possible race in Paseo's public send API is eliminated.

## Install and upgrade E2E

`npm run test:e2e` installs the released plugin from GitHub with the real `paseo` CLI, updates it to the ref under test, runs every scenario above against that install, then rolls back and forward again. It runs unchanged on Linux and Windows. See [tests/e2e/README.md](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/blob/main/tests/e2e/README.md).

`npm run test:e2e:desktop` installs the ref under test from GitHub into the released Paseo desktop app, whose daemon runs the plugin on the app's Electron 44.2.0 runtime (Node 24.20.0); see [tests/e2e/README.md](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/blob/main/tests/e2e/README.md#desktop-app). Closing the window stops the desktop daemon by default; the plugin recovers when it starts again.

`npm run test:e2e:android` runs the released Paseo **Android** app in a fresh Android 14 emulator on Google's image for automated tests, connected by direct connection to an isolated daemon with this branch installed from GitHub; see [tests/e2e/README.md](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/blob/main/tests/e2e/README.md#android-app). Paseo sends the plugin's client bundle to the app, so its pill, sheet, confirmation and polling run natively on Hermes, including the operation-ID fallback browsers never take. It checks Skip and Undo, a confirmed Compact now whose operation ID the device generated (one model request), the last result in the sheet, and the same result after force-stopping and reopening the app, with no plugin stderr. It takes the APK of the Paseo version it is given; from Paseo 0.19 the app asks to approve the plugin first, and the run approves it. On a busy host the emulator can be too slow and a step can time out; rerun at lower load. `tests/e2e/android-conversation.mjs` connects the app, answers the dialogs and the approval, and reaches the conversation; `tests/harness/android-conversation.test.mjs` runs it on a fake device, without the app.

Both app runs hold the confirmed Compact now to the evidence the simulation uses: Claude's receipt for the operation, one compaction in the turn of its command, the same session and one model request (`tests/simulation/native-compaction-evidence.mjs`).

## Optional browser validation

`tests/simulation/browser.mjs` opens the packaged Paseo web client in a real Chromium browser against an isolated native daemon and the loopback model. It checks Skip, Undo, manual compact confirmation and recovery of the completed result after reloading the conversation. Browser validation is separate from the default native matrix and CI jobs.

Provide an existing Playwright Core module and Chromium executable explicitly; this runner does not install browser dependencies:

```sh
node --no-maglev tests/simulation/browser.mjs --paseo 0.16.2 \
  --playwright /absolute/path/to/playwright-core/index.mjs \
  --browser /absolute/path/to/chromium \
  --report-dir /absolute/path/to/results
```

Repeat with `--paseo 0.17.6`, `--paseo 0.18.2`, `--paseo 0.19.3`, `--paseo 0.20.3` or `--paseo 0.21.1`. Each run writes a browser report and completed-state screenshot under `browser-<version>/`. An unavailable Windows runtime or browser is an untested environment, not a passing result; WSL execution reports Linux.

## Session reopening and idle cleanup

The focused lifecycle harness covers Paseo's deferred session reopening and idle-runtime cleanup separately from the default matrix. It runs Paseo 0.16.2 by default; `--paseo 0.20.3` selects that version:

```sh
node --no-maglev tests/simulation/lifecycle.mjs reload
node --no-maglev tests/simulation/lifecycle.mjs automatic
node --no-maglev tests/simulation/lifecycle.mjs cleanup
```

`reload` verifies that Compact now sends nothing after a plugin reload until an ordinary message has Paseo open the session for the new plugin instance, then succeeds once; the session keeps its observer folder, and the log records whether Paseo reopened it. `automatic` applies the same assertion to a real one-minute reservation and normal scheduler tick. `cleanup` runs Paseo's installed idle collector with only its clock and sweep interval accelerated, then verifies closure, reservation invalidation and ordinary-message resume with a new observer generation in the same folder. It does not establish the real one-hour wait, successful compaction before cleanup, input/background-work vetoes, or a cleanup/dispatch race. These diagnostics use native Claude and the loopback model, need localhost binding, and are not part of the cross-platform CI matrix.

## Reports and failure handling

Results are written under `test-results/<platform>-<arch>/paseo-<version>/`:

- `report.json`: OS/version/source fingerprints, per-scenario pass/fail/duration, model-request metadata, failure state, retained temporary path, the first plugin log lines no scenario declared and, for an OS, Paseo CLI or Claude Code version mismatch, `mismatch` with the failed check and the found and expected values.
- `junit.xml`: CI-compatible failures and explicit not-run cases. Every other runner (lifecycle, browser, restart-reconnect and the E2E runs) writes the same two files in its own report folder.
- `daemon-1.log`, `daemon-2.log`: initial daemon and restart diagnostics.

After the scenarios, the run reads the plugin's log. Paseo keeps it in each daemon's memory, numbered from 1, so a restart first reads the outgoing daemon's log and the final check reads the running one (`pluginLogOfRun` in `tests/e2e/common.mjs`); a log with a missing, repeated or lost first entry fails the run. What a daemon logs while it stops is not covered, and neither is a worker Paseo's supervisor replaced on its own: the new worker numbers its log from 1, so the check cannot tell it from the first. The desktop run reads the app's daemon log instead, one part for each launch once its daemon has stopped, and compares it with what the running daemon showed just before; a part that is missing, cut or not continuous fails the run. Paseo can drop a line before writing it, so a pass does not rule out an unrecorded last error. Then each scenario declares the reports it causes by subject and kind (`matchPluginReports` in `tests/e2e/common.mjs`, which the E2E runs use too), and any other report, or a declared one that never came, fails the run. The command exits nonzero for failed setup, a failed scenario, a plugin log that does not match its declared reports, an OS, Paseo CLI or Claude Code version mismatch or failed cleanup. It never turns missing tools or unsupported native execution into a pass. Report files are ignored by Git and excluded from npm packages. Save a run's directory elsewhere if you want to compare multiple runs locally.

### The run

Every simulation and E2E runner runs its checks through one loop (`runChecks` in `tests/simulation/checks.mjs`) on one sequential run (`runHarness` in `tests/simulation/scope.mjs`), so nothing it starts outlives the step that owns it. A runner supplies only its setup and its checks:

- Setup establishes everything the run needs from its host before the first check: the packages, executables and SDK parts it is given or finds, the native slot, the daemon, and the Android emulator, booted. One that is missing or does not start is the run's setup failure, never a check's. An option the runner does not have, or one without its value, is refused before the run starts, with no report. Setup acquires into the run's root scope; the native slot goes back after the leak checks, and stays when something the run started may still be running. Each check runs in a scope of its own, released when it ends; what later checks use (the browser page) goes on the root scope. A release that fails is kept as a failure and the next one still runs. No check starts once the run is interrupted, and the first failing check ends the list; the rest are reported as not run. A check that skips a capability its Paseo version must exercise fails.
- When a check fails, the runner's `diagnose` reads what it can before the releases, and the report keeps it beside the failure. The simulation and upgrade runs read the row and last assistant text of each conversation the check created or took from an earlier check; the report keeps each conversation ID with its read or its read error, and a check with no conversation adds nothing. Runners that diagnose a screen keep a screenshot or the Android screen's tree.
- Every wait has a named limit and retries only what its caller names as "not yet" (`waitFor`'s `retry`); any other error ends the wait as that error. Every external tool query (git, npm, adb, the emulator) runs through `runCommand`. A command is its process, its input and its output: one limit and one signal cover all three, a failed write of its input fails it whenever it comes, an exit with output still held open is not success, and a cut stops what is still owned (on POSIX the process group, which outlives its leader; on Windows the tree only while the command still runs) with a short grace for its output to end. Every foreground query passes its step's signal; teardown queries run on their own limits. The forced stop on Windows runs taskkill directly and reports its failure as its own. Time is read and waited on only through the run's clock.
- A process is stopped in a straight line: ask, wait up to the grace, force the tree, wait again, and report one outcome (`tests/simulation/process-tree.mjs`). Every port the run binds (each daemon's, the desktop app's DevTools port, the proxies and the synthetic model) is registered when it is bound, and the Android emulator's console and adb ports once the run's own emulator has answered its boot query; a process or process group still there after the releases fails the run as a leak, and so does a port that does not come to refuse connections.
- The final TCP check passes only on connection refusal. A killed daemon's port can go on accepting for a moment, on Windows above all, so a port that accepts is dialled again for up to five seconds. The last dial then decides: a port that accepted it fails as a leak, a probe that connected to itself is inconclusive, and one without an answer times out. Any other socket error fails at once. `evidence.diagnostics` keeps every connection made meanwhile and when it was made, in a passing run too.
- The daemon and the desktop app bind their own ports (port 0) and the run reads each from its log or its DevTools file, so runs never collide on a fixed port. A port the desktop app's daemon logged whose process the run never identified as the app's own is probed when that start ends, whether it became ready or failed; one that still accepts connections fails it, and the run never stops a process it did not identify.
- The first SIGINT or SIGTERM ends the work and the run still releases everything and writes its reports; a second one exits at once with 130. Once a clean run has committed to removing its temporary root, a first signal is late: stderr says so, the removal goes on and the run is not reported as interrupted.
- The reports are written once, after the releases. A failure of setup, a release or the leak check appears in `report.json` under `failures` and in `junit.xml` as one "setup or cleanup" case. Each daemon start and every stop attempt are under `evidence.daemonStarts` and `evidence.daemonStops`, what `diagnose` read under `evidence.diagnostics`, and a plugin approval that failed once its page or browser was gone under `evidence.approvals`. Evidence that arrives after the reports were written goes to stderr and does not change the exit code. `junit.xml` counts each failing case once, and writes a character XML cannot hold (a terminal colour code in an error, for one) as its `\u` escape; `report.json` keeps the text as it was. One limit covers everything after the work, so a hung release ends as a failed report and not as a hung job.
- The screen shows `RUN`, `PASS`, `SKIP` or `FAIL` per check and one closing line, `PASSED` or `FAILED` with the count and the report's path; a failed run adds the next step (another run holds the native slot, wrong OS or Claude version, missing tools, or read the report).
- `sources.harness` in the report has the hashes of the harness files. A simulation runner reads the plugin's package once, before setup, and `sources.package` has the hashes of those bytes once they are staged. The E2E runners install a ref through Paseo instead, so their reports have no `sources.package`; `revisionChecks` says which revision they checked. A run that failed before it read or staged these files has no hashes of them.
- The temporary root is removed after a run with no failure, no interrupt and no work still running, within its own limit; a failed or interrupted run keeps it, and the report names it.

### Controls

The browser, restart-reconnect, desktop and Android checks find the plugin's popover controls by the test IDs in `client/conversation/controls.ts` (`auto-compact-header`, `-toggle`, `-skip`, `-undo-skip`, `-now`, `-confirm`), which are `data-testid` in a browser and `resource-id` on Android, and the composer pill by its accessible name, the pill title there. They assert visible text only where the text is the behavior under test, such as the countdown or the last compaction. The browser, restart-reconnect, desktop and Android checks create the conversation they show in a workspace of its own and open it by that workspace's sidebar row, whose test ID Paseo builds from the server ID and the workspace ID (`workspaceRow` in `tests/simulation/fixture.mjs`), since every fixture conversation has the same title. Paseo's agent deep link does not serve here: on a fresh page load it decides before the app has loaded its conversations and opens the home screen.

### Known limits

The observer's `timer.<name>` and `save.defect` fault attributions are not exercised: no input the fake Mod runtime (`tests/support/mod.ts`) can give reaches them.

## Options and version updates

Run only the native simulation:

```sh
npm run test:simulation
npm run test:simulation:0.16.2 -- --expect-platform linux
npm run test:simulation:0.17 -- --expect-platform win32
npm run test:simulation:0.18 -- --expect-platform linux
npm run test:simulation:0.19 -- --expect-platform linux
npm run test:simulation:0.20 -- --expect-platform linux
npm run test:simulation:0.21 -- --expect-platform linux
```

The first command runs the stable pins in `tests/simulation/paseo-versions.mjs`: 0.16.2, 0.17.6, 0.18.2, 0.19.3, 0.20.3 and 0.21.1. 0.17.0-beta.1 stays pinned and runs through its own script. The version-specific commands accept `--claude /absolute/native/claude`, `--expect-claude <version>`, `--tools /npm/prefix`, or `--report-dir /results`. A custom tools prefix may contain the matching ordinary `@getpaseo/cli` package or the versioned aliases used by this repository. The simulation looks for the alias first and restart/reconnect for the ordinary package first; the lifecycle, browser and E2E runs take only the alias. Every run reads the version from the package it found and refuses another one; its report names a CLI version only once that matched. Overrides still use an isolated home and the local model server. `npm run test:simulation:0.16.2 -- --help` lists the options.

To change a tested Paseo version, edit its exact alias in `tests/simulation/package.json` and its entry in `tests/simulation/paseo-versions.mjs`, and the version in its `test:simulation:*` script in `package.json`; a beta pinned beside a stable version of its line has a script of its own. Then regenerate the lockfile with `npm install --prefix tests/simulation --ignore-scripts` and, for a stable version, the SDK locks with `npm run sdk-locks:generate`, and verify the Linux and Windows CI job logs on the pull request. CI takes its version lists from there. To change the pinned Claude Code version by hand, update `@anthropic-ai/claude-code` in `tests/simulation/package.json`, regenerate `tests/simulation/package-lock.json` with `npm install --prefix tests/simulation --ignore-scripts`, and verify the Linux and Windows simulation logs in CI. Commit both package and lockfile, and the SDK locks when a stable Paseo version changed. Keep the declared minimum, 0.16.2, in the matrix. Do not infer native compatibility from the unit suite alone.

## CI

[Check workflow](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/blob/main/.github/workflows/check.yml) has native simulation jobs for Paseo 0.16.2, 0.17.6, 0.18.2, 0.19.3, 0.20.3 and 0.21.1 on **ubuntu-latest** and **windows-latest**, a `bundle` job that builds the plugin with every pinned Paseo's compiler, in addition to fast SDK checks for the same versions on Linux and Windows, and for the newest one on macOS. Pull requests, main-branch pushes and manual workflow dispatch run them and upload their reports/logs even when a test fails. No API secret is needed. [View workflow runs](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/actions/workflows/check.yml). Native macOS execution is not covered by the fast macOS check.

For ordinary pull requests, use the `gate` job for the merge decision. If the only missing check is macOS and GitHub confirms that no hosted runner picked it up, [Retry unassigned macOS](../.github/workflows/retry-macos.yml) requests one rerun of failed jobs after Check finishes. This automation runs from the default branch. It skips cancelled workflows. Just before requesting a rerun, it checks that this is the latest Check run for the branch name and event. A newer run from another fork with the same branch name can suppress the retry.

If the same macOS lane goes unassigned on two attempts in a row and every other job has passed, the gate passes with a **macOS unverified** warning. This holds for any later attempt too. The cancelled job stays visible and the workflow can still appear failed. Record the coverage gap. For releases (candidate `main` commit, Release PR and release merge commit), every CI job, macOS included, must actually pass; the macOS unverified warning does not apply. A test failure, a cancellation after starting, or missing evidence blocks the exception.

The fast check installs each newer SDK from its own committed lock in `tests/ci/sdk-locks/`, a patch of the root package files, so the same commit is checked with the same packages every time. Changing the root dependencies can make a patch stale: the unit tests then fail, and `npm run sdk-locks:generate`, run with Node 24 and its npm as CI does, writes the patches again. It may also take newer versions of what the SDK itself depends on, so read the diff.

[Claude Code update workflow](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/blob/main/.github/workflows/claude-code-update.yml) runs weekly (and on manual dispatch from `main`) to test a newer `@anthropic-ai/claude-code` release across the full Linux and Windows simulation matrix, each lane checking that the native executable reports the candidate version and that the install changed nothing but Claude Code. A pass can become a pull request bumping `tests/simulation/package.json` and its lockfile, and a failure a record on a `claude-code-update` issue; which release it picks and when it writes are described once in [development](development.md).

## Fast feedback and isolated runs

`npm run test:bundle` builds the plugin (its manifest, client and server entries) with the compiler of every pinned Paseo version, the 0.17.0 beta included, and loads the server bundle with that version's bundle evaluator, as installing the plugin does; it takes seconds and needs the simulation packages (`npm --prefix tests/simulation ci --ignore-scripts`). Run it after changing the manifest, an entry or what it bundles, `tsconfig.json` or the Paseo pins; CI's `bundle` job runs it on every pull request.

`npm run test:focused -- server/observer/cache.test.ts` runs just the named test file. `npm run test:update` (full fast checks) and `npm run test:release` (fast checks plus the full native matrix from one committed snapshot) are optional local diagnostics, not merge or release requirements.

For one native version, run `npm run test:snapshot -- --suite simulation --paseo 0.16.2`. Reports include the full commit SHA in `snapshot.json` and native `report.json`, under `test-results/snapshots/<sha>-<timestamp>/`. Source edits and later pushes do not change that run. Root and simulation dependencies must be installed for the chosen lockfiles. See [development workflow](development.md#packaging-and-releases) for prerequisites and cleanup.

CI separates native versions into independent Linux/Windows jobs and artifacts. Open a draft PR to trigger routine Check runs on a branch; a branch push alone starts no workflow, and a new PR commit cancels its superseded PR run. Use manual dispatch only for standalone diagnostics, not alongside a PR for the same commit. Actual automatic-timer and downtime waits remain in each native lane. No retry turns an assertion failure into a pass.
