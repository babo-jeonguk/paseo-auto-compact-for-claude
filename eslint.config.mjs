import { dirname, relative, resolve } from "node:path";
import js from "@eslint/js";
import pluginQuery from "@tanstack/eslint-plugin-query";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";
import { PROCESS_SUITES as processSuites, TEST_SUPPORT as testSupport, UNIT_TEST_FILES as unitTestFiles }
  from "./tests/support/unit-files.mjs";

// TypeScript files get type information from tsconfig.json. Other formats
// (.mjs and the .mts fixture generator) are linted without it.
const typed = ["**/*.ts", "**/*.tsx"];

// Unit tests run in one process with fakes, wherever their file lives; the
// simulation and E2E suites drive real processes and keep real time. Test
// support modules and the fixture generator are held to the unit-test rules
// too. What a unit test file is comes from the test command's own discovery
// (tests/support/unit-files.mjs), so the two cannot drift.
const unitTests = [...unitTestFiles, ...testSupport, "tests/fixtures/*.generate.mts"];
const tests = [...unitTestFiles, "tests/**"];
const product = ["index.server.ts", "index.client.tsx", "client/**", "server/**", "shared/**", "scripts/**"];
// Code the unit tests run with fakes. The plugin's entry point, the client and
// the scripts run on real time.
const server = ["server/**", "shared/**"];
// What runs inside Claude's Mod sandbox: the observer and the shared modules
// scripts/build-observer.mjs embeds into it.
const mod = ["server/observer/observer-source.mjs", "shared/observer.ts", "shared/queue.ts", "shared/ordinary-turn.ts"];
// The globals Claude's Mod runtime provides beyond the ECMAScript built-ins,
// measured on Claude Code 2.1.337. Every other Node global is absent there.
const modGlobals = new Set(["Temporal", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController",
  "AbortSignal", "crypto", "structuredClone", "console", "performance", "atob", "btoa"]);
const absentInMod = 'Claude\'s Mod runtime has no such global (measured on Claude Code 2.1.337): the observer and ' +
  'the shared modules it embeds use only the ECMAScript built-ins and the globals the runtime provides ' +
  '(eslint.config.mjs modGlobals), and reach everything else through the capabilities `$` gives a hook.';
const modGlobalRules = Object.keys(globals.node).filter(name => !modGlobals.has(name)).sort()
  .map(name => ({ name, message: absentInMod }));

const realTime = 'Unit tests start no real timer with a delay. Move the injected timers on (fakeTimers() in ' +
  'tests/support/timers.ts) and wait on observable state such as a fake being called; the test runner bounds every test, so a wait needs ' +
  'no timer of its own (CODING_STANDARDS.md "Tests").';
const countedWait = 'A unit test waits for a condition through a signal, not by counting loop turns: wait on the fake\'s ' +
  'change (changes() in tests/support/changes.ts) or on the promise of the step itself; the test runner bounds the ' +
  'wait (CODING_STANDARDS.md "Tests").';
const mockTimers = 'Unit tests move product time only through fakeTimers() in tests/support/timers.ts, the one ' +
  'fake of the injected Timers that product code waits on; Node\'s mock timers replace the global timers with ' +
  'other semantics, such as when a due callback runs (CODING_STANDARDS.md "Tests").';
const ownTimerFake = 'A unit test fakes the injected timers only with fakeTimers() in tests/support/timers.ts, ' +
  'which also gives the time they keep (now(), tick(), jump()). A fake written in a test has its own semantics, such ' +
  'as when a due callback runs, which the next test could copy; a fake the shared one cannot express belongs in ' +
  'tests/support/timers.ts with its tests (CODING_STANDARDS.md "Tests").';
const contextMock = 'A unit test mocks through its test context (t.mock), which the runner restores even when the ' +
  'test stops at its bound and its finally never runs; a mock on the shared tracker would outlive it ' +
  '(CODING_STANDARDS.md "Tests").';
const cleanupInFinally = 'A test stopped at the runner\'s bound never reaches its finally, so what acquires something ' +
  'that would outlive the test (a timer, process, server or temporary folder) registers its release with the test\'s ' +
  'cleanup scope (tests/support/scope.ts) as it acquires it; the runner still runs the scope\'s hook. A finally ' +
  'never waits: what must happen at the end of a test, however it ends, is a release registered with the cleanup ' +
  'scope (CODING_STANDARDS.md "Tests").';
const temporaryFolder = 'A unit test creates a temporary folder through its cleanup scope (folder() in ' +
  'tests/support/scope.ts), which registers the removal in the same call, so no step between creating the folder ' +
  'and registering its removal can leak it (CODING_STANDARDS.md "Tests").';
const childProcess = 'A unit test starts a child process through its cleanup scope (spawn() or run() in ' +
  'tests/support/scope.ts), which gives the child a temp directory inside a folder the test owns and ends its whole ' +
  'process tree when the test ends, so nothing it starts or creates outlives the test (CODING_STANDARDS.md "Tests").';
const testHook = 'A unit test registers cleanup with its cleanup scope (defer() in tests/support/scope.ts), whose one ' +
  'hook releases in reverse order of acquisition, runs every release and reports each failure. Hooks registered ' +
  'one by one run in registration order and stop at the first that throws (CODING_STANDARDS.md "Tests").';
const turnWait = 'A unit test does not wait for a bare event-loop turn: work can still act after one. Wait on the ' +
  'promise of the call, on a fake\'s change, or with drained() from tests/support/drained.ts, which takes the turn ' +
  'and then fails if Node still lists a real timer, immediate or I/O request as pending (CODING_STANDARDS.md "Tests").';
const serverRealTime = 'Server code waits on time only through the injected timers (Timers), whose one real ' +
  'implementation is systemTimers in server/runtime/deadline.ts, so a unit test drives every wait and can tell when ' +
  'processing has ended (CODING_STANDARDS.md "Decisions apart from effects").';
const combinedWait = 'Product code, unit tests and the suites wait on several works through waitAll in shared/wait-all.ts, ' +
  'which waits for every work and delivers every failure. A fail-fast combinator consumes the rejection of a work ' +
  'that fails after another already has, and race or any leaves the other works running unowned; a test that ' +
  'waits for whichever of two things happens first waits on observable state (CODING_STANDARDS.md ' +
  '"One rule, one place", "Tests").';
const droppedError = 'This drops an error: a catch with no binding, or a rejection or error handler that takes no ' +
  'error (or only an underscored one), turns every failure into nothing, whatever ' +
  'comment stands beside it. Take the error, handle the conditions it is classified as by type or code, and ' +
  'rethrow or report the rest (CODING_STANDARDS.md "Errors are classified").';
const plainError = 'A plain Error can be told apart only by its wording: give each condition it throws for its own ' +
  'type or code, with what the failure concerns (a path, an ID) as a field, so an owner, a test and the reporter ' +
  'classify it by type (CODING_STANDARDS.md "Errors are classified").';
