import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { MINUTE_MS } from '../../shared/units.ts';
import { fakeTimers } from '../support/timers.ts';
import { gate, retry, githubApi, GitHubRequestTimedOut, InvalidEvidence, runCommand } from '../ci/macos.mjs';

// GitHub reports a matrix whose job no runner picked up as abandoned.
const needs = { plan: 'success', check: 'abandoned', bundle: 'success', simulation: 'success' };
function fixture() {
  const run = { id: 42, run_number: 7, run_attempt: 1, status: 'completed', conclusion: 'failure',
    workflow_id: 9, head_branch: 'topic/a', event: 'pull_request', path: '.github/workflows/check.yml' };
  const mac = attempt => ({ name: 'check (macos-latest, 0.21.1)', id: attempt + 100, run_attempt: attempt, status: 'completed',
    conclusion: 'cancelled', runner_id: 0, steps: [] });
  const first = mac(1);
  const second = mac(2);
  const jobs = [first, { name: 'gate', id: 1, run_attempt: 1, status: 'completed', conclusion: 'failure' },
    { name: 'check (windows-latest, 0.21.1)', id: 2, run_attempt: 1, status: 'completed', conclusion: 'success' }];
  const annotations = [{ annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }];
  const secondNotes = structuredClone(annotations);
  const attempts = [
    { total_count: 3, jobs },
    // GitHub lists the jobs a rerun did not repeat again, with new ids.
    { total_count: 3, jobs: [second, { name: 'gate', id: 3, run_attempt: 2, status: 'in_progress', conclusion: null },
      { name: 'check (windows-latest, 0.21.1)', id: 4, run_attempt: 2, status: 'completed', conclusion: 'success' }] },
  ];
  const recent = [run];
  const posts = [];
  const api = async (path, method) => {
    if (method === 'POST') return posts.push(path);
    switch (path) {
      case 'actions/runs/42': return run;
      case 'actions/workflows/9/runs?branch=topic%2Fa&event=pull_request&per_page=20': return { workflow_runs: recent };
      case 'actions/runs/42/attempts/1/jobs?per_page=100': return attempts[0];
      case 'actions/runs/42/attempts/2/jobs?per_page=100': return attempts[1];
      case 'check-runs/101/annotations?per_page=100&page=1': return annotations;
      case 'check-runs/102/annotations?per_page=100&page=1': return secondNotes;
      default: assert.fail(path);
    }
  };
  return { api, first, second, run, jobs, recent, annotations, secondNotes, attempts, posts };
}

test('only two matching unassigned attempts can leave macOS unverified', async () => {
  const { api, second } = fixture();
  assert.equal(await gate(api, 42, 1, { ...needs, check: 'success' }), 'pass');
  assert.equal(await gate(api, 42, 1, needs), 'fail');
  assert.equal(await gate(api, 42, 2, needs), 'unverified');
  assert.equal(await gate(api, 42, 2, { ...needs, simulation: 'failure' }), 'fail');
  second.name = 'check (macos-latest, 0.20.3)';
  assert.equal(await gate(api, 42, 2, needs), 'fail');
});

test('retry requests failed jobs once on the latest first attempt', async () => {
  const { api, posts, run } = fixture();
  assert.equal(await retry(api, 42), true);
  assert.deepEqual(posts, ['actions/runs/42/rerun-failed-jobs']);
  run.run_attempt++;
  assert.equal(await retry(api, 42), false);
  assert.deepEqual(posts, ['actions/runs/42/rerun-failed-jobs']);
});

test('any later attempt can leave macOS unverified when the attempt before it was unassigned too', async () => {
  const later = change => {
    const f = fixture();
    const third = structuredClone(f.attempts[1]);
    for (const job of third.jobs) { job.run_attempt = 3; job.id += 10; }
    change?.(f, third);
    return async path => {
      if (path === 'actions/runs/42/attempts/3/jobs?per_page=100') return third;
      return f.api(path.replace(`check-runs/${third.jobs[0].id}/`, 'check-runs/102/'));
    };
  };
  assert.equal(await gate(later(), 42, 3, needs), 'unverified');
  // The first attempt was unassigned, but the one before this ran on a machine.
  assert.equal(await gate(later(f => { f.second.runner_id = 7; f.second.steps.push({}); }), 42, 3, needs), 'fail');
  // A lane neither later attempt lists was never seen passing.
  assert.equal(await gate(later((f, third) => {
    f.jobs[2].conclusion = 'failure';
    for (const page of [f.attempts[1], third]) { page.jobs.pop(); page.total_count--; }
  }), 42, 3, needs), 'fail');
});

