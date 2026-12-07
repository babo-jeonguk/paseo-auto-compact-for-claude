import { attributedCauses } from "../../server/report";

// Every failure a rejection delivered, in order, each as [the subject it was
// handed over under, or null, and the failure itself], attributed by the
// reporter's own rule. A test compares the whole list (with assertSame), so an
// extra failure, a missing one or one under the wrong subject fails it.
export const failuresOf = (error: unknown) => attributedCauses(null, error);
// The same list ordered by subject, the listing's own (null) last, for an
// outcome whose contract is which failures arrive, each once, and not the order
// in which failures that end together reach it.
export const failuresBySubject = (error: unknown) =>
  failuresOf(error).sort(([left], [right]) => String(left).localeCompare(String(right)));
