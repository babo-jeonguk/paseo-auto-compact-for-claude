// The harness clock's one real implementation (CODING_STANDARDS.md "Tests").
const notImplemented = () => { throw new Error("not implemented"); };
export const realClock = {
  wallNow: notImplemented,
  now: notImplemented,
  setTimeout: notImplemented,
  clearTimeout: notImplemented,
  setInterval: notImplemented,
  clearInterval: notImplemented,
};
