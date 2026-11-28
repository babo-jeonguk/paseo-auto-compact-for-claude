import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupScope } from './support/scope.ts';
import { testReporter } from './support/report.ts';

// A test context as the scope sees it: `end()` runs its hooks the way the
// runner does when the test ends.
function context() {
  const hooks = [];
  return {
    after: hook => { hooks.push(hook); },
    diagnostic: () => {},
    async end() { for (const hook of hooks) await hook(); },
  };
}
const unexpected = error => error instanceof AggregateError && /the test did not expect/.test(error.message);

test('reading what was reported, as a wait does, acknowledges nothing', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  reporter.report('cleanup', new Error('EACCES'));
  assert.equal(reporter.reports.length, 1);
  assert.equal(reporter.errors.length, 1);
  await assert.rejects(c.end(), unexpected, 'a report the test only read still fails it');
});

test('an assertion over every report so far acknowledges them, and one that leaves a report out fails', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  const denied = new Error('EACCES'), busy = new Error('EBUSY');
  reporter.report('cleanup', denied);
  assert.throws(() => reporter.assertReports([]), assert.AssertionError);
  reporter.assertReports([{ subject: 'cleanup', error: denied }]);
  reporter.report('launch pruning', busy);
  assert.throws(() => reporter.assertErrors([busy]), assert.AssertionError, 'the assertion covers every report so far');
  reporter.assertErrors([denied, busy]);
  await c.end();
});

test('an assertion through a view acknowledges every report, so the view states what it leaves out', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  reporter.report('operation a', new Error('EACCES'));
  reporter.assertReported(reports => reports.map(({ subject, error }) => [subject, String(error)]),
    [['operation a', 'Error: EACCES']]);
  await c.end();
});
