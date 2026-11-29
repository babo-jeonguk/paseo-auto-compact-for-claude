import { causesOf, SubjectFailure } from "../../server/report";

// Every failure a rejection delivered, in order, each as [the subject it was
// handed over under, or null, and the failure itself], taking groups apart as
// the reporter does. A test compares the whole list (with assertSame), so an
// extra failure, a missing one or one under the wrong subject fails it.
export function failuresOf(error: unknown): [string | null, unknown][] {
  const failures: [string | null, unknown][] = [];
  const take = (subject: string | null, failure: unknown) => {
    for (const cause of causesOf(failure)) {
      if (cause instanceof SubjectFailure) take(cause.subject, cause.cause);
      else failures.push([subject, cause]);
    }
  };
  take(null, error);
  return failures;
}
