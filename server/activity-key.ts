// The identity of one native activity: a revision of one generation of one
// observer launch. Only this module knows how the parts are joined; everything
// else compares whole keys, or asks whether there is one.
export const makeActivityKey = (launch: string, generation: string, revision: number): string =>
  `${launch}:${generation}:${revision}`;

function splitActivityKey(key: string) {
  const at = key.lastIndexOf(":");
  return at < 0
    ? { epoch: key, revision: Number.NaN }
    : { epoch: key.slice(0, at), revision: Number(key.slice(at + 1)) };
}

// Whether `next` is an earlier activity than `prior`, which only two revisions
// of one generation can show. Observations are read outside the state
// transaction, so they can commit out of order.
export function staleActivity(prior: string | undefined, next: string | undefined): boolean {
  if (!prior || !next) return false;
  const before = splitActivityKey(prior), after = splitActivityKey(next);
  return before.epoch === after.epoch &&
    Number.isFinite(before.revision) && Number.isFinite(after.revision) &&
    after.revision < before.revision;
}