const heldStep = 'A test holds a step the code under test waits on through held() or gate() in tests/support/gate.ts, ' +
  'given its owner (a unit test\'s cleanup scope, or the run in a suite), which settles a step not yet settled ' +
  'when its owner ends, so the code waiting on it takes its failure path instead of holding the test, and every ' +
  'release behind it, until the runner\'s bound. A resolver captured out of a promise executor or taken from Promise.withResolvers is held by ' +
  'nothing (CODING_STANDARDS.md "Tests").';
const discardedPromise = 'void discards a value, and a promise it discards has no owner: its failure goes nowhere. ' +
  'Await the promise where its outcome is observed, or hand it to its owner (CODING_STANDARDS.md "Errors are classified").';
const definiteAssignment = 'A definite assignment asserts a value present instead of letting the type checker see ' +
  'it set: initialize it, narrow it or handle the case where it is not (CODING_STANDARDS.md "General path first").';
const looseMatcher = 'A test names an error by its type, its code or fields, or, when the test made it, by ' +
  'identity, never by its wording or its constructor\'s name: give assert.rejects and assert.throws a class, ' +
  'sameAs(anInstanceOf(Type, fields)) from tests/support/same.ts, or `error => error === made` ' +
  '(CODING_STANDARDS.md "Tests").';
const testClock = 'A unit test reads time from its fake clock or a fixed value, never the real clock, so it ' +
  'gives the same result whenever it runs: no Date.now, no performance.now, no Date() and no new Date() without ' +
  'an argument (CODING_STANDARDS.md "Tests").';
const harnessClock = 'The simulation and E2E suites and the scripts that run them read real time only through the ' +
  'harness clock their run is given (clock.wallNow() for epoch time, clock.now() for elapsed time), whose one real ' +
  'implementation is realClock in tests/simulation/real-clock.mjs, so a helper that waits or stamps can be driven ' +
  'on fake time (CODING_STANDARDS.md "Tests").';
const scriptClock = 'A script decides on the time it is given; the update CLI\'s entry ' +
  '(scripts/claude-code-update-cli.ts) is the one place that reads the wall clock and passes it on as nowMs ' +
  '(CODING_STANDARDS.md "Decisions apart from effects").';
const ambient = 'Server code takes its clock as a required option and reads it once per decision, and derives ' +
  'what must vary from its input, so the same input gives the same decision and a test can pin it: no real clock ' +
  'and no random number (CODING_STANDARDS.md "Decisions apart from effects").';
const namedTiming = 'A timer or deadline argument is a named constant with an _MS suffix and a comment ' +
  'that says why it has that value (CODING_STANDARDS.md "Named timings").';
const unitLiteral = 'A duration or token count is written through the units in shared/units.ts (10 * SECOND_MS, ' +
  'not 10_000; TOKENS_PER_K, not 1000), the one module where these numbers appear, so no value\'s unit is guessed ' +
  '(CODING_STANDARDS.md "Named timings").';
const timer = "/^(setTimeout|setInterval)$/";
// A call of one of `names` (with or without `new`) by name or through the
// global object with a written key. One reached through another name or a key
// built at run time is left to review: a selector cannot tell what it names.
const globalCall = (names) => `:matches(CallExpression, NewExpression):matches([callee.name=${names}], ` +
  `[callee.object.name=/^global(This)?$/]:matches([callee.computed=false][callee.property.name=${names}], ` +
  `[callee.property.value=${names}], ` +
  `[callee.property.expressions.length=0][callee.property.quasis.0.value.cooked=${names}]))`;
const timersModule = "/^(node:)?timers(\\/promises)?$/";
// A key at `field` of a node whose `computed` sits beside it (`computed` is at
// `field` with its last step replaced), written as a name, a string or a
// template without interpolation. `key` is an esquery value: a quoted name or a
// regular expression.
const writtenAt = (field, key) => {
  const computed = field.replace(/[^.]*$/, "computed");
  return `:matches([${computed}=false][${field}.name=${key}], [${field}.value=${key}], ` +
    `[${field}.expressions.length=0][${field}.quasis.0.value.cooked=${key}])`;
};
// The key of the member expression at `path` ("" for the node itself, or
// "callee." and "object." for one below it).
const writtenKeyMatching = (key, path = "") => writtenAt(`${path}property`, key);
const writtenKey = (name, path = "") => writtenKeyMatching(`'${name}'`, path);
// A member of the built-in `name`, by name or through the global object with a
// written key.
const globalObject = (name) => `:matches([object.name='${name}'], ` +
  `[object.object.name=/^global(This)?$/]${writtenKey(name, "object.")})`;
// The real clock, in two parts. Wall: Date.now called or taken as a value,
// Date() called as a function, which gives the current time as text whatever
// its argument, and new Date() with no time; new Date(x) is a given time.
// Elapsed: performance.now called or taken as a value. Both by name or through
// the global object with a written key. Each group that reads no real clock
// takes both with its own message, and a boundary leaves out what it may read.
const wallClock = `MemberExpression${globalObject("Date")}${writtenKey("now")}, ` +
  `${globalCall("/^Date$/")}:matches(CallExpression, [arguments.length=0])`;
const elapsedClock = `MemberExpression${globalObject("performance")}${writtenKey("now")}`;
const clockRules = (message) => [{ selector: wallClock, message }, { selector: elapsedClock, message }];
// The timer modules loaded at run time, named by a string or a template
// without interpolation: import(), require(), or process.getBuiltinModule()
// (also through the global object).
const written = (path, module = timersModule) => `:matches([${path}value=${module}], ` +
  `[${path}expressions.length=0][${path}quasis.0.value.cooked=${module}])`;
// A timeout signal, by name or through the global object with a written key.
const abortTimeout = `CallExpression > MemberExpression.callee${writtenKey("timeout")}:matches([object.name='AbortSignal'], ` +
  `[object.object.name=/^global(This)?$/]${writtenKey("AbortSignal", "object.")})`;
const moduleLoad = (module) => `ImportExpression${written("source.", module)}, ` +
  `CallExpression:matches([callee.name='require'], ` +
  `[callee.type='MemberExpression']${writtenKey("getBuiltinModule", "callee.")}:matches([callee.object.name='process'], ` +
  `[callee.object.object.name=/^global(This)?$/]${writtenKey("process", "callee.object.")}))${written("arguments.0.", module)}`;
const timersLoad = moduleLoad(timersModule);
const childProcessModule = "/^(node:)?child_process$/";
// The delay argument when a number is written into it, alone or inside an
// expression; 0 (the next turn, or a lower bound) is not a duration. A function
// in that position is a callback; `every` is a timer only on a clock.
const number = "Literal[raw=/^\\.?[0-9]/]:not([value=0])";
const literal = (call, position) =>
  `${call} > :nth-child(${position}):not(:function):matches(${number}, :has(${number}))`;

