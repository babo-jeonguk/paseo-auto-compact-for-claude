# Agent guide

This Paseo plugin compacts idle Claude conversations before their prompt cache expires.

## Working agreements

Apply the [coding standards](CODING_STANDARDS.md) to code, tests, tooling and documentation. Preserve compatibility with supported hosts, running sessions and persisted state.

## Task routing

Follow every applicable route. Read only the sections needed for the change.

- **Outside contributions or security reports** — Use [Contributing](CONTRIBUTING.md) or [Security](SECURITY.md).
- **Domain vocabulary** — Use the [glossary](GLOSSARY.md).
- **Module responsibilities or connections** — Follow [Architecture](docs/architecture/architecture.md). Update the map and affected module pages together.
- **Setup or packaging** — Follow [Development](docs/development.md).
- **Bug investigation or behavior change** — Identify the affected [runtime guarantees](docs/runtime.md) before editing.
- **Observer source, embedded modules or generator** — Follow [Observer changes](docs/development.md#observer-changes).
- **Tests** — Use the [test principles](CODING_STANDARDS.md#tests) to identify the failure each check must catch.
- **Documentation** — Use [Documentation tiers](CODING_STANDARDS.md#documentation-tiers) to choose where each fact belongs.
- **Review** — Start with [Anti-patterns](CODING_STANDARDS.md#anti-patterns) and evaluate every changed area against the applicable standards and contract.

## Verification and completion

1. Compare the final diff with the requested scope. Update the runtime contract for changed behavior and user guidance for visible changes.
2. [Select the checks](docs/testing.md#choose-the-checks) for every affected area. Run the applicable local checks and inspect the results.
3. For merge or release decisions, verify the [CI criteria](docs/testing.md#ci) against the exact commit under review.
4. Report commands and results, the applicable CI run, and any failures, blockers or unverified coverage.
