import { Stopped, WindowEnded } from "../../server/runtime/deadline";
import { AccountDenied, attributedCauses, type Reporter } from "../../server/runtime/report";
import { causeChain } from "../../shared/causes";
import { TestEndedHolding, type CleanupScope } from "./scope";
import { assertSame } from "./same";

export type Report = { subject: string; error: unknown };

// The reporter a unit test gives the code under test. It records every cause
// reported to it under the subject it belongs to, taking a group apart as the
// plugin's reporter does (server/runtime/report.ts); the plugin's own stop, a wait's
// time running out and a refused account are never a report. `reports` and `errors` show what was reported so far, for a wait or
// a computation, and acknowledge nothing. A test acknowledges reports only by
// asserting every one reported so far, each with its subject (`assertReports`,
// or `assertReported` through a view that states what it leaves out); when the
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
  // A failure the end of the test caused, by settling a step the test still
  // held, is not the test's to expect, wherever it is reported.
  const endOfTest = (cause: unknown) => causeChain(cause).some(link => link instanceof TestEndedHolding);
  const record = (subject: string, error: unknown) => {
    for (const [label, cause] of attributedCauses(subject, error))
      if (!(cause instanceof Stopped || cause instanceof WindowEnded || cause instanceof AccountDenied) && !endOfTest(cause)) reports.push({ subject: label, error: cause });
  };

  scope.defer(() => {
    const unread = reports.slice(asserted);
    if (unread.length === 0) return;
    const shown = unread.map(({ subject, error }) => `${subject}: ${error instanceof Error ? error.stack : String(error)}`);
    throw new AggregateError(unread.map(report => report.error),
      `${unread.length} report(s) the test did not expect:\n${shown.join("\n")}`);
  });
  // Asserts that `view` of every report so far equals `expected`, each error
  // by identity, and acknowledges them all.
  const assertReported = <T>(view: (all: Report[]) => T, expected: T, message?: string) => {
    const count = reports.length;
    assertSame(view(reports.slice()), expected, message);
    asserted = count;
  };
  const reporter: Reporter = {
    report(subject, error) { record(subject, error); changed(); },
    hostAnswered() { answers++; changed(); },
  };
  return {
    ...reporter,
    // The plugin never logs its own stop, so a stop that reaches its log is kept.
    log(subject: string, error: unknown) { if (!endOfTest(error)) reports.push({ subject, error }); changed(); },
    // Everything reported so far, in order, with its subject.
    get reports(): Report[] { return reports.slice(); },
    // The same, errors only.
    get errors(): unknown[] { return reports.map(report => report.error); },
    assertReported,
    // Asserts every report so far, with its subject.
    assertReports: (expected: Report[], message?: string) => assertReported(all => all, expected, message),
    // How often the code under test said the host answered.
    get answers() { return answers; },
  };
}
export type TestReporter = ReturnType<typeof testReporter>;