// A real timer with any delay but 0 (the next turn), whatever the callback
// does. setTimeout is its own rule: the cleanup scope's process time limits
// are the one boundary for it.
const delayed = (names) => `${globalCall(names)}[arguments.length>1]:not([arguments.1.value=0])`;
const delayedTimeout = { selector: delayed("/^setTimeout$/"), message: realTime };
// An assert call by its method name, written as a name or a key.
const assertCall = (names) => `CallExpression[callee.object.name='assert']${writtenKeyMatching(names, "callee.")}`;
const errorCheck = assertCall("/^(rejects|throws)$/");
const wordingLiteral = "/^(Literal|TemplateLiteral)$/";
// Rules for every unit test and its support modules.
const unitTestRules = [
        delayedTimeout,
        {
          selector: delayed("/^setInterval$/"),
          message: realTime,
        },
        {
          // A timeout signal is a real timer, whatever its delay.
          selector: abortTimeout,
          message: realTime,
        },
        {
          // Everything these modules offer but setImmediate waits in real time.
          selector: `ImportDeclaration[source.value=${timersModule}] > ` +
            ":matches(ImportSpecifier:not([imported.name='setImmediate'], [imported.value='setImmediate']), " +
            "ImportNamespaceSpecifier, ImportDefaultSpecifier)",
          message: realTime,
        },
        {
          // A counted loop that awaits and also stops on a condition: a wait
          // for state that gives up after a number of turns. A fixed number of
          // steps (advancing a clock N times) checks no condition and passes.
          selector: "ForStatement:has(AwaitExpression):matches([test.type='LogicalExpression'], " +
            ":has(BreakStatement), :has(ReturnStatement))",
          message: countedWait,
        },
        {
          // A while or do-while loop that awaits and counts its own turns: an
          // increment, a decrement, or adding or subtracting a number. A loop
          // that waits on state alone passes, and so does one that adds up
          // what it reads (`received += chunk.length`).
          selector: ":matches(WhileStatement, DoWhileStatement):has(AwaitExpression):has(:matches(UpdateExpression, " +
            "AssignmentExpression[operator=/^[-+]=$/][right.type='Literal'], " +
            "AssignmentExpression[operator='='][right.type='BinaryExpression'][right.operator=/^[-+]$/]" +
            "[right.right.type='Literal']))",
          message: countedWait,
        },
        {
          // The shared tracker's mocks that patch state other tests also see.
          // mock.fn() makes a standalone function and patches nothing. Its
          // timers are a finding of their own outside the support modules.
          selector: "MemberExpression[object.name='mock'][property.name=/^(method|getter|setter|property|module)$/]",
          message: contextMock,
        },
        {
          selector: timersLoad,
          message: realTime,
        },
        {
          // A rejection or throw check that accepts any error.
          selector: `${errorCheck}[arguments.length<2]`,
          message: looseMatcher,
        },
        {
          // A string, template or regex as the matcher, alone or as a branch
          // of a conditional; a string there is only the failure's message.
          selector: `${errorCheck} > :nth-child(2):matches([type=${wordingLiteral}], ` +
            `ConditionalExpression:matches([consequent.type=${wordingLiteral}], [alternate.type=${wordingLiteral}]))`,
          message: looseMatcher,
        },
        {
          // A validation object that names the message.
          selector: `${errorCheck} > ObjectExpression:nth-child(2) > Property${writtenAt("key", "'message'")}`,
          message: looseMatcher,
        },
        {
          selector: `MemberExpression${writtenKey("name")}${writtenKey("constructor", "object.")}`,
          message: looseMatcher,
        },
        {
          // A pattern over an error's message.
          selector: `${assertCall("/^(match|doesNotMatch)$/")} > MemberExpression:nth-child(1)${writtenKey("message")}`,
          message: looseMatcher,
        },
        // The real clock, wall and elapsed.
        ...clockRules(testClock),
        {
          // A wait inside finally: it runs only when the test body ends on its
          // own. A finally that only calls something passes; a held step needs
          // none, as the cleanup scope settles it at the end.
          selector: "TryStatement > BlockStatement.finalizer :matches(AwaitExpression, ForOfStatement[await=true])",
          message: cleanupInFinally,
        },
];
// Node's mock timers on the shared tracker (`mock.timers`) or a test context
// (`t.mock.timers`). Outside the support modules both are a second fake of
// product time; inside them only the shared tracker's outlives the test.
const mockTimersAt = (object) => `MemberExpression${writtenKey("timers")}${object}`;
const sharedTrackerTimers = mockTimersAt("[object.name='mock']");
const mockTimersRules = [{
  selector: `${sharedTrackerTimers}, ${mockTimersAt(`[object.type='MemberExpression']${writtenKey("mock", "object.")}`)}`,
  message: mockTimers,
}];
// A timer fake of a test's own: an object or class that provides both
// setTimeout and clearTimeout under written names. One that spreads the shared
// fake and overrides one of them observes it and passes.
const ownKey = (name) => `:matches(Property, MethodDefinition, PropertyDefinition)${writtenAt("key", `'${name}'`)}`;
const ownTimerFakeRules = [{
  selector: `:matches(ObjectExpression, ClassBody):has(> ${ownKey("setTimeout")}):has(> ${ownKey("clearTimeout")})`,
  message: ownTimerFake,
}];
const sharedMockTimersRules = [{ selector: sharedTrackerTimers, message: contextMock }];
// Cleanup that bypasses the test's scope: a temporary folder made directly,
// whose removal the caller registers only afterwards, a hook of the test
// runner, which runs outside the scope's order, and a child process, whose
// temp files and descendants the test would not own. The support modules are
// exempt: the scope and the programs its tests start live there.
const scopeRules = [
  {
    selector: ":matches(ImportSpecifier[imported.name=/^mkdtemp(Sync)?$/], " +
      `MemberExpression${writtenKeyMatching("/^mkdtemp(Sync)?$/")}, ` +
      "ObjectPattern > Property[key.name=/^mkdtemp(Sync)?$/])",
    message: temporaryFolder,
  },
  {
    selector: `CallExpression > MemberExpression.callee:matches(${writtenKey("after")}, ${writtenKey("afterEach")}), ` +
      "ImportDeclaration[source.value='node:test'] > ImportSpecifier[imported.name=/^(after|afterEach)$/]",
    message: testHook,
  },
  {
    // Types alone start nothing.
    selector: `ImportDeclaration[source.value=${childProcessModule}]:not([importKind='type'])` +
      ":has(> :matches(ImportDefaultSpecifier, ImportNamespaceSpecifier, ImportSpecifier:not([importKind='type']))), " +
      `ExportNamedDeclaration[source.value=${childProcessModule}]:not([exportKind='type']):has(> ExportSpecifier:not([exportKind='type'])), ` +
      `ExportAllDeclaration[source.value=${childProcessModule}]:not([exportKind='type']), ` +
      moduleLoad(childProcessModule),
    message: childProcess,
  },
];
// A wait for one event-loop turn: an immediate, a timer or interval with no
// delay, or setImmediate imported from the timer modules (loading them at run
// time is a real-time finding already). Test support modules are exempt:
// drained() takes its turn there, and so does the fake timers' tick.
const turnWaitRules = [
  {
    selector: `${globalCall("/^setImmediate$/")}, ` +
      `${globalCall("/^(setTimeout|setInterval)$/")}:matches([arguments.length<2], [arguments.1.value=0]), ` +
      `ImportDeclaration[source.value=${timersModule}] > ImportSpecifier:matches([imported.name='setImmediate'], ` +
      "[imported.value='setImmediate'])",
    message: turnWait,
  },
];
const namedTimingRules = [{
  selector: [
    literal(`CallExpression:matches([callee.name=${timer}], [callee.property.name=${timer}])`, 2),
    // The waits and a component's waits on its lifetime (server/runtime/deadline.ts):
    // the window, operation end and read cap.
    literal("CallExpression[callee.name=/^(watch|waitUntil|window|joinUntil|runUntil|readUntil)$/]", 2),
    literal("CallExpression[callee.name=/^(joinUntil|runUntil)$/]", 3),
    literal("CallExpression[callee.name='readUntil']", 6),
    literal("CallExpression[callee.name='pauseUntil']", 1),
    literal("CallExpression[callee.property.name=/^(watch|window)$/]", 2),
    literal("CallExpression[callee.property.name=/^(every|after)$/]:matches([callee.object.name='clock'], " +
      "[callee.object.property.name='clock'])", 1),
    literal("CallExpression[callee.object.name='AbortSignal'][callee.property.name='timeout']", 1),
    // The harness waits (tests/simulation/scope.mjs): waitFor's limit,
    // pause's duration and bounded's `ms` option.
    literal("CallExpression[callee.name='waitFor']", 3),
    literal("CallExpression[callee.name='pause']", 1),
    `CallExpression[callee.name='bounded'] > ObjectExpression:nth-child(3) > Property${writtenAt("key", "'ms'")}` +
      ` > :not(:function):matches(${number}, :has(${number}))`,
  ].join(", "),
  message: namedTiming,
}];
// The numbers of a second, a minute and an hour in milliseconds, and of the
// token unit "k", by value, so every spelling (1_000, 1e3, 1000.0) matches and
// a string does not. shared/units.ts names them once and is the boundary.
const unitLiteralRules = [{
  selector: "Literal[value=type(number)]:matches([value=1000], [value=60000], [value=3600000])",
  message: unitLiteral,
}];
// A count of a named duration is a count, not a duration: a whole-seconds
// literal directly multiplied by an identifier or member property named *_MS,
// in either order. A whole-seconds literal anywhere else in the value still
// makes the value a raw duration.
const namedDuration = `:matches(Identifier[name=/_MS$/], MemberExpression${writtenAt("property", "/_MS$/")})`;
const countDuration = `BinaryExpression[operator='*']:has(> ${namedDuration}) > Literal`;
// A whole number of seconds in milliseconds, in decimal spellings: digits
// with separators, a fraction of zeros (5000.0, 5_000.0_0) and a non-negative
// integer exponent (5e3, 15e3, 50e2, 1e4, 1e010). Hexadecimal, octal and
// binary, negative exponents (50_000e-1), separators inside an exponent and
// fractional mantissas with exponents (1.5e4) are left to review: no code has
// them. The values the unit rule rejects already are left to it.
const zeroFraction = "(?:\\.(?:0(?:_?0)*)?)?";
const wholeSeconds = "Literal[value=type(number)][raw=/^(?:" +
  `[1-9](?:_?[0-9])*(?:_?0){3}${zeroFraction}(?:e\\+?0+)?|` +
  `[1-9](?:_?[0-9])*(?:_?0){2}${zeroFraction}e\\+?0*1|` +
  `[1-9](?:_?[0-9])*_?0${zeroFraction}e\\+?0*2|` +
  `[1-9](?:_?[0-9])*${zeroFraction}e\\+?0*(?:[3-9]|[1-9][0-9]+)` +
  ")$/i]" +
  `:not(${countDuration}):not([value=1000]):not([value=60000]):not([value=3600000])`;
