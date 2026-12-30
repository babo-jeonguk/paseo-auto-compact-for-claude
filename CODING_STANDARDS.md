# Coding Standards

Principles for accepting or rejecting a change, covering what static analysis cannot judge. Review every changed area against all applicable principles, including changes to tests, tooling and documentation.

## Anti-patterns

An anti-pattern is a code shape that lets tests or checks miss defects, fail without a defect, or hide root causes, and spreads when AI agents imitate surrounding code. Each principle opens with a question that exposes one. A "yes" is a finding: cite the most specific heading, identify the decision or guarantee at risk and explain how the change violates it. Name the input, state or later edit that turns the answer into a "yes". Without one, report a judgement call instead of a violation.

Review the behavior behind the syntax. A different spelling, wrapper or file location cannot exempt the same behavior, and neither can existing code that already does it.

[ESLint](eslint.config.mjs) and its [rule tests](tests/tools/lint-rules.test.mjs) own automated enforcement. Account for each affected contract and report what remains unverified.

## Change

### Build what is needed

**Does the change add anything that nothing uses?**

Write what you need and no more, but when you write it, do it right. A function, option, or record exists because the product uses it.

Trace each addition to an actual consumer outside its own tests. Whether the issue asked for it is a question for the spec review.

### Fix the cause

**Would another valid input, caller or event order break the fix?**

Derive the fix from the contract, in the layer that owns the violated invariant.

Check which other inputs and callers share the failure condition. Verify that the fix covers the full failure condition and every occurrence of the same root cause across the codebase.

Isolate platform differences at the integration boundary. Require a test or captured host behavior that establishes the difference. State why the general path cannot handle it. An observed timing, path spelling or message alone cannot define a general rule.

### Finish the replacement

**Does the change leave two ways to do the same thing?**

A change that supersedes code migrates every caller and removes the old path. Reading older stored data is compatibility, not an old path. A refactor preserves behavior, including defaults and failure paths.

Search for what the change made unused or contradictory, in code, tests and documentation.

### Keep what others rely on

**Can the change break a consumer or stored data that already exists?**

Keep formats additive and normalize older representations on read. An incompatible change comes with a clear migration path.

Check both upgrade and rollback. Verify that older supported readers interpret new writes correctly.

Preserve stable identities across restarts. Verify what actually persisted after an uncertain write before trusting either the previous or intended state.

### Host compatibility by capability

**Does the change assume the client and daemon support the same capabilities?**

