import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate, retry } from './ci/macos.mjs';

const needs = { plan: 'success', check: 'cancelled', bundle: 'success', simulation: 'success' };
function fixture() {
  const run = { id: 42, run_attempt: 1, status: 'completed', conclusion: 'failure',
    workflow_id: 9, head_branch: 'topic/a', event: 'pull_request', path: '.github/workflows/check.yml' };
  const mac = attempt => ({ name: 'check (macos-latest, 0.21.1)', id: attempt + 100, run_attempt: attempt, status: 'completed',
    conclusion: 'cancelled', runner_id: 0, steps: [] });
  const first = mac(1);
  const second = mac(2);
  const jobs = [first, { name: 'gate', run_attempt: 1, status: 'completed', conclusion: 'failure' },
    { name: 'bundle', run_attempt: 1, status: 'completed', conclusion: 'success' }];
  const annotations = [{ message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }];
  const recent = [run];
  const posts = [];
  const api = async (path, method) => {
    if (method === 'POST') return posts.push(path);
    switch (path) {
      case 'actions/runs/42': return run;
      case 'actions/workflows/9/runs?branch=topic%2Fa&event=pull_request&per_page=1': return { workflow_runs: recent };
      case 'actions/runs/42/attempts/1/jobs?per_page=100': return { total_count: 3, jobs };
      case 'actions/runs/42/attempts/2/jobs?per_page=100': return { total_count: 2,
        jobs: [second, { name: 'gate', run_attempt: 2, status: 'in_progress', conclusion: null }] };
      case 'check-runs/101/annotations?per_page=100':
      case 'check-runs/102/annotations?per_page=100': return annotations;
      default: assert.fail(path);
    }
  };
  return { api, first, second, run, jobs, recent, annotations, posts };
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
  await retry(api, 42);
  run.run_attempt++;
  await retry(api, 42);
  assert.deepEqual(posts, ['actions/runs/42/rerun-failed-jobs']);
});

test('ambiguous cancellations and other failures block both exceptions', async () => {
  for (const change of [
    f => { f.first.runner_id = 7; },
    f => { f.first.steps.push({}); },
    f => { f.first.conclusion = 'failure'; },
    f => { f.annotations.length = 0; },
    f => { f.jobs[2].conclusion = 'failure'; },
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
  f.recent.unshift({ id: 43 });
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

test('only the default-branch companion can request a rerun', async () => {
  const workflow = file => readFile(new URL('../.github/workflows/' + file, import.meta.url), 'utf8');
  const check = await workflow('check.yml');
  const companion = await workflow('retry-macos.yml');
  for (const yaml of [check, companion]) {
    assert.match(yaml, /checks: read/);
    assert.match(yaml, /contents: read/);
  }
  assert.match(check, /actions: read/);
  assert.doesNotMatch(check, /actions: write/);
  assert.match(check, /node tests\/ci\/macos\.mjs gate/);
  assert.match(companion, /actions: write/);
  assert.match(companion, /workflow_run:/);
  assert.doesNotMatch(companion, /\bref:|head_sha/);
  assert.match(companion, /node tests\/ci\/macos\.mjs retry/);
});
