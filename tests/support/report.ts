import { Stopped } from "../../server/deadline";
import { causesOf, SubjectFailure, type Reporter } from "../../server/report";
import type { CleanupScope } from "./scope";

export type Report = { subject: string; error: unknown };

// The reporter a unit test gives the code under test. It records every cause
// reported to it under the subject it belongs to, taking a group apart as the
// plugin's reporter does (server/report.ts); the plugin's own stop is never a
// report. Reading `reports` or `errors` is how a test sees what was reported;
// when the test ends, the cleanup scope fails it on any report it never read,
// so a defect that reaches the reporter cannot pass the suite unseen. `log`
// records what a plugin's own reporter logs, for createReporter() and the
// plugin entry. `changed` is called on every report and host answer, so a
// test can wait for one with changes().
export function testReporter(scope: CleanupScope, changed: () => void = () => {}) {
  const reports: Report[] = [];
  // How many reports the test has read; the rest are unexpected.
  let read = 0;
  let answers = 0;
  const record = (subject: string, error: unknown) => {
    for (const cause of causesOf(error)) {
      if (cause instanceof SubjectFailure) record(cause.subject, cause.cause);
      else if (!(cause instanceof Stopped)) reports.push({ subject, error: cause });
    }
  };
  scope.defer(() => {
    const unread = reports.slice(read);
    if (unread.length === 0) return;
    const shown = unread.map(({ subject, error }) => `${subject}: ${error instanceof Error ? error.stack : String(error)}`);
    throw new AggregateError(unread.map(report => report.error),
      `${unread.length} report(s) the test did not expect:\n${shown.join("\n")}`);
  });
  const reporter: Reporter = {
    report(subject, error) { record(subject, error); changed(); },
    cleared: () => {},
    ended: () => {},
    hostAnswered() { answers++; changed(); },
  };
  return {
    ...reporter,
    log(subject: string, error: unknown) { reports.push({ subject, error }); changed(); },
    // Everything reported so far, in order, with its subject.
    get reports(): Report[] { read = reports.length; return reports.slice(); },
    // The same, errors only.
    get errors(): unknown[] { read = reports.length; return reports.map(report => report.error); },
    // How often the code under test said the host answered.
    get answers() { return answers; },
  };
}
export type TestReporter = ReturnType<typeof testReporter>;
