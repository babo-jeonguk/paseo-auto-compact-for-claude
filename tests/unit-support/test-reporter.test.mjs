import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupScope } from '../support/scope.ts';
import { held } from '../support/gate.ts';
import { Stopped } from '../../server/runtime/deadline.ts';
import { testReporter } from '../support/report.ts';
import { anInstanceOf, assertSame } from '../support/same.ts';
import { failuresOf } from '../support/failures.ts';
import { SubjectFailure } from '../../server/runtime/report.ts';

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

test('reading what was reported, as a wait does, acknowledges nothing', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  const denied = new Error('EACCES');
  reporter.report('cleanup', denied);
  assert.equal(reporter.reports.length, 1);
  assert.equal(reporter.errors.length, 1);
  await assert.rejects(c.end(), error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === denied,
    'a report the test only read still fails it, with that report');
});

test('an assertion over every report so far acknowledges them, and one that leaves a report out fails', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  const denied = new Error('EACCES'), busy = new Error('EBUSY');
  reporter.report('cleanup', denied);
  assert.throws(() => reporter.assertReports([]), assert.AssertionError);
  reporter.assertReports([{ subject: 'cleanup', error: denied }]);
  reporter.report('launch pruning', busy);
  assert.throws(() => reporter.assertReports([{ subject: 'launch pruning', error: busy }]), assert.AssertionError,
    'the assertion covers every report so far');
  assert.throws(() => reporter.assertReports([{ subject: 'cleanup', error: denied }, { subject: 'cleanup', error: busy }]),
    assert.AssertionError, 'a report under another subject fails it');
  reporter.assertReports([{ subject: 'cleanup', error: denied }, { subject: 'launch pruning', error: busy }]);
  await c.end();
});

test('an assertion takes an error as the very object, so one that reads alike fails it', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  const denied = new Error('EACCES');
  reporter.report('cleanup', denied);
  assert.throws(() => reporter.assertReports([{ subject: 'cleanup', error: new Error('EACCES') }]), assert.AssertionError);
  reporter.assertReports([{ subject: 'cleanup', error: denied }]);
  // Nothing is converted before it is compared, so not even an expected
  // error's own description stands in for it.
  reporter.report('cleanup', 'error #2: Error: EACCES');
  assert.throws(() => reporter.assertReports([{ subject: 'cleanup', error: denied }, { subject: 'cleanup', error: new Error('EACCES') }]),
    assert.AssertionError);
  reporter.assertReports([{ subject: 'cleanup', error: denied }, { subject: 'cleanup', error: 'error #2: Error: EACCES' }]);
  await c.end();
});

// A step the test still held when it ended is rejected so the code under test
// takes its failure path; what that path reports is the end of the test, not a
// defect, so it is not a report the test did not expect.
test('a failure caused by the end of the test is not a report the test did not expect, and any other still is', async () => {
  const c = context();
  const scope = cleanupScope(c);
  const reporter = testReporter(scope);
  const write = held(scope), save = held(scope);
  const lost = new Error('EIO: the disk failed');
  // The code under test reports what its held step failed with, wrapped as
  // its own failure, through the reporter and through a plugin's log.
  const reported = write.promise.catch(error => { reporter.report('state write', new Error('write failed', { cause: error })); });
  const logged = save.promise.catch(error => { reporter.log('plugin', error); });
  reporter.report('shutdown', new Stopped());
  reporter.report('launch pruning', lost);
  await assert.rejects(c.end(), error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === lost,
    'only the failure the end did not cause is unexpected');
  await reported;
  await logged;
  assert.equal(reporter.reports.length, 1, 'the end\'s failures are not recorded at all');
});

// What a plugin's own reporter logs is what reached the real log, and the
// plugin never logs its own stop there: a stop that reaches the log is a
// defect, so the log records it as a report the test did not expect.
test('a stop written to a plugin\'s log is a report the test did not expect', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  const stop = new Stopped();
  reporter.log('plugin', stop);
  reporter.assertReports([{ subject: 'plugin', error: stop }]);
  await c.end();
});

test('an assertion refuses a container it does not compare, instead of comparing it some other way', () => {
  assert.throws(() => assertSame(new Map(), new Map()), TypeError);
  assert.throws(() => assertSame([new Set()], [new Set()]), TypeError);
  assert.throws(() => assertSame(new Error('EACCES'), new Map()), TypeError, 'whatever the actual value is');
});

test('an array with a hole matches only an array with a hole there', () => {
  const denied = new Error('EACCES');
  // A hole at index 0, which an explicit undefined is not.
  const holed = new Array(2);
  holed[1] = denied;
  assert.throws(() => assertSame([new Error('other'), denied], holed), assert.AssertionError);
  assert.throws(() => assertSame(holed, [undefined, denied]), assert.AssertionError);
  assertSame(holed, holed.slice());
});

test('an assertion through a view acknowledges every report, so the view states what it leaves out', async () => {
  const c = context();
  const reporter = testReporter(cleanupScope(c));
  const denied = new Error('EACCES');
  reporter.report('operation a', denied);
  reporter.assertReported(reports => reports.map(({ subject, error }) => [subject, error]),
    [['operation a', denied]]);
  await c.end();
});

test('an expected type matches any instance of it, and nothing else', () => {
  assertSame([new RangeError('late')], [anInstanceOf(RangeError)]);
  assert.throws(() => assertSame(['RangeError: late'], [anInstanceOf(RangeError)]), assert.AssertionError);
  assert.throws(() => assertSame([new TypeError('late')], [anInstanceOf(RangeError)]), assert.AssertionError);
});

test('a rejection\'s failures are listed whole, each under the subject it was handed over under', () => {
  const denied = new Error('EACCES'), busy = new Error('EBUSY');
  const error = new AggregateError([new SubjectFailure('conversation a', denied), busy,
    new SubjectFailure('conversation b', new AggregateError([denied]))]);
  assertSame(failuresOf(error), [['conversation a', denied], [null, busy], ['conversation b', denied]]);
  assert.throws(() => assertSame(failuresOf(error), [['conversation a', denied], [null, busy]]), assert.AssertionError,
    'a failure left out fails the check');
});

test('an expected type with fields matches only an instance carrying each of them, a cause included', () => {
  const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const fault = new RangeError('unreadable', { cause: denied });
  Object.assign(fault, { path: '/a' });
  assertSame(fault, anInstanceOf(RangeError, { path: '/a', cause: anInstanceOf(Error, { code: 'EACCES' }) }));
  assert.throws(() => assertSame(fault, anInstanceOf(RangeError, { path: '/b' })), assert.AssertionError);
  assert.throws(() => assertSame(fault, anInstanceOf(RangeError, { cause: anInstanceOf(Error, { code: 'EBUSY' }) })),
    assert.AssertionError);
  assert.throws(() => assertSame(Object.assign(new Error('unreadable'), { path: '/a' }), anInstanceOf(RangeError, { path: '/a' })),
    assert.AssertionError, 'the type is checked with the fields');
});

test('an expected field must be present, and a symbol-keyed field is checked too', () => {
  assert.throws(() => assertSame(new Error('unreadable'), anInstanceOf(Error, { code: undefined })), assert.AssertionError,
    'a field the error does not have is not matched by an expected undefined');
  const marked = Symbol('marked');
  const fault = Object.assign(new Error('unreadable'), { [marked]: 'a' });
  assertSame(fault, anInstanceOf(Error, { [marked]: 'a' }));
  assert.throws(() => assertSame(fault, anInstanceOf(Error, { [marked]: 'b' })), assert.AssertionError);
});