test('another lane that failed on the first attempt blocks the retry, and the gate until it passes', async () => {
  const f = fixture();
  f.jobs[2].conclusion = 'failure';
  assert.equal(await retry(f.api, 42), false);
  assert.deepEqual(f.posts, []);
  assert.equal(await gate(f.api, 42, 2, needs), 'unverified');
  const [again] = f.attempts[1].jobs.slice(-1);
  again.conclusion = 'failure';
  assert.equal(await gate(f.api, 42, 2, needs), 'fail');
  f.attempts[1].jobs.pop();
  f.attempts[1].total_count--;
  assert.equal(await gate(f.api, 42, 2, needs), 'fail');
});

test('a repeated job id cannot stand in for a missing job', async () => {
  const f = fixture();
  f.jobs[2] = { ...f.jobs[2], id: f.jobs[1].id };
  await assert.rejects(retry(f.api, 42), InvalidEvidence);
  await assert.rejects(gate(f.api, 42, 2, needs), InvalidEvidence);
  assert.deepEqual(f.posts, []);
});

test('the unassigned annotation counts on a later page', async () => {
  const f = fixture();
  const api = async (path, method) => {
    if (path === 'check-runs/101/annotations?per_page=100&page=1')
      return Array.from({ length: 100 }, () => ({ annotation_level: 'notice', message: 'other' }));
    if (path === 'check-runs/101/annotations?per_page=100&page=2') return f.annotations;
    return f.api(path, method);
  };
  assert.equal(await retry(api, 42), true);
});

test('annotations that cannot be read to the end are no evidence, even after a match', async () => {
  const f = fixture();
  const full = Array.from({ length: 100 }, () => f.annotations[0]);
  const paged = rest => (path, method) => {
    const page = /^check-runs\/101\/annotations\?per_page=100&page=(\d+)$/.exec(path)?.[1];
    return page === undefined ? f.api(path, method) : page === '1' ? full : rest;
  };
  await assert.rejects(retry(paged([null]), 42), InvalidEvidence);
  assert.equal(await retry(paged(full), 42), false);
  assert.deepEqual(f.posts, []);
  assert.equal(await retry(paged([]), 42), true);
});

test('retry needs this run among the recent ones and no newer run, in any order', async () => {
  const f = fixture();
  f.recent.unshift({ id: 41, run_number: 6 });
  assert.equal(await retry(f.api, 42), true);
  f.recent.pop();
  assert.equal(await retry(f.api, 42), false);
  assert.equal(f.posts.length, 1);
});

test('ambiguous cancellations and truncated job lists block both exceptions', async () => {
  for (const change of [
    f => { f.first.runner_id = 7; },
    f => { f.first.steps.push({}); },
    f => { f.first.conclusion = 'failure'; },
    f => { f.jobs.pop(); },
  ]) {
    const f = fixture();
    change(f);
    await retry(f.api, 42);
    assert.deepEqual(f.posts, []);
    assert.equal(await gate(f.api, 42, 2, needs), 'fail');
  }
});

test('cancelled and superseded runs stay closed', async () => {
  const f = fixture();
  f.run.conclusion = 'cancelled';
  await retry(f.api, 42);
  f.run.conclusion = 'failure';
  f.recent.push({ id: 43, run_number: 8 });
  await retry(f.api, 42);
  assert.deepEqual(f.posts, []);
});

test('a gate-only rerun cannot count the previous macOS job twice', async () => {
  const f = fixture();
  f.second.run_attempt = 1;
  assert.equal(await gate(f.api, 42, 2, needs), 'fail');
  f.second.run_attempt = 2;
  f.second.id = f.first.id;
  assert.equal(await gate(f.api, 42, 2, needs), 'fail');
});

test('each attempt needs its own annotation and one macOS job, and the deciding one a gate in the expected state', async () => {
  const lane = [
    (jobs, notes) => { notes.length = 0; },
    (jobs, notes) => { notes[0].message = 'Cancelled by user'; },
    (jobs, notes) => { notes[0].annotation_level = 'warning'; },
    jobs => jobs.shift(),
    jobs => jobs.push({ ...jobs[0], id: 999 }),
    jobs => { jobs[0].status = 'queued'; },
  ];
  const rest = attempt => [
    jobs => jobs.splice(1, 1),
    jobs => jobs.push({ ...jobs[1], id: 999 }),
    jobs => { jobs[1].status = attempt ? 'completed' : 'in_progress'; },
    jobs => { jobs[1].conclusion = 'success'; },
    jobs => jobs.push({ name: 'plan', id: 999, status: 'in_progress', conclusion: null, run_attempt: attempt + 1 }),
  ];
  for (const attempt of [0, 1]) {
    for (const change of [...lane, ...rest(attempt)]) {
      const f = fixture();
      const page = f.attempts[attempt];
      change(page.jobs, attempt ? f.secondNotes : f.annotations);
      page.total_count = page.jobs.length;
      if (attempt || lane.includes(change)) assert.equal(await gate(f.api, 42, 2, needs), 'fail');
      if (!attempt) {
        assert.equal(await retry(f.api, 42), false);
        assert.deepEqual(f.posts, []);
      }
    }
  }
});