Use the [minimum supported host](docs/runtime.md#compatibility) as the baseline. For newer features, check the capability where it is consumed. App and daemon capabilities may differ. Preserve a working baseline path and avoid version gates beyond the declared minimum.

Mark each capability fallback where it is made. Use the marker to point to any legacy support a type error won’t reveal. Raising the minimum starts from a search for `COMPAT(`.

```ts
// COMPAT(newFeature): added in Paseo v0.20.0; remove once the minimum is 0.20.0 or later.
```

Distinguish an absent optional signal from missing evidence required for safety. Apply only the fallback the contract permits. Failure to use a supported capability must remain observable.

## Design

### One rule, one place

**Would changing one policy require synchronized edits?**

Each policy, invariant and state transition has one owner. Callers supply facts and use the owner's decision. Sharing a constant alone leaves that risk intact.

Trace all entry points that make the same decision. Look for an existing owner before adding a new one, and extend behavior through it. Flag independent interpretations that can drift, including copies hidden behind different names.

### One source of truth

**Does the change keep a second copy of live state?**

Keep only one source of truth, and don't replicate live state. Compute from the source at use.

Where a copy is unavoidable, identify what invalidates it and check every path that changes the original.

### Deep modules

**Does a caller need to know how another module works inside?**

Put substantial behavior behind a small, explicit interface. Each module should be self-contained and should not know about other features. Dependencies point inward: infrastructure and UI may depend on domain contracts; domain code must not depend on them.

Apply the deletion test. If deleting a layer only removes forwarding code, delete it. If it concentrates complexity that would otherwise spread across callers, keep it. Check the change against the [architecture](docs/architecture/architecture.md#import-boundaries).

### Decisions apart from effects

**Can a decision change without a change in its stated inputs?**

Keep policy deterministic. Pass state, time and other decision inputs explicitly. Wire real implementations at the application boundary. A helper that silently falls back to ambient state defeats that separation.

Follow each decision back to everything it reads.

Read each clock once per decision. Derive retry variation from stable inputs and obtain fresh identities at the boundary.

### Types carry what is known

**Does the code rely on a fact that no type or check has established?**

A value from outside the type system is unknown until the boundary that receives it has checked it, and from there its type travels with it. Express function preconditions in types and force the caller to provide them. Keep a check and the code that relies on it together, because non-local code properties degrade under change.

Require evidence for each assumption about type or presence.

Validate state, settings and RPC payloads with schemas at their boundaries. Apply the same checks to fixtures.

### Readable intent

**Would a reader who trusts the names and the call path be misled?**

Prefer explicit code over convention-based magic. The next reader should be able to follow the call path. Use the product vocabulary consistently.

Consult the [glossary](GLOSSARY.md) for the canonical meaning before introducing a synonym.

### Earned dependencies

**Does a new dependency cost more than the work it removes?**

Add a package only when it removes meaningful risk or work, not to save a few lines.

Every new direct package needs a reason in the PR or commit message: what it replaces, its maintenance status, its license, and its security surface.

## Runtime

### Named timings

**Can a delayed callback extend a deadline?**

Give each duration a policy owner, a name with its unit and a reason for its value. Use shared units for durations and token counts. Equal values alone do not make two policies the same.

Use elapsed time for intervals within a process and wall time for timestamps that must survive restart. Check how sleep, clock changes and delayed callbacks affect the original deadline. When work delays a timer, schedule only the time remaining until the original deadline.

### Lifetime and ownership

**Can work or a resource outlive the caller that started it?**

Every resource and asynchronous operation needs an owner from acquisition through release. Partial startup, cancellation and normal shutdown must release everything acquired. A timeout ends a wait, not the work.

Trace the work that can still finish afterward. Only work that still owns the current decision may publish a result.

Register cleanup at acquisition. A failed release cannot prevent the others or hide the original failure. Serialize conflicting writes until the underlying work settles. Arrange required follow-up work before notifying listeners and isolate listener failures.

### Safe state changes

**Can the state change between the decision and the write?**

Identify the subject of a change, the state it assumes and the point where it takes effect. Enforce the preconditions where the write is accepted.

Check what can change while work is pending. Reject writes that can affect a replacement, erase an unrelated edit or apply a stale decision.

### Uncertain outcomes

**Could incomplete evidence authorize a retry or establish success?**

Require a defined outcome when success is unknown. A new identifier cannot make an old side effect safe to repeat. Missing history cannot prove non-delivery.

For external effects, trace interruption and replay on both sides of the call. Flag recovery that can repeat an effect or discard newer work.

Trace each command through [dispatch and recovery](docs/runtime.md#operation-storage-and-recovery). Preserve intent across retries, require evidence from the same attempt and session, and prevent a second send after possible delivery.

### Recovery from observation

**Does correctness depend on having seen every event?**

The system must operate correctly given the desired state and the current observed state, regardless of how many intermediate state updates may have been missed.

Explain what survives a crash between steps and how reopening or retrying recovers.

### Everything has a limit

**Can input, load or time make this grow without bound?**

Put a limit on everything. Violations are then detected sooner rather than later. The cost of an operation should be proportional to the number of objects intentionally operated upon.

Name the limit and what happens when it is reached.

## Failure

### Errors are classified

**Can a failure look like absence, cancellation or success?**

Give distinct failure conditions distinguishable types or codes. Keep absence, malformed or unsupported data, failed verification and confirmed rejection distinct wherever they require different outcomes. Preserve the subject and cause as structured data. Preserve every independent failure when joining work.

Limit a handler to the work whose failures it understands. Propagate failures to the owner that decides what to do.

Recognize cancellation only for the operation it belongs to. Isolate unavoidable wording checks to verified, unstructured host responses. Give background work an error handler and report unexpected failures once through the shared reporter. Cleanup and diagnostic failures cannot replace the original outcome. Clear retry state only after successfully applying the current result.

### Honest diagnosis

**Would whoever sees this failure be misled or unable to act?**

Name only the causes you confirmed, because one code for a confirmed and an unconfirmed cause makes an unknown failure read as a known one. Error text must say what failed and what the reader can do next.

Make decisions from structured outcomes. Wording changes in a human-readable diagnostic must not change behavior.

### Authority from evidence

**Can an operation proceed when the check that guards it did not complete?**

Trace permission to act back to the evidence for this subject and this request.

Flag fallbacks that broaden authority or expose data beyond the purpose for which it was obtained. Include logs, failure reports and persistent state in that review.

### Client components

**Could a stale read undo a newer user action?**

Derive actions and presentation from structured state and codes. Rewording diagnostics or labels must not change behavior. Keep host failures distinct from defects in the client’s own processing.

Effects must track every fact they use and tolerate reruns with equivalent inputs. Stabilize references whose identity drives subscriptions or work. Verify that dependencies capture every meaningful change and that a stale read cannot undo a newer user action.

## Tests

### Prove the outcome

**Could the test pass without the behavior it claims to prove?**

A test should fail when the promised outcome breaks.

Establish that the action under test produced the observed result. Rule out preexisting state and later actions that could produce the same evidence.

Assert presence before comparing a possibly missing value. Use one consistent snapshot. Inspect writes before a reader can normalize away a defect.

### Behavior over structure

**Would the test break in a refactor that keeps the behavior?**

Test through the interface callers use.

Assert exact wording or representation only when callers depend on it. Count internal calls only when the count protects a specific cost or side effect.

Use type, code, structured fields or injected error identity to verify error classification. A shared message cannot distinguish causes.

### Independent expectations

**Could the code be wrong and the test still agree with it?**

An expectation derived the way the code derives it passes by construction and can never disagree with the code.

Trace each expected value to a source other than the decision under test.

### Doubles match reality

**Can the double behave in a way the real dependency does not?**

A fake must preserve the response shape and failure behavior the caller relies on. Replace only what the unit under test calls, because a double in its own place tests the double.

Validate doubles against documented or captured external behavior, including failure and release. Keep the real boundary in the test when the double would otherwise implement the behavior being checked.

Changes to Paseo or Claude interactions require native coverage.

### Both sides of the boundary

**Would a broken failure path go unnoticed?**

Test not only with valid data but also with invalid data, and as valid data becomes invalid.

Identify which rejection, failure and boundary cases the change affects, and find the test for each.

### Same commit, same result

**Would a slower machine or a different order change the verdict?**

Let events decide the verdict and let time only bound the wait. Shared state across tests makes outcomes depend on execution order and concurrency.

For every wait, ask what a much slower machine would change. The answer must be only the duration.

- Drive unit time through the shared fake clock. Synchronize on observable transitions. For races, prove the competing action reached the decision point before releasing held work. When multiple deliveries matter, observe each one. Reject sleeps, loop counts, extra unit-test timeouts and retries that can mask a failure.
- Use test-scoped mocks and register held work, temporary resources and environment changes with the shared cleanup scope at acquisition. Cleanup must run even if the test never reaches its final statement. Settle held steps first, then release resources in reverse acquisition order.
- Keep simulation and E2E admission, reporting and cleanup under the shared harness. Identify the intended conversation and controls unambiguously. A skipped check, wrong environment or failed cleanup cannot count as passing evidence.

### Checks keep their strength

**Does a changed check tell apart less than the old one?**

A changed assertion still tells apart everything the old one did, because a looser one hides the defect that made it fail. Suppressing a warning merely to pass is prohibited. A skipped check cannot count as passing evidence.

Require a stated reason for every check that was removed, skipped, suppressed or relaxed.

### Tests earn their place

**Would every defect still be caught if this test were removed?**

Each new or strengthened check must fail on a plausible defect that the existing suite would miss, and pass on correct behavior.

Extend the closest test when its scenario can expose the defect. Add a separate case only when the gap requires a different scenario.

Repeat coverage only for a distinct integration risk. A test repair alone creates no coverage requirement.

### Test code stays simple

**Does the test code need tests of its own?**

Keep fixtures small. Before testing a helper, simplify it or use an existing tool. Test a helper separately only when a defect could silently invalidate independent checks.

Remove checks that only confirm the fixture was built as written.

## Documentation tiers

**Would a behavior-preserving refactor make this document misleading?**

Each document serves one reader task. Review documentation-only changes against the same rules.

| Document | Owns |
| --- | --- |
| [Overview](OVERVIEW.md) | Deciding whether the plugin fits a user’s needs |
| [README](README.md) | Installing, using, troubleshooting, updating and removing the plugin |
| [Runtime](docs/runtime.md) | Observable behavior, invariants and guarantees under failure |
| [Architecture](docs/architecture/architecture.md) | Locating module responsibilities, connections and import boundaries |
| [Development](docs/development.md) | Setting up a checkout, installing locally and building the plugin |
| [Testing](docs/testing.md) | Choosing checks, running them and interpreting evidence |
| `CONTRIBUTING.md` | Reporting problems and submitting contributions |
| [Security](SECURITY.md) | Requesting a private reporting channel and reporting vulnerabilities |
| [Glossary](GLOSSARY.md) | Domain terms and their meanings |
| Coding standards | Principles for accepting or rejecting a change |
| `AGENTS.md` | Routing tasks to the right guidance and defining completion criteria |

- **Keep one authority.** Link to the owner of each definition or procedure. A short summary may help a reader act independently. Keep specifications, checklists and inventories at their source.
- **Keep only decision-relevant detail.** Include implementation details only when readers need them to perform the document’s task. Prefer a diagram when relationships or event order are hard to follow. Check its arrows and labels against the same evidence as prose.
- **Keep claims verifiable.** Update the runtime contract with behavior changes and affected user guidance with user-visible changes. Separate guarantees from assumptions and tested scope. Check every guarantee against the behavior the evidence establishes.
- **Keep rules durable.** Preserve the underlying principle when fixing a recurring problem. Put incident history and dated results outside these guides. A rule should still guide review after a refactor or a change in lint coverage.

## Generated and checked files

**Can a rebuild break a running session?**

Change the authoritative inputs and regenerate derived files. Verify that each generated change is reproducible from the inputs included in the diff.

An observer update must remain compatible with sessions still running the previous build. Verify the new build is recognized and the replaced build remains readable wherever its contract is supported. Removing compatibility requires evidence of a contract change and a safe upgrade path.

## Comments

### Comments say why

**Would nothing be lost if the comment were deleted?**

Keep only what cannot be read from the code itself: an external constraint, the reason for a counterintuitive choice, or the basis for a constant. Use the fewest words that cannot be misread. When intent is unclear, rename the symbol or narrow the type instead. Change history belongs in version control.

Flag comments that excuse a fragile design or substitute for enforcing its constraints.

Scope necessary lint exceptions to the relevant boundary in the shared configuration and identify the rule each implements.

### Contracts live in the strongest home

**Does a comment state a contract that a stronger home could hold?**

Place each contract in the first home that can hold it: types and names, then tests, then the owning doc when it spans modules or external systems. A contract of a single declaration that fits none of those stays in a comment at that declaration.

Delete the comment when breaking the contract, as implementer or as caller, would fail a type check or test, or when the owning doc already states it. Otherwise move it to its home before deleting it.

<!-- Some sentences are adapted from Flutter (BSD-3-Clause), from TigerBeetle, Kubernetes and rust-analyzer (Apache-2.0) and from mattpocock/skills (MIT). -->