const inDuration = `:not(:function):matches(${wholeSeconds}, :has(${wholeSeconds}))`;
const durationKey = "/^(timeout|ms|.*(Ms|MS))$/";
const durationUnitRules = [{
  selector: [
    `VariableDeclarator[id.name=/_MS$/] > ${inDuration}.init`,
    // Only bounded's own `ms` option is the named-timing rule's already.
    `Property${writtenAt("key", durationKey)}:not(CallExpression[callee.name='bounded'] > ` +
      `ObjectExpression:nth-child(3) > Property${writtenAt("key", "'ms'")}) > ${inDuration}.value:not(AssignmentPattern)`,
    `AssignmentPattern[left.name=${durationKey}] > ${inDuration}.right`,
    // A default under a written duration key, whatever local name it binds.
    `Property${writtenAt("key", durationKey)} > AssignmentPattern.value > ${inDuration}.right`,
  ].join(", "),
  message: unitLiteral,
}];

// Real time reached in server code and the suites: a global timer or
// immediate, a timeout signal, or the timer modules imported, re-exported or
// loaded as a built-in by a written name. The two groups share the inventory,
// each with its own boundary's message. The global setTimeout and setInterval
// are their own rule: the one real implementation of Timers is the boundary
// for them.
const realTimeReached = [
  globalCall("/^(setTimeout|setInterval)$/"),
  globalCall("/^setImmediate$/"),
  abortTimeout,
  `:matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration)[source.value=${timersModule}]`,
  timersLoad,
];
const globalTimer = { selector: realTimeReached[0], message: serverRealTime };
const serverRealTimeRules = [globalTimer, {
  selector: realTimeReached.slice(1).join(", "),
  message: serverRealTime,
}];
// The suites wait on real time no more than server code does: the same ways of
// reaching it reach real time rather than the harness clock they are given.
const suiteRealTimeRules = [{
  selector: realTimeReached.join(", "),
  message: harnessClock,
}];

// A plain Error, made with or without `new`, by name or through the global
// object with a written key. A subclass of Error and the other built-in error
// types are not this rule's.
const plainErrorRules = [{ selector: globalCall("/^Error$/"), message: plainError }];

// A variable or class property declared definitely assigned (`let x!`,
// `x!: T`). Non-null assertions are typescript-eslint's own rule below.
const definiteRules = [{
  selector: "VariableDeclarator[definite=true], PropertyDefinition[definite=true]",
  message: definiteAssignment,
}];

// The real clock and a random number in server code: the wall and elapsed
// clock, and `Math.random` called or taken as a value, by name or through the
// global object with a written key. The plugin's entry point wires the wall
// clock in, and server/runtime/deadline.ts reads elapsed time for the real Timers.
const realClockRules = clockRules(ambient);
const randomSelector = `MemberExpression${globalObject("Math")}${writtenKey("random")}`;
const randomRules = [{
  selector: randomSelector,
  message: ambient,
}];
// The client reads time only through its shared clock, so one clock decides
// every time-based display and a test drives it with fake timers.
const clientClock = 'The client reads time only through its shared clock (sharedClock in client/common/clock.ts), so one ' +
  'clock decides every time-based display and a test drives it with fake timers; systemClockTimers there is its one ' +
  'real clock (CODING_STANDARDS.md "Decisions apart from effects").';
