import { attributedCauses } from "../../server/runtime/report";

// Every failure a rejection delivered, in order, each as [the subject it was
// handed over under, or null, and the failure itself], attributed by the
// reporter's own rule. A test compares the whole list (with assertSame), so an
// extra failure, a missing one or one under the wrong subject fails it.
export const failuresOf = (error: unknown) => attributedCauses(null, error);
