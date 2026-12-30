# Contributing to Auto Compact for Claude

## Report a problem

For a suspected vulnerability, follow the [security policy](SECURITY.md) before posting anything publicly.

For other problems, open a [bug report](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/issues/new?template=bug.md) or a [feature spec](https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/issues/new?template=spec.md). Write in English. Redact credentials, account details, conversation text and local paths from logs and screenshots.

## Propose a change

For a substantial change, agree on the intended behavior in an issue. Wait for a maintainer to label it `ready-for-agent` or `ready-for-human` before opening the pull request. Small fixes such as typos can go straight to a pull request.

## Make the change

1. [Set up a checkout](docs/development.md#set-up-a-checkout) and create a topic branch from `main`.
2. Use the [glossary](GLOSSARY.md) and [architecture map](docs/architecture/architecture.md) to locate the behavior and its owner. Check the [runtime contract](docs/runtime.md) and [coding standards](CODING_STANDARDS.md).
3. Cover changed behavior with tests. For a bug, reproduce the failure before fixing it. Update the affected [documentation](CODING_STANDARDS.md#documentation-tiers).
4. [Choose the checks](docs/testing.md#choose-the-checks) for every area you touched. Include the regenerated asset if [observer inputs](docs/development.md#observer-changes) changed.

## Open a pull request

Keep each commit focused and use an imperative Conventional Commits subject. Fill in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md), including what changed for users, how you verified it, remaining gaps and merge risks. Link any issue the change resolves.

For a personal fork, enable **Allow edits from maintainers** if you want maintainers to push follow-up commits to your branch.