const clientClockRules = clockRules(clientClock);
// The suites and the scripts that run them read real time through the harness
// clock; scripts decide on the time their entry passes them.
const suiteClockRules = clockRules(harnessClock);
const scriptClockRules = clockRules(scriptClock);
// The client's operation IDs are its one source of randomness, owned by
// client/conversation/operation-id.ts, so every other client module takes its IDs as given.
const clientRandom = 'The client takes a random number only in client/conversation/operation-id.ts, the one module where ' +
  'operation IDs get their randomness, so every other client module takes the ID source it is given ' +
  '(CODING_STANDARDS.md "Decisions apart from effects").';
const clientRandomRules = [{
  selector: randomSelector,
  message: clientRandom,
}];

// A built-in promise combinator on Promise (also through the global object
// with a written key), by name or with a written key, called or taken as a
// value, or destructured from it. One reached through another name is left to
// review.
const combinators = "/^(all|allSettled|race|any)$/";
const promiseAt = (path) => `:matches([${path}name='Promise'], ` +
  `[${path}object.name=/^global(This)?$/]${writtenKey("Promise", path)})`;
const combinatorRules = [{
  selector: `MemberExpression${promiseAt("object.")}${writtenKeyMatching(combinators)}, ` +
    `:matches(VariableDeclarator${promiseAt("init.")} > ObjectPattern.id, ` +
    `AssignmentExpression${promiseAt("right.")} > ObjectPattern.left) > Property${writtenAt("key", combinators)}`,
  message: combinedWait,
}];

// A resolver captured by hand: an assignment, to a variable or a property, made
// directly in a promise executor (`new Promise`, also through the global object
// with a written key) and not inside a callback the executor registers, and
// Promise.withResolvers called, taken as a value or destructured. A resolver
// handed out through a collection (`waiting.push(resolve)`) reads the same as a
// stored callback and is left to review. One rule, so the held-step helpers'
// module is a boundary that lifts it alone.
const executor = `NewExpression${promiseAt("callee.")} > :function:first-child`;
const capturedResolver = {
  selector: `${executor} AssignmentExpression:not(${executor} :function:not(${executor}) AssignmentExpression), ` +
    `MemberExpression${globalObject("Promise")}${writtenKey("withResolvers")}, ` +
    `:matches(VariableDeclarator${promiseAt("init.")} > ObjectPattern.id, ` +
    `AssignmentExpression${promiseAt("right.")} > ObjectPattern.left) > Property${writtenAt("key", "'withResolvers'")}`,
  message: heldStep,
};
const capturedResolverRules = [capturedResolver];

// A value discarded with void. Its own list, so product code can take it with
// the floating-promise rule's ignoreVoid turned off. `void` as a type is not an
// expression and passes.
const voidRules = [{ selector: "UnaryExpression[operator='void']", message: discardedPromise }];

// A handler that takes no error: a catch with no binding, a function given as
// a rejection handler (`.catch`'s first argument, `.then`'s second) or as an
// 'error' listener with no parameter or an underscored one. A named function
// passed instead (`.catch(report)`) is the owner and passes.
const noError = ":matches([params.length=0], [params.0.type='Identifier'][params.0.name=/^_/])";
const listeners = "/^(on|once|addListener|prependListener|prependOnceListener|addEventListener)$/";
const droppedErrorRules = [{
  selector: [
    "CatchClause[param=null]",
    `CallExpression${writtenKey("catch", "callee.")} > :function:nth-child(1)${noError}`,
    `CallExpression${writtenKey("then", "callee.")} > :function:nth-child(2)${noError}`,
    `CallExpression${writtenKeyMatching(listeners, "callee.")}${written("arguments.0.", "'error'")} > ` +
      `:function:nth-child(2)${noError}`,
  ].join(", "),
  message: droppedError,
}];

// A TypeScript directive, read with TypeScript's own grammar (singleLinePragmaRegEx
// and commentDirectiveRegEx* in typescript/lib/typescript.js): the check and
// nocheck pragmas belong to a line comment, and TypeScript lowercases their
// name and reads it whole; the ignore and expect-error directives are read as
// written at the start of a line comment or of a block comment's last line.
// typescript-eslint's ban-ts-comment reads the pragmas case-sensitively and by
// prefix, so it passes `// @TS-NOCHECK` and rejects `// @ts-checked by ...`.
const pragma = /^\/\/\/?\s*@([^\s:]+)(?:[\s:]|$)/;
const lineDirective = /^\/\/\/?\s*@(ts-expect-error|ts-ignore)/;
const blockDirective = /^(?:\/|\*)*\s*@(ts-expect-error|ts-ignore)/;
const typescriptDirective = (comment) => {
  if (comment.type === "Line") {
    const name = pragma.exec(`//${comment.value}`)?.[1].toLowerCase();
    if (name === "ts-check" || name === "ts-nocheck") return name;
    return lineDirective.exec(`//${comment.value}`)?.[1];
  }
  if (comment.type !== "Block") return undefined;
  const lastLine = `/*${comment.value}`.split(/\r\n?|[\n\u2028\u2029]/).at(-1).trimStart();
  return blockDirective.exec(lastLine)?.[1];
};
const directives = {
  rules: {
    "typescript-directive": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          directive: 'A TypeScript directive ("@{{name}}") changes from a comment what the type checker reports, ' +
            'with or without a description: which files are checked is set in tsconfig.json, and a type error is ' +
            'fixed in the code (CODING_STANDARDS.md "Comments say why").',
        },
      },
      create: (context) => ({
        Program() {
          for (const comment of context.sourceCode.getAllComments()) {
            const name = typescriptDirective(comment);
            if (name) context.report({ loc: comment.loc, messageId: "directive", data: { name } });
          }
        },
      }),
    },
  },
};

// A double type assertion: an assertion whose value is itself an assertion,
// parentheses included, since they make no node. It tells the type checker a
// value is any type at all (#78).
const doubleAssertion = 'A double type assertion lets any value pass as the type, so a fake or fixture built with one can ' +
  'drift from what it stands in for without a type error. Build a real value of the type, narrow it, or type the seam ' +
  '(CODING_STANDARDS.md "General path first").';
const doubleAssertionRules = [{
  selector: ":matches(TSAsExpression, TSTypeAssertion):has(> :matches(TSAsExpression, TSTypeAssertion))",
  message: doubleAssertion,
}];

// A type assertion on a parsed JSON value: JSON.parse answers any, and an
// assertion from any passes the no-unsafe rules. The parse is reached directly,
// through the global object or with a written key, and through up to two
// wrappers that change nothing at run time (a non-null assertion, satisfies, an
// optional chain); parentheses make no node. Deeper nesting is left to review.
const parsedAssertion = 'A parsed value is unknown: narrow it with isRecord in shared/records.ts or a schema, never ' +
  'cast it (CODING_STANDARDS.md "Durable state stays compatible").';
