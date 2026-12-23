// The one check loop every runner uses (tests/simulation/checks.mjs): setup,
// then each check in order in its own scope, the run's end, and one report
// (JSON and JUnit) and one closing screen line for whatever happened.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { RequiredSkipped, runChecks } from './simulation/checks.mjs';
import { NativeSlotOwned } from './simulation/execution.mjs';
import { anInstanceOf, assertSame } from './support/same.ts';
import { cleanupScope, removeFolder } from './support/scope.ts';
import { fakeHarnessClock } from './support/timers.ts';

// A process stand-in: the test emits its signals, and its exits and stderr are
// recorded. An exit ends nothing here.
function fakeProcess() {
  const host = new EventEmitter();
  Object.assign(host, { exitCode: undefined, exits: [], errors: [] });
  host.exit = code => { host.exits.push(code); };
  host.stderr = { write: (text, done) => { if (text) host.errors.push(text); done?.(); } };
  host.stdout = { write: (text, done) => { done?.(); } };
  return host;
}
// Runs the loop on fakes into a report folder of the test's: what it printed,
// and the report and JUnit it wrote.
async function loop(t, options) {
  const reportDir = await cleanupScope(t).folder('compact-checks-');
  const clock = fakeHarnessClock(1_800_000_000_000);
  const host = fakeProcess();
  const lines = [];
  const outcome = await runChecks({ name: 'simulation', reportDir, clock, process: host, signals: [],
    screen: line => { lines.push(line); }, inventory: async () => ({ sources: { harness: HARNESS }, install: async () => {} }),
    rootPrefix: 'compact-checks-root-', ...options });
  const report = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'));
  // A failed run keeps its temporary root for inspection; the test removes it.
  if (report.root) cleanupScope(t).defer(() => removeFolder(report.root));
  const junit = await readFile(join(reportDir, 'junit.xml'), 'utf8');
  return { outcome, report, junit, lines, host, reportDir };
}
const HARNESS = { 'tests/simulation/checks.mjs': 'bb' };
const results = report => report.checks.map(({ name, result }) => [name, result]);

test('each check runs in order in its own scope, its detail and evidence are kept, and the report names every check', async (t) => {
  const released = [];
  const install = async () => assert.fail('no check installs here');
  const { report, junit, lines, host, reportDir } = await loop(t, {
    inventory: async () => ({ sources: { harness: HARNESS }, install }),
    setup: async (root, given) => {
      assert.equal(given.install, install);
      return { fixture: 'up', root };
    },
    checks: [
      { name: 'first', run: async (context, { scope, evidence }) => {
        assert.equal(context.fixture, 'up');
        scope.add('check scope', () => { released.push('first'); });
        evidence({ partial: true });
        return { requests: 2 };
      } },
      { name: 'second', capability: 'session.persistence', run: async () => ({ skipped: 'not on this host' }) },
    ],
  });
  assert.deepEqual(released, ['first']);
  assert.deepEqual(results(report), [['first', 'passed'], ['second', 'skipped']]);
  assertSame(report.checks[0].detail, { requests: 2 });
  assertSame(report.checks[0].evidence, { partial: true });
  assert.equal(report.result, 'passed');
  assert.equal(report.startedAt, '2027-01-15T08:00:00.000Z');
  assertSame(report.sources, { harness: HARNESS });
  assert.equal(report.platform, process.platform);
  assert.equal('root' in report, false, 'a passing run removes its temporary root');
  assert.match(junit, /<testcase name="first"/);
  assert.match(junit, /<testcase name="second"[^>]*><skipped message="not on this host"\/>/);
  assert.deepEqual(lines.slice(0, 4), ['RUN  first', 'PASS first', 'RUN  second', 'SKIP second']);
  assert.match(lines.at(-1), /^PASSED 2\/2;/);
  assert.ok(lines.at(-1).includes(join(reportDir, 'report.json')));
  assert.deepEqual(host.exits, [0]);
});

test('the first failing check ends the list: the rest are not run, diagnose runs before the releases, and its own failure is kept beside', async (t) => {
  const order = [];
  const failure = new TypeError('the row never scheduled'), unreadable = new Error('the page is gone');
  const { outcome, report, junit, lines, host, reportDir } = await loop(t, {
    setup: async root => { root.add('daemon', () => { order.push('daemon stopped'); }); return {}; },
    diagnose: async (context, error) => { order.push(['diagnose', error === failure]); throw unreadable; },
    checks: [
      { name: 'failing', run: async () => { throw failure; } },
      { name: 'after', run: async () => { order.push('after ran'); } },
    ],
  });
  assert.deepEqual(order, [['diagnose', true], 'daemon stopped']);
  assert.deepEqual(results(report), [['failing', 'failed'], ['after', 'not-run']]);
  assertSame(outcome.failures, [{ phase: 'work', name: 'failing', error: failure }]);
  assertSame(outcome.evidence.diagnostics, [{ check: 'failing', error: unreadable }]);
  assert.ok(report.checks[0].error.includes(failure.message));
  assert.ok(report.evidence.diagnostics[0].error.includes(unreadable.message));
  assert.equal(report.result, 'failed');
  assert.match(junit, /<testcase name="failing"[^>]*><failure>/);
  assert.match(junit, /<testcase name="after"[^>]*><skipped\/>/);
  assert.ok(lines.some(line => line.startsWith('FAIL failing') && line.includes(failure.name) && line.includes(failure.message)));
  assert.ok(lines.every(line => !line.includes('    at ')), 'no stack on the screen');
  assert.match(lines.at(-2), /^FAILED 0\/2;/);
  assert.ok(lines.at(-2).includes(join(reportDir, 'report.json')));
  assert.notEqual(lines.at(-1).trim(), '', 'the next step');
  assert.deepEqual(host.exits, [1]);
});

