import assert from "node:assert/strict";
import { Stopped } from "../../server/deadline";
import { causesOf, SubjectFailure, type Reporter } from "../../server/report";
import type { CleanupScope } from "./scope";

export type Report = { subject: string; error: unknown };

// The reporter a unit test gives the code under test. It records every cause
// reported to it under the subject it belongs to, taking a group apart as the
// plugin's reporter does (server/report.ts); the plugin's own stop is never a
// report. `reports` and `errors` show what was reported so far, for a wait or
// a computation, and acknowledge nothing. A test acknowledges reports only by
// asserting every one reported so far (`assertReports`, `assertErrors`, or
// `assertReported` through a view that states what it leaves out); when the
// test ends, the cleanup scope fails it on any report no assertion covered,
// so a defect that reaches the reporter cannot pass the suite unseen. `log`
// records what a plugin's own reporter logs, for createReporter() and the
// plugin entry. `changed` is called on every report and host answer, so a
// test can wait for one with changes().
export function testReporter(scope: CleanupScope, changed: () => void = () => {}) {
  const reports: Report[] = [];
  // How many reports an assertion has covered; the rest are unexpected.
  let asserted = 0;
  let answers = 0;
  // Every `cleared` and `ended` call, in order, as "cleared <subject>" or
  // "ended <subject>": how a test sees an owner settle its subject.
  const lifecycle: string[] = [];
  const record = (subject: string, error: unknown) => {
    for (const cause of causesOf(error)) {
      if (cause instanceof SubjectFailure) record(cause.subject, cause.cause);
      else if (!(cause instanceof Stopped)) reports.push({ subject, error: cause });
    }
  };
  scope.defer(() => {
    const unread = reports.slice(asserted);
    if (unread.length === 0) return;
    const shown = unread.map(({ subject, error }) => `${subject}: ${error instanceof Error ? error.stack : String(error)}`);
    throw new AggregateError(unread.map(report => report.error),
      `${unread.length} report(s) the test did not expect:\n${shown.join("\n")}`);
  });
  // Asserts that `view` of every report so far equals `expected`, and
  // acknowledges them all.
  const assertReported = <T>(view: (all: Report[]) => T, expected: T, message?: string) => {
    const count = reports.length;
    assert.deepStrictEqual(view(reports.slice()), expected, message);
    asserted = count;
  };
  const reporter: Reporter = {
    report(subject, error) { record(subject, error); changed(); },
    cleared(subject) { lifecycle.push(`cleared ${subject}`); },
    ended(subject) { lifecycle.push(`ended ${subject}`); },
    hostAnswered() { answers++; changed(); },
  };
  return {
    ...reporter,
    log(subject: string, error: unknown) { reports.push({ subject, error }); changed(); },
    // Everything reported so far, in order, with its subject.
    get reports(): Report[] { return reports.slice(); },
    // The same, errors only.
    get errors(): unknown[] { return reports.map(report => report.error); },
    assertReported,
    // Asserts every report so far, with its subject.
    assertReports: (expected: Report[], message?: string) => assertReported(all => all, expected, message),
    // Asserts every error reported so far.
    assertErrors: (expected: unknown[], message?: string) =>
      assertReported(all => all.map(report => report.error), expected, message),
    // Every subject the code under test cleared or ended so far, in order.
    get lifecycle(): string[] { return lifecycle.slice(); },
    // How often the code under test said the host answered.
    get answers() { return answers; },
  };
}
export type TestReporter = ReturnType<typeof testReporter>;