test('a manual rerun or a newer matching branch and event during annotation lookup prevents the POST', async () => {
  for (const intervene of [
    f => { f.run.run_attempt++; },
    f => f.recent.push({ id: 43, run_number: 8, head_repository: { full_name: 'other/fork' } }),
  ]) {
    const f = fixture();
    const api = async (path, method) => {
      const response = await f.api(path, method);
      if (path.startsWith('check-runs/')) intervene(f);
      return response;
    };
    assert.equal(await retry(api, 42), false);
    assert.deepEqual(f.posts, []);
  }
});

test('malformed GitHub responses are diagnosed before granting an exception', async () => {
  for (const [prefix, bad] of [
    ['actions/runs/42', null], ['actions/runs/42', { ...fixture().run, head_branch: [] }],
    ['actions/workflows/', {}], ['actions/workflows/', { workflow_runs: [null] }],
    ['actions/runs/42/attempts/', null], ['actions/runs/42/attempts/', { jobs: [null], total_count: 1 }],
    ['check-runs/', {}], ['check-runs/', [null]], ['check-runs/', [{ message: 42 }]], ['actions/workflows/', { workflow_runs: [{ id: 42 }] }],
  ]) {
    const f = fixture();
    const api = (path, method) => path.startsWith(prefix) ? bad : f.api(path, method);
    await assert.rejects(retry(api, 42), InvalidEvidence);
    if (prefix.endsWith('attempts/') || prefix === 'check-runs/') {
      await assert.rejects(gate(api, 42, 2, needs), InvalidEvidence);
    }
    assert.deepEqual(f.posts, []);
  }
});

test('API errors propagate without another request to rerun', async () => {
  for (const failPost of [false, true]) {
    const f = fixture();
    const fault = new TypeError();
    const api = async (path, method) => {
      const result = await f.api(path, method);
      if ((method === 'POST') === failPost) throw fault;
      return result;
    };
    await assert.rejects(retry(api, 42), error => error === fault);
    assert.equal(f.posts.length, failPost ? 1 : 0);
    if (!failPost) await assert.rejects(gate(api, 42, 2, needs), error => error === fault);
  }
});

test('no request starts once the time for all of them is used up', async t => {
  const requests = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const clock = fakeTimers();
  const api = githubApi(clock);
  await clock.tick(MINUTE_MS - 1);
  await api('actions/runs/42/rerun-failed-jobs', 'POST');
  assert.equal(requests.mock.callCount(), 1);
  await clock.tick(1);
  await assert.rejects(api('actions/runs/42/rerun-failed-jobs', 'POST'), GitHubRequestTimedOut);
  assert.equal(requests.mock.callCount(), 1);
});

test('only a gate proceeding without coverage sends a warning and a job summary', async () => {
  for (const [attempt, check, code, warns] of [['1', 'success', 0, false], ['1', 'cancelled', 1, false],
    ['2', 'cancelled', 0, true]]) {
    const env = { GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: attempt, PLAN: 'success', CHECK: check,
      SIMULATION: 'success', BUNDLE: 'success' };
    const logs = [];
    const summaries = [];
    assert.equal(await runCommand('gate', env, fixture().api, line => logs.push(line),
      async line => summaries.push(line)), code);
    const warnings = logs.filter(line => line.startsWith('::warning::'));
    assert.equal(warnings.length, Number(warns));
    assert.equal(summaries.length, Number(warns));
    if (warns) {
      assert.match(warnings[0], /macOS unverified/);
      assert.match(summaries[0], /macOS unverified/);
    }
  }
});

test('only the default-branch companion can request a rerun', async () => {
  const workflow = async file => parse(await readFile(new URL('../../.github/workflows/' + file, import.meta.url), 'utf8'));
  const check = await workflow('check.yml');
  const companion = await workflow('retry-macos.yml');
  assert.equal(check.name, 'Check');
  assert.deepEqual(companion.on, { workflow_run: { workflows: [check.name], types: ['completed'] } });

  for (const job of Object.values(check.jobs)) {
    const grants = job.permissions ?? check.permissions;
    assert.notEqual(grants, 'write-all');
    assert.ok(!Object.values(grants).includes('write'));
  }
  assert.deepEqual(check.jobs.gate.permissions, { contents: 'read', checks: 'read', actions: 'read' });
  assert.deepEqual(companion.permissions, {});
  const retryJob = companion.jobs.retry;
  assert.deepEqual(retryJob.permissions, { contents: 'read', checks: 'read', actions: 'write' });

  // A privileged workflow_run must never check out the triggering PR's code.
  const checkouts = retryJob.steps.filter(step => step.uses?.startsWith('actions/checkout@'));
  assert.ok(checkouts.length > 0);
  for (const checkout of checkouts) {
    assert.equal(checkout.with?.ref, undefined);
    assert.equal(checkout.with?.repository, undefined);
    assert.equal(checkout.with?.['persist-credentials'], false);
  }
});