const jsonParse = `CallExpression.expression[callee.type='MemberExpression']${writtenKey("parse", "callee.")}` +
  `:matches([callee.object.name='JSON'], [callee.object.object.name=/^global(This)?$/]${writtenKey("JSON", "callee.object.")})`;
const assertion = ":matches(TSAsExpression, TSTypeAssertion)";
const transparent = ":matches(TSNonNullExpression, TSSatisfiesExpression, ChainExpression).expression";
const parsedAssertionRules = [{
  selector: [`${assertion} > ${jsonParse}`, `${assertion} > ${transparent} > ${jsonParse}`,
    `${assertion} > ${transparent} > ${transparent} > ${jsonParse}`].join(", "),
  message: parsedAssertion,
}];

// Starting the plugin's entry. Every node that names a module source is
// checked: an import or re-export declaration, an `export *`, a dynamic import,
// a require or process.getBuiltinModule call, and a TypeScript import-equals.
// With the entry's relative path written as the source, only a named import or
// re-export of its other exports (RequestFailed) passes; each rejected
// declaration or call is one finding. The path is matched as written, not
// resolved; a wrapped or computed source, a member loader such as
// module.require, and type positions are left to review.
const entryStart = 'Unit tests start the plugin\'s entry through startEntry in tests/support/plugin-host.ts, which ' +
  'passes the fake clock\'s time and timers, so the entry never falls back to the real ones (CODING_STANDARDS.md "Tests").';
const entryModule = "/^\\.\\.?\\/(.+\\/)?index\\.server(\\.[mc]?[jt]s)?$/";
const defaultName = (field) => `:matches([${field}.name='default'], [${field}.value='default'])`;
const entrySource = written("source.", entryModule);
const entryStartRules = [{
  selector: [
    `ImportDeclaration${entrySource}:matches([specifiers.length=0], ` +
      `:has(> :matches(ImportDefaultSpecifier, ImportNamespaceSpecifier)), :has(> ImportSpecifier${defaultName("imported")}))`,
    `ExportNamedDeclaration${entrySource}:matches([specifiers.length=0], :has(> ExportSpecifier${defaultName("local")}))`,
    `ExportAllDeclaration${entrySource}`,
    moduleLoad(entryModule),
    `TSImportEqualsDeclaration[moduleReference.type='TSExternalModuleReference']${written("moduleReference.expression.", entryModule)}`,
  ].join(", "),
  message: entryStart,
}];

// Server code reaches the disk only through the Files it is given, whose one
// real implementation is systemFiles in server/runtime/files.ts, so a test records
// every disk call the code under test makes and moves fake time only once that
// work has ended. The rule rejects these forms naming the file system module,
// its source matched as written: imports (type-only ones included),
// re-exports, import(), require, process.getBuiltinModule and import-equals.
const fileSystem = 'Server code reaches the disk only through the Files it is given, whose one real implementation ' +
  'is systemFiles in server/runtime/files.ts, so a test records every disk call and moves fake time only once that work has ' +
  'ended (CODING_STANDARDS.md "Decisions apart from effects").';
const fileSystemModule = "/^(node:)?fs(\\/promises)?$/";
const fileSystemSource = written("source.", fileSystemModule);
const fileSystemRules = [{
  selector: [
    `ImportDeclaration${fileSystemSource}`,
    `ExportNamedDeclaration${fileSystemSource}`,
    `ExportAllDeclaration${fileSystemSource}`,
    moduleLoad(fileSystemModule),
    `TSImportEqualsDeclaration[moduleReference.type='TSExternalModuleReference']${written("moduleReference.expression.", fileSystemModule)}`,
  ].join(", "),
  message: fileSystem,
}];

// Which folders a product folder may import from, type imports included
// (docs/development.md "Execution"); every one may import from shared/ too. A
// folder that is not listed imports from shared/ only, until it is added here.
const folderImports = {
  "server/reservation": ["server/compaction", "server/state", "server/runtime"],
  "server/compaction": ["server/state", "server/runtime"],
  "server/paseo": ["server/observer", "server/state", "server/runtime"],
  "server/observer": ["server/state", "server/runtime"],
  "server/state": ["server/runtime"],
  "server/runtime": [],
  "client/conversation": ["client/sync", "client/common"],
  "client/settings": ["client/sync", "client/common"],
  "client/sync": ["client/common"],
  "client/common": [],
};
// The folder a path is in: "shared", a folder one below "server" or "client"
// with all that is nested in it, or "server" or "client" itself for a file
// directly there. A source may name a listed folder alone, for its index.
const folderOf = (path) => {
  const names = relative(import.meta.dirname, path).split(/[\\/]/);
  const folder = names.slice(0, 2).join("/");
  return names[0] !== "shared" && (names.length > 2 || folder in folderImports) ? folder : names[0];
};
// Compares where a relative source leads, not how it is written, in every form
// that names a module; a source computed at run time is left to review.
const folders = {
  rules: {
    "import-direction": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          direction: "{{from}} does not import from {{to}}, only from {{open}}: imports between the product's folders " +
            'go one way (folderImports in eslint.config.mjs, docs/development.md "Execution").',
        },
      },
      create: (context) => {
        const file = resolve(context.cwd, context.filename);
        const from = folderOf(file);
        const open = [...folderImports[from] ?? [], "shared"];
        const check = (node) => {
          const source = node?.type === "TemplateLiteral" && !node.expressions.length ? node.quasis[0].value.cooked : node?.value;
          if (typeof source !== "string" || !/^\.\.?(\/|$)/.test(source)) return;
          const to = folderOf(resolve(dirname(file), source));
          if (to !== from && !open.includes(to)) context.report({ node, messageId: "direction", data: { from, to, open: open.join(", ") } });
        };
        return {
          "ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression, TSImportType": node => check(node.source),
          "TSImportEqualsDeclaration > TSExternalModuleReference": node => check(node.expression),
          "CallExpression[callee.name='require']": node => check(node.arguments[0]),
        };
      },
    },
  },
};

// The selectors of each group of files, listed once so a boundary below takes
// the same list less the one rule it is the boundary for.
const testSupportSyntax = [...unitTestRules, ...sharedMockTimersRules, ...droppedErrorRules, ...combinatorRules,
  ...definiteRules, ...capturedResolverRules, ...voidRules, ...doubleAssertionRules, ...parsedAssertionRules,
  ...entryStartRules];
// Claude's Mod loader reads the environment variables a Mod uses and the hooks
// it registers from the calls themselves, and refuses to load a Mod that names
// one any other way (measured on Claude Code 2.1.337): `$.env.get` and
// `$.env.set` take a written name, `on` a written hook name and a handler or
// two, and a registration's `.catch` one handler and nothing else, with nothing
// chained after it. A written name is a string or a template with no substitution. These
// read the spellings `$` and `on`; a renamed binding is left to the native run.
const modLoader = "Claude's Mod loader refuses this, so the observer never loads (Host compatibility by " +
  "capability): name an environment variable or hook with a written string, register a hook with a name and " +
  "one or two more arguments, none spread, and give its .catch one handler with nothing chained after it.";
