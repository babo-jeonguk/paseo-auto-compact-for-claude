// The harness clock's one real implementation: the simulation and E2E suites
// and the scripts that run them read real time only through the clock their
// run is given, and this is the clock a runner gives it (CODING_STANDARDS.md
// "Tests"). It satisfies the server's `Timers` (server/runtime/deadline.ts), so the
// server's bounded waits and pauses run on it too.
//
// Unlike the plugin's own timers these are not unref'd: a runner that is
// waiting must not exit.
export const realClock = {
  // Epoch milliseconds, for what a suite stamps or compares with what the
  // daemon recorded.
  wallNow: () => Date.now(),
  // Elapsed milliseconds on a clock a wall-clock step does not move, for
  // limits and durations.
  now: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: handle => clearInterval(handle),
};
