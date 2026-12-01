// The one rule for walking a thrown value's causes, used by the client's defect
// report and the server reporter's signature: the value first, then each cause
// while the entry before it is an error, ending at a missing cause, a cause the
// chain already holds, or the limit.
export function causeChain(value: unknown, limit = Infinity): unknown[] {
  const chain: unknown[] = [value];
  const seen = new Set<unknown>([value]);
  while (chain.length < limit) {
    const last = chain[chain.length - 1];
    if (!(last instanceof Error)) break;
    const cause: unknown = last.cause;
    if (cause === null || cause === undefined || seen.has(cause)) break;
    chain.push(cause);
    seen.add(cause);
  }
  return chain;
}