const writtenName = ":not([arguments.0.value=type(string)], [arguments.0.type='TemplateLiteral'][arguments.0.expressions.length=0])";
const registration = "CallExpression[callee.type='Identifier'][callee.name='on']";
const registrationCatch = `CallExpression[callee.type='MemberExpression'][callee.property.name='catch']` +
  `[callee.object.type='CallExpression'][callee.object.callee.type='Identifier'][callee.object.callee.name='on']`;
const modLoaderRules = [
  { selector: "CallExpression[callee.type='MemberExpression'][callee.object.type='MemberExpression']" +
    "[callee.object.object.name='$'][callee.object.property.name='env'][callee.property.name=/^(get|set)$/]" + writtenName,
  message: modLoader },
  { selector: `${registration}:matches(${writtenName}, [arguments.length<2], [arguments.length>3], ` +
    "[arguments.1.type='SpreadElement'], [arguments.2.type='SpreadElement'])", message: modLoader },
  { selector: `${registrationCatch}:matches([arguments.length!=1], [arguments.0.type='SpreadElement'], ` +
    "[arguments.0.type='Literal'])", message: modLoader },
  { selector: `MemberExpression[object.type='CallExpression'][object.callee.type='Identifier'][object.callee.name='on']` +
    ":matches(:not([property.name='catch']), :not(CallExpression > MemberExpression.callee))", message: modLoader },
  { selector: `MemberExpression[object.type='CallExpression'][object.callee.type='MemberExpression']` +
    `[object.callee.property.name='catch'][object.callee.object.type='CallExpression']` +
    `[object.callee.object.callee.type='Identifier'][object.callee.object.callee.name='on']`, message: modLoader },
];

const serverSyntax = [...namedTimingRules, ...unitLiteralRules, ...durationUnitRules, ...serverRealTimeRules, ...combinatorRules, ...plainErrorRules,
  ...definiteRules, ...realClockRules, ...randomRules, ...voidRules, ...doubleAssertionRules, ...parsedAssertionRules,
  ...fileSystemRules];
const scriptSyntax = [...namedTimingRules, ...unitLiteralRules, ...durationUnitRules, ...plainErrorRules, ...definiteRules, ...droppedErrorRules,
  ...voidRules, ...combinatorRules, ...doubleAssertionRules, ...parsedAssertionRules, ...scriptClockRules];
// What the simulation and E2E suites and the snapshot runner end with.
const suiteSyntax = [...namedTimingRules, ...unitLiteralRules, ...durationUnitRules, ...plainErrorRules, ...combinatorRules, ...capturedResolverRules,
  ...voidRules, ...definiteRules, ...doubleAssertionRules, ...parsedAssertionRules, ...droppedErrorRules, ...suiteClockRules,
  ...suiteRealTimeRules];
// What the client ends with; the client's one real clock takes this list less
// its clock rule, and its operation-ID module takes this list less its random
// rule.
const clientSyntax = [...namedTimingRules, ...unitLiteralRules, ...durationUnitRules, ...droppedErrorRules, ...plainErrorRules,
  ...definiteRules, ...clientClockRules, ...clientRandomRules, ...combinatorRules, ...voidRules, ...doubleAssertionRules, ...parsedAssertionRules];
const without = (rules, ...boundaries) => rules.filter(rule => !boundaries.includes(rule));
// TanStack Query's recommended rules, each taken from its own config as an
// error (the config lists one as a warning).
const queryRules = Object.fromEntries(
  pluginQuery.configs["flat/recommended"].flatMap(entry => Object.keys(entry.rules ?? {})).map(name => [name, "error"]),
);

