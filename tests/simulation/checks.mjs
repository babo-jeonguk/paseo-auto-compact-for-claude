// The one check loop every simulation and E2E runner uses. A stub: the loop
// is not written yet.
export class RequiredSkipped extends Error {
  name = 'RequiredSkipped';
}

export async function runChecks() {
  throw new Error('not implemented');
}
