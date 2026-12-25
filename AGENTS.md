# Agent guide

A Paseo plugin that compacts large Claude conversations while their prompt cache is still warm. Users start from [README](README.md) and [OVERVIEW](OVERVIEW.md); [runtime](docs/runtime.md) is the precise contract the code is checked against, and [CODING_STANDARDS](CODING_STANDARDS.md) holds the review rules. Setup, code layout and packaging are in [development](docs/development.md), and the simulation and E2E suites in [testing](docs/testing.md).

## Verification

- During an edit, run the focused edit checks in [development](docs/development.md#packaging-and-releases), plus `npm run test:bundle` for the changes listed in [testing](docs/testing.md#fast-feedback-and-isolated-runs).
- After changing `server/observer/observer-source.mjs`, run `npm run build:observer`, add the new build to `READABLE_BUILDS` in `server/observer/observer.test.ts` (keeping the build it replaces readable), and commit the regenerated file.
- Full lint, the full unit suite, the SDK matrix and native simulation are proven by the Check workflow in CI; follow the merge and release criteria in [testing](docs/testing.md#ci) and read job logs for native simulation or changed steps, not only the job status.
- Report verification commands, CI run and results, including any failures, blockers or unverified coverage explicitly.