// A later entry's no-restricted-syntax replaces an earlier one's for the same
// file, so each entry lists every selector that applies to its files, and a
// boundary entry comes after its group's.
export const projectRules = [
  {
    // A comment never turns a rule off. With inline configuration off, a
    // directive (eslint-disable, /* eslint ... */, /* global ... */) has no
    // effect and is reported as a warning, which fails lint; a file that is the
    // boundary for a rule is an entry here that names the standard it
    // implements. A TypeScript directive changes from a comment what the type
    // checker reports, so none is allowed, with or without a description; the
    // directive rule above replaces ban-ts-comment, which misreads the pragmas.
    linterOptions: { noInlineConfig: true },
    plugins: { "@typescript-eslint": tseslint.plugin, directives },
    rules: {
      "@typescript-eslint/ban-ts-comment": "off",
      "directives/typescript-directive": "error",
    },
  },
  {
    // Tests put modules of several folders together, and so do the entry points.
    files: ["server/**", "client/**", "shared/**"],
    ignores: tests,
    plugins: { folders },
    rules: { "folders/import-direction": "error" },
  },
  {
    files: unitTests,
    ignores: [...testSupport, ...processSuites],
    rules: { "no-restricted-syntax": ["error", ...unitTestRules, ...mockTimersRules, ...ownTimerFakeRules, ...turnWaitRules,
      ...scopeRules, ...droppedErrorRules, ...combinatorRules, ...definiteRules, ...capturedResolverRules, ...voidRules,
      ...doubleAssertionRules, ...parsedAssertionRules, ...entryStartRules] },
  },
  {
    files: testSupport,
    rules: { "no-restricted-syntax": ["error", ...testSupportSyntax] },
  },
  {
    // The cleanup scope's process time limits end a real process's whole tree
    // and bound its cleanup, so they keep real time (CODING_STANDARDS.md "Tests").
    files: ["tests/support/scope.ts"],
    rules: { "no-restricted-syntax": ["error", ...without(testSupportSyntax, delayedTimeout)] },
  },
  {
    // The held-step helpers hand a promise's resolver out in one place, so a
    // held step has one implementation (CODING_STANDARDS.md "Tests").
    files: ["tests/support/gate.ts"],
    rules: { "no-restricted-syntax": ["error", ...without(testSupportSyntax, capturedResolver)] },
  },
  {
    // startEntry, the one start of the plugin's entry in unit tests, on fake
    // time (CODING_STANDARDS.md "Tests").
    files: ["tests/support/plugin-host.ts"],
    rules: { "no-restricted-syntax": ["error", ...without(testSupportSyntax, entryStartRules[0])] },
  },
  {
    // A value a test or a suite asserts present fails, when it is not, far
    // from the cause.
    files: [...unitTests, ...processSuites, "tests/snapshot.mjs", "tests/ci/**"],
    rules: { "@typescript-eslint/no-non-null-assertion": "error" },
  },
  {
    // The client reads time only through its shared clock, whose one real
    // clock is in client/common/clock.ts (the entry below), and throws only its own
    // error types.
    files: ["client/**", "index.client.tsx"],
    ignores: tests,
    rules: { "no-restricted-syntax": ["error", ...clientSyntax] },
  },
  {
    // systemClockTimers, the client's one real clock (CODING_STANDARDS.md
    // "Decisions apart from effects").
    files: ["client/common/clock.ts"],
    rules: { "no-restricted-syntax": ["error", ...without(clientSyntax, ...clientClockRules)] },
  },
  {
    // client/conversation/operation-id.ts, the client's one module that takes a random
    // number (CODING_STANDARDS.md "Decisions apart from effects").
    files: ["client/conversation/operation-id.ts"],
    rules: { "no-restricted-syntax": ["error", ...without(clientSyntax, clientRandomRules[0])] },
  },
  {
    files: ["scripts/**"],
    ignores: tests,
    rules: { "no-restricted-syntax": ["error", ...scriptSyntax] },
  },
  {
    // The unit-test command is a script: it starts the test runner.
    files: ["tests/unit.mjs"],
    rules: { "no-restricted-syntax": ["error", ...scriptSyntax] },
  },
  {
    // The update CLI's entry reads the wall clock and passes it to its
    // decisions as nowMs (CODING_STANDARDS.md "Decisions apart from effects").
    files: ["scripts/claude-code-update-cli.ts"],
    rules: { "no-restricted-syntax": ["error", ...without(scriptSyntax, scriptClockRules[0])] },
  },
  {
    // The plugin's server entry point wires real time in: its timers and its
    // wall clock are options it defaults to the one real implementation, so it
    // waits on time only through them, and it combines server work and throws
    // as server code does. It reads no elapsed time: that is the server timers
    // file's (server/runtime/deadline.ts).
    files: ["index.server.ts"],
    rules: { "no-restricted-syntax": ["error", ...namedTimingRules, ...unitLiteralRules, ...durationUnitRules, ...serverRealTimeRules,
      realClockRules[1], ...combinatorRules,
      ...plainErrorRules, ...definiteRules, ...droppedErrorRules, ...voidRules, ...doubleAssertionRules, ...parsedAssertionRules,
      ...fileSystemRules] },
  },
  {
    files: server,
    ignores: tests,
    rules: { "no-restricted-syntax": ["error", ...serverSyntax, ...droppedErrorRules] },
  },
  {
    // The observer and what it embeds run inside Claude's Mod sandbox. The Mod
    // embeds what it shares with the server and imports nothing
    // (scripts/build-observer.mjs), so the units module cannot reach it.
    files: mod,
    rules: { "no-restricted-globals": ["error", ...modGlobalRules],
      "no-restricted-syntax": ["error", ...without(serverSyntax, durationUnitRules[0]), ...droppedErrorRules, ...modLoaderRules] },
  },
  {
    // A value asserted present hides the case where it is not. The unit tests'
    // entry is above.
    files: product,
    ignores: tests,
    rules: { "@typescript-eslint/no-non-null-assertion": "error" },
  },
  {
    // The units module names the numbers every duration and token count is
    // written through (CODING_STANDARDS.md "Named timings").
    files: ["shared/units.ts"],
    rules: { "no-restricted-syntax": ["error", ...without([...serverSyntax, ...droppedErrorRules], unitLiteralRules[0], durationUnitRules[0])] },
  },
  {
    // systemTimers, the one real implementation of the injected Timers
    // (CODING_STANDARDS.md "Decisions apart from effects").
    files: ["server/runtime/deadline.ts"],
    rules: { "no-restricted-syntax": ["error", ...without([...serverSyntax, ...droppedErrorRules], globalTimer, realClockRules[1])] },
  },
  {
    // systemFiles, the one real implementation of the injected Files
    // (CODING_STANDARDS.md "Decisions apart from effects").
    files: ["server/runtime/files.ts"],
    rules: { "no-restricted-syntax": ["error", ...without([...serverSyntax, ...droppedErrorRules], fileSystemRules[0])] },
  },
  {
    // The simulation and E2E suites, the snapshot runner and the CI tools keep the product's
    // rules for timings, errors, waits and assertions; they hold steps through
    // tests/support/gate.ts and read real time only through the harness clock.
    files: [...processSuites, "tests/snapshot.mjs", "tests/ci/**"],
    rules: { "no-restricted-syntax": ["error", ...suiteSyntax] },
  },
  {
    // realClock, the harness clock's one real implementation and the one real
    // implementation of its timers too (CODING_STANDARDS.md "Tests").
    files: ["tests/simulation/real-clock.mjs"],
    rules: { "no-restricted-syntax": ["error", ...without(suiteSyntax, ...suiteClockRules, ...suiteRealTimeRules)] },
  },
];

// Rules that read types, so they apply where type information is: every
// TypeScript file.
export const typedRules = [
  {
    // A switch over a union names every member and has no default, so a new
    // member fails the type check where it must be handled. A switch over a
    // wider type, such as a string, keeps its default.
    files: typed,
    rules: {
      "@typescript-eslint/switch-exhaustiveness-check": ["error", {
        considerDefaultExhaustiveForUnions: false,
        allowDefaultCaseForExhaustiveSwitch: false,
      }],
    },
  },
  {
    // A deprecated API is one its library is removing; its current form is
    // the one to copy.
    files: typed,
    rules: { "@typescript-eslint/no-deprecated": "error" },
  },
];

export default defineConfig([
  globalIgnores([
    "**/node_modules/",
    "test-results/",
    // Generated from server/observer/observer-source.mjs, which is linted instead.
    "server/observer/observer-assets.generated.ts",
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  { languageOptions: { globals: globals.node } },
  {
    files: typed,
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // node:test runs and awaits the promise `test` and `describe` return.
      "@typescript-eslint/no-floating-promises": ["error", {
        ignoreVoid: false,
        allowForKnownSafeCalls: [
          { from: "package", package: "node:test", name: ["test", "describe", "it", "suite"] },
        ],
      }],
      // Forwarding another promise's rejection passes on whatever it rejected with.
      "@typescript-eslint/prefer-promise-reject-errors": ["error", { allowThrowingAny: true, allowThrowingUnknown: true }],
      // Interfaces here declare callbacks in method syntax and the objects that
      // implement them are closures, so a detached method never loses `this`.
      "@typescript-eslint/unbound-method": "off",
      // `async` on a fake or a wrapper turns a synchronous throw into a
      // rejection, which is the contract the caller handles.
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    rules: {
      // A leading underscore marks a parameter kept for its position in a signature.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      // A `let` that a closure reads before its single assignment stays a
      // `let`: as a `const` that read would throw instead of seeing undefined.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
    },
  },
  {
    // A generator that returns without yielding fakes a stream with no events.
    files: unitTestFiles,
    rules: { "require-yield": "off" },
  },
  {
    // These suites pass functions to the browser under test (`page.evaluate`).
    files: ["tests/e2e/**", "tests/simulation/**"],
    languageOptions: { globals: { window: "readonly" } },
  },
  ...projectRules,
  {
    // React's rules of hooks and exhaustive effect dependencies are what lint
    // can check of the client's components; the React Compiler's rules are not
    // taken. Its queries follow TanStack Query's recommended rules. A
    // .test.mjs file holds no component, and its queries stand in for one.
    files: ["client/**", "index.client.tsx"],
    ignores: ["**/*.test.mjs"],
    plugins: { "react-hooks": reactHooks, "@tanstack/query": pluginQuery },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      ...queryRules,
    },
  },
  ...typedRules,
]);
