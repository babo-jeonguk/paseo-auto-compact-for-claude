class NotImplemented extends Error {}
export async function gate() { throw new NotImplemented('not implemented'); }
export async function retry() { throw new NotImplemented('not implemented'); }
