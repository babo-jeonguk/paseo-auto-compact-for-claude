// A program the cleanup-scope tests run in a process of their own, where an
// unhandled rejection is the process's to see rather than the test runner's
// failure of the test that caused it. It holds one step through a test
// context's scope and ends that test, then prints, as JSON, the unhandled
// rejections the process saw and how the step ended, read only after that:
// `held` leaves the step held for the end to settle; `rejected` has the test
// reject it first, as a test step that nothing awaits.
import { cleanupScope, TestEndedHolding, type ScopeContext } from "./scope";
import { held } from "./gate";

const mode = process.argv[2];
if (mode !== "held" && mode !== "rejected") throw new TypeError(`unknown mode ${String(mode)}`);
const own = new Error("the test's own rejection");
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason: unknown) => { unhandled.push(reason); });
const hooks: (() => unknown)[] = [];
const context: ScopeContext = { after: hook => { hooks.push(hook); }, diagnostic: () => {} };
const step = held<void>(cleanupScope(context));
if (mode === "rejected") step.reject(own);
for (const hook of hooks) await hook();
// Node reports a rejection as unhandled once the microtasks queued with it
// have run, before the next turn starts.
await new Promise(resolve => setImmediate(resolve));
const named = (reason: unknown) => reason === own ? own.message : reason instanceof TestEndedHolding ? "the end of the test" : String(reason);
let ended = "still held";
step.promise.then(() => { ended = "resolved"; }, (error: unknown) => { ended = named(error); });
await new Promise(resolve => setImmediate(resolve));
console.log(JSON.stringify({ step: ended, unhandled: unhandled.map(named) }));