test('a setup that fails after acquiring releases what it registered, keeps its stop evidence, and runs no check', async (t) => {
  const failure = new Error('the daemon never accepted');
  const sources = { harness: HARNESS };
  const { outcome, report, junit } = await loop(t, {
    inventory: async () => ({ sources, install: async () => { sources.package = { 'index.server.ts': 'aa' }; } }),
    setup: async (root, { install }) => {
      root.add('daemon', () => { root.run.evidence.daemonStops.push({ start: 1, outcome: 'stopped' }); });
      await install();
      throw failure;
    },
    checks: [{ name: 'only', run: async () => assert.fail('no check runs after a failed setup') }],
  });
  assert.deepEqual(results(report), [['only', 'not-run']]);
  assertSame(outcome.failures, [{ phase: 'setup', error: failure }]);
  assert.equal(report.failures[0].phase, 'setup');
  assert.ok(report.failures[0].error.includes(failure.message));
  assertSame(report.evidence.daemonStops, [{ start: 1, outcome: 'stopped' }]);
  assertSame(report.sources, { harness: HARNESS, package: { 'index.server.ts': 'aa' } }, 'what was staged before the failure');
  assert.match(junit, /<testcase name="setup or cleanup"><failure>setup\b/);
});

test('no check starts once the run is interrupted, the first one included', async (t) => {
  const emitter = fakeProcess();
  const { report } = await loop(t, {
    process: emitter,
    signals: ['SIGINT'],
    // The interrupt arrives while the setup is finishing.
    setup: async () => { emitter.emit('SIGINT'); return {}; },
    checks: [{ name: 'first', run: async () => assert.fail('not admitted') }],
  });
  assert.deepEqual(results(report), [['first', 'not-run']]);
  assert.equal(report.interrupted, 'SIGINT');
});

test('a skip of a capability the host must exercise fails its check', async (t) => {
  const { report, outcome } = await loop(t, {
    setup: async () => ({}),
    required: new Set(['session.persistence']),
    checks: [{ name: 'persistence', capability: 'session.persistence', run: async () => ({ skipped: 'no persistence' }) }],
  });
  assert.deepEqual(results(report), [['persistence', 'failed']]);
  assertSame(outcome.failures[0].error, anInstanceOf(RequiredSkipped, { check: 'persistence', capability: 'session.persistence' }));
});

test('the closing line gives the next step for a failure whose cause it knows', async (t) => {
  const directory = '/tmp/lock';
  const { lines } = await loop(t, {
    setup: async () => { throw new NativeSlotOwned(directory, '{"pid":1}', new Error('EEXIST')); },
    checks: [{ name: 'only', run: async () => {} }],
  });
  assert.match(lines.at(-2), /^FAILED 0\/1;/);
  assert.ok(lines.at(-1).includes(directory));
});

test('a failed run keeps its temporary root and the report names it', async (t) => {
  let temp;
  const { report } = await loop(t, {
    setup: async (root, given) => { temp = given.temp; return {}; },
    checks: [{ name: 'only', run: async () => { throw new Error('failed'); } }],
  });
  assert.equal(report.root, temp);
  assert.equal(existsSync(temp), true);
});

test('the JUnit counts are the cases it writes: a failed check and a failed release are two failures', async (t) => {
  const { junit } = await loop(t, {
    setup: async root => { root.add('daemon', () => { throw new Error('the daemon did not stop'); }); return {}; },
    checks: [{ name: 'failing', run: async () => { throw new Error('the row never scheduled'); } }],
  });
  const cases = junit.match(/<testcase /g).length, failing = junit.match(/<failure>/g).length;
  assert.equal(cases, 2);
  assert.equal(failing, 2);
  assert.match(junit, new RegExp(`<testsuite [^>]*tests="${cases}" failures="${failing}"`));
});

// XML 1.0 has no form, not even a character reference, for a C0 control other
// than tab, newline and return, for a lone surrogate, or for U+FFFE and U+FFFF.
const notXmlChar = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

test('text a runner did not write, such as terminal colours in an error, reaches the JUnit as XML characters and the JSON report as it was', async (t) => {
  const coloured = '\u001b[31mred\u001b[0m', bell = 'bell \u0007';
  const { report, junit } = await loop(t, {
    setup: async root => { root.add('daemon', () => { throw new Error(bell); }); return {}; },
    checks: [
      { name: 'skipping \u0001', run: async () => ({ skipped: 'no host \u0008\uFFFF' }) },
      { name: 'failing', run: async () => { throw new Error(coloured); } },
    ],
  });
  assert.doesNotMatch(junit, notXmlChar);
  assert.match(junit, /<testcase name="skipping \\u0001"[^>]*><skipped message="no host \\u0008\\uffff"\/>/);
  assert.ok(junit.includes(coloured.replaceAll('\u001b', '\\u001b')));
  assert.ok(junit.includes(bell.replace('\u0007', '\\u0007')));
  assert.ok(report.checks[1].error.includes(coloured), 'the JSON report keeps the original text');
});
