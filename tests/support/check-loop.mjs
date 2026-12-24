// The runners' check loop on fakes, for the tests of what it reports.
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runChecks } from '../simulation/checks.mjs';
import { cleanupScope, removeFolder } from './scope.ts';
import { fakeHarnessClock } from './timers.ts';

// A process stand-in: the test emits its signals, and its exits and stderr are
// recorded. An exit ends nothing here.
export function fakeProcess() {
  const host = new EventEmitter();
  Object.assign(host, { exitCode: undefined, exits: [], errors: [] });
  host.exit = code => { host.exits.push(code); };
  host.stderr = { write: (text, done) => { if (text) host.errors.push(text); done?.(); } };
  host.stdout = { write: (text, done) => { done?.(); } };
  return host;
}
// Runs the loop on fakes into a report folder of the test's: what it printed,
// and the report and JUnit it wrote.
export async function loop(t, options) {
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
export const HARNESS = { 'tests/simulation/checks.mjs': 'bb' };
