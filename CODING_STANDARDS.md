# Coding standards

Review every changed area against all applicable principles, including changes to tests, tooling and documentation. For each finding, cite the relevant heading, identify the decision or guarantee at risk and explain how the change violates it. For missing coverage, name a defect the current checks would let through.

[ESLint](eslint.config.mjs) and its [rule tests](tests/tools/lint-rules.test.mjs) define automated enforcement. Review the behavior behind the syntax, including code outside a rule’s reach. A different spelling, wrapper or file location cannot exempt the same behavior.

## Anti-patterns

Use these questions to locate risks. Before finishing, account for each affected contract and report any behavior you could not verify.

| Review question | Risk |
| --- | --- |
| Would changing one policy require synchronized edits? | [Competing sources of truth](#one-rule-one-place) |
| Would another valid input, host or event order break the fix? | [Overfitting](#general-path-first) |
| Can a decision change without a change in its stated inputs? | [Hidden dependencies](#decisions-apart-from-effects) |
| What can still happen after the caller stops waiting? | [Unowned work](#lifetime-and-ownership) |
| Could incomplete evidence authorize another send or establish success? | [Unsafe dispatch](#never-send-twice) |
| Can a failure look like absence, cancellation or success? | [Lost failures](#errors-are-classified) |
| What defect would escape the suite if this check were removed? | [Redundant coverage](#tests) |
| Could the test pass without the behavior it claims to prove? | [False confidence](#tests) |
| Would a behavior-preserving refactor make this document misleading? | [Unnecessary coupling](#documentation-tiers) |

## One rule, one place

Each policy, invariant and state transition has one owner. Callers supply facts and use the owner’s decision. Check whether a policy change would require callers to update their own interpretation. Sharing a constant alone leaves that risk intact.

Keep dependencies within the [architecture boundaries](docs/development.md#where-to-make-a-change). Extend behavior through the existing owner. Every entry point must preserve the same coordination and consistency guarantees. Apply the same standard to scripts and test infrastructure.

## General path first

Derive the fix from the contract. Check which other inputs and callers share the failure condition. Verify that the fix covers the full failure condition and preserves supported behavior on fallback paths.

Isolate platform differences at the integration boundary. Require a test or captured host behavior that establishes the difference. State why the general path cannot handle it. An observed timing, path spelling or message alone cannot define a general rule.

## Host compatibility by capability

Use the [minimum supported host](docs/runtime.md#compatibility) as the baseline. For newer features, check the capability where it is consumed. App and daemon capabilities may differ. Preserve a working baseline path and avoid version gates beyond the declared minimum.

Mark each capability fallback where it is made; use the marker to point to any legacy support a type error won’t reveal. Raising the minimum starts from a search for `COMPAT(`.

```ts
// COMPAT(newFeature): added in Paseo v0.20.0; remove once the minimum is 0.20.0 or later.
```

Distinguish an absent optional signal from missing evidence required for safety. Apply only the fallback the contract permits. Failure to use a supported capability must remain observable.

## Decisions apart from effects

Keep policy deterministic. Pass state, time and other decision inputs explicitly. Read each clock once per decision and use that snapshot throughout. Derive retry variation from stable inputs. Obtain fresh identities at the boundary.

Require clocks, timers, file access and host operations as explicit dependencies where used. Wire real implementations at the application boundary. A helper that silently falls back to ambient state defeats that separation.

## Named timings

Give each duration a policy owner, a name with its unit and a reason for its value. Use shared units for durations and token counts. Equal values alone do not make two policies the same.

Use elapsed time for intervals within a process and wall time for timestamps that must survive restart. Check how sleep, clock changes and delayed callbacks affect the original deadline. When work delays a timer, schedule only the time remaining until the original deadline.

## Lifetime and ownership

Every resource and asynchronous operation needs an owner from acquisition through release. Register cleanup immediately. Partial startup, cancellation and normal shutdown must release everything acquired. One failed release cannot prevent the others or hide the original failure.

A timeout ends a wait. Trace the work that can still finish afterward.

```text
Caller    start -------- timeout -------- returns
Work        +------------------------------------ settles
                         |                           |
                         +-- still owns resources ---+
```

Serialize conflicting writes until the underlying work settles. Only work that still owns the current decision may publish a result, retire work or notify a live consumer. Preserve independent failures even after a result loses authority to change state.

Complete state changes and arrange required follow-up work before notifying listeners. A listener failure must remain visible without disrupting the publisher’s responsibilities.

## Never send twice

Trace the request across interruption, lost acknowledgement and restart using the [dispatch and recovery contract](docs/runtime.md#operation-storage-and-recovery). Block a change if any path can repeat a possibly delivered command or report success without the required evidence.

Check that identity follows the same intent across retries and that evidence belongs to the exact attempt and session. A new identifier cannot make an old side effect safe to repeat. Missing history cannot prove non-delivery.

## Durable state stays compatible

Validate state, settings and RPC payloads with schemas at their boundaries. Narrow other external values before use. Require evidence for each assumption about type or presence, including in fixtures. Distinguish missing, malformed and unsupported data wherever they require different decisions.

Keep formats additive and normalize older representations on read. Preserve stable identities and check both upgrade and rollback. Verify that older supported readers interpret new writes correctly. If a write reports failure, verify what actually persisted before trusting either the previous or the intended state.

## Errors are classified

Give distinct failure conditions distinguishable types or codes. Preserve the subject and cause as structured data. Classify by the operation and evidence available at its boundary. A host response can establish that the host answered even when it carries an error.

- Limit a handler to the work whose failures it understands. Recognize cancellation only when it belongs to that operation. Isolate unavoidable wording checks to a verified, unstructured host response.
- Propagate failures to the owner that decides what to do. Report unexpected failures once through the shared reporter. Keep faults distinguishable from empty results and assign an error handler to background work.
- Preserve every independent failure when joining work. Keep deduplication in the reporter. Cleanup and diagnostic failures cannot replace the original outcome.
- Clear retry state only after the current operation has applied its result successfully. Supersession and cancellation establish no such success.

## Client components

Derive actions and presentation from structured state and codes. Rewording diagnostics or labels must not change behavior. Keep host failures distinct from defects in the client’s own processing.

Effects must track every fact they use and tolerate reruns with equivalent inputs. Stabilize references whose identity drives subscriptions or work. Verify that dependencies capture every meaningful change and that a stale read cannot undo a newer user action.

## Tests

Before adding or requesting a check, identify a plausible defect that the existing suite would miss. Each new or strengthened check must fail on that defect and pass on correct behavior. Extend the closest test when its scenario can expose the defect. Add a separate case only when the gap requires a different scenario. A test repair alone creates no coverage requirement.

Exercise the boundary that owns the behavior. Repeat coverage elsewhere only for a distinct integration risk. Test helpers separately when a defect could conceal failures, corrupt evidence or leak resources. A harmless change to internal structure should leave the test valid.

### Evidence

- Derive expectations independently of the decision under test. Check externally meaningful results. When testing an on-disk format, verify what was written before a reader can normalize away the defect. Check what constants and configuration cause the system to do. Pin exact values, source syntax, wording or serialization only when the representation itself is an external contract.
- Verify error classification by type, code, structured fields or the identity of an injected error. Matching text can prove what a user sees, but cannot distinguish causes that share a message.
- Establish that the action under test produced the observed result. Rule out preexisting state and later actions that could produce the same evidence. Assert presence before comparing a possibly missing value. Use one consistent snapshot.
- Validate doubles against documented or captured external behavior, including failure and release. Keep the real boundary in the test when the double would otherwise implement the behavior being checked. Changes to Paseo or Claude interactions require native coverage.

### Timing and isolation

- Drive unit time through the shared fake clock. Synchronize on observable transitions. For races, prove the competing action reached the decision point before releasing held work. When multiple deliveries matter, observe each one. Reject sleeps, loop counts, extra unit-test timeouts and retries that can mask a failure.
- Use test-scoped mocks and register held work, temporary resources and environment changes with the shared cleanup scope at acquisition. Cleanup must run even if the test never reaches its final statement. Settle held steps first, then release resources in reverse acquisition order.
- Keep simulation and E2E admission, reporting and cleanup under the shared harness. Identify the intended conversation and controls unambiguously. A skipped check, wrong environment or failed cleanup cannot count as passing evidence.

## Documentation tiers

Each document serves one reader task. Review documentation-only changes against the same rules.

| Document | Owns |
| --- | --- |
| [Overview](OVERVIEW.md) | Deciding whether the plugin fits a user’s needs |
| [README](README.md) | Installing, using, troubleshooting, updating and removing the plugin |
| [Runtime](docs/runtime.md) | Observable behavior, invariants and guarantees under failure |
| [Development](docs/development.md) | Setting up a checkout, locating responsibilities and building the plugin |
| [Testing](docs/testing.md) | Choosing checks, running them and interpreting evidence |
| Coding standards | Principles for accepting or rejecting a change |
| [Agent guide](AGENTS.md) | Routing tasks to the right guidance and defining completion criteria |

- **Keep one authority.** Link to the owner of each definition or procedure. A short summary may help a reader act independently. Keep specifications, checklists and inventories at their source.
- **Keep only decision-relevant detail.** Include implementation details only when readers need them to perform the document’s task. Prefer a diagram when relationships or event order are hard to follow. Check its arrows and labels against the same evidence as prose.
- **Keep claims verifiable.** Update the runtime contract with behavior changes and affected user guidance with user-visible changes. Separate guarantees from assumptions and tested scope. Check every guarantee against the behavior the evidence establishes.
- **Keep rules durable.** Preserve the underlying principle when fixing a recurring problem. Put incident history and dated results outside these guides. A rule should still guide review after a refactor or a change in lint coverage.

## Comments say why

Explain non-obvious constraints, ordering requirements and compatibility decisions where they matter. Remove paraphrases of the code. A comment cannot waive a standard. Scope any necessary lint exception to its boundary in the shared configuration and identify the rule it implements.

## Generated and checked files

Change the authoritative inputs and regenerate derived files. Verify that each generated change is reproducible from the inputs included in the diff.

An [observer update](docs/development.md#observer-changes) must remain compatible with sessions still running the previous build. Verify the new build is recognized and the replaced build remains readable wherever its contract is supported. Removing compatibility requires evidence of a contract change and a safe upgrade path.
