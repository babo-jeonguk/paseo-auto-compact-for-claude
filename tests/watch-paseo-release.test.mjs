import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { commentBody, issueBody } from '../scripts/paseo-release.ts';
import { execCalls, isolatedEnv } from './support/isolated-env.mjs';
import { cleanupScope } from './support/scope.ts';
import { PASEO_BETA, assertFixturesAhead } from './support/update-fixtures.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('./support/watch-faults.mjs', import.meta.url).href;
const TAGS_URL = 'https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags';
// What the faked gh prints when it fails; the preload reads it from the child's environment.
const GH_STDERR = 'gh: authentication required';
// A dry run with both dependencies faked ends within a second or two (most of
// it loading tsx); this bounds only a hung child.
const WATCH_MS = 30_000;
const API = ['gh', 'api', '--paginate', '--slurp'];
const ISSUES = [...API, 'repos/{owner}/{repo}/issues?labels=paseo-release&state=all&per_page=100'];
const COMMENTS = number => [...API, `repos/{owner}/{repo}/issues/${number}/comments?per_page=100`];
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const SOMEONE = { login: 'someone', type: 'User' };
const pages = (...items) => JSON.stringify([items]);
const LINE = '999.1';

// Runs the watch with its dependencies faked; resolves with its exit code,
// output and the exact commands it issued.
async function watch(t, args, values = {}) {
  const scope = cleanupScope(t);
  const home = await scope.folder('watch-home-');
  const log = join(home, 'exec.jsonl');
  const outcome = await scope.run(process.execPath,
    ['--import', 'tsx', '--import', faults, 'scripts/watch-paseo-release.ts', ...args],
    { cwd: root, timeout: WATCH_MS, env: isolatedEnv(home, { FAKE_EXEC_LOG: log, ...values }) })
    .then(output => ({ code: 0, ...output }), error => error);
  const text = await readFile(log, 'utf8').catch(error => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  const calls = execCalls(text);
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, calls, argvs: calls.map(call => call.argv) };
}

async function failedRun(t, fault) {
  const run = await watch(t, ['--dry-run'], { WATCH_FAULT: fault, WATCH_GH_STDERR: GH_STDERR });
  assert.equal(run.code, 1, 'the run fails');
  return run.stderr;
}

test('a failed gh call fails the watch with its own type, naming the command and what gh printed', async (t) => {
  const logged = await failedRun(t, 'gh');
  assert.ok(logged.includes('GhCommandFailed: '), logged);
  assert.ok(logged.includes(`stderr: ${inspect(`${GH_STDERR}\n`)}`), logged);
  assert.ok(logged.includes('GhCommandFailed: gh api --paginate --slurp repos/{owner}/{repo}/issues?labels=paseo-release'), logged);
});

test('a registry that answers with an error status fails the watch with its own type, naming the status and URL', async (t) => {
  const logged = await failedRun(t, 'registry');
  assert.ok(logged.includes('RegistryError: '), logged);
  assert.ok(logged.includes('status: 503'), logged);
  assert.ok(logged.includes(`url: ${inspect(TAGS_URL)}`), logged);
});

test('dist-tags of the wrong shape fail the watch with their own type, naming the URL', async (t) => {
  const logged = await failedRun(t, 'tags');
  assert.ok(logged.includes('InvalidDistTags: '), logged);
  assert.ok(logged.includes(`url: ${inspect(TAGS_URL)}`), logged);
});

test('only the bot\'s issues and comments count as announced; anyone else\'s markers are ignored', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const body = issueBody(LINE, '999.1.0-beta.0', paseo, undefined);
  const announced = commentBody(PASEO_BETA, undefined);

  const forgedComment = await watch(t, ['--dry-run'], {
    WATCH_ISSUES: pages({ number: 41, body, user: BOT }),
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: announced, user: SOMEONE }]] }),
  });
  assert.equal(forgedComment.code, 0, forgedComment.stderr);
  assert.deepEqual(JSON.parse(forgedComment.stdout).actions, [{ kind: 'comment', issue: 41, line: LINE, version: PASEO_BETA }]);
  assert.deepEqual(forgedComment.argvs, [ISSUES, COMMENTS(41)]);

  const botComment = await watch(t, ['--dry-run'], {
    WATCH_ISSUES: pages({ number: 41, body, user: BOT }),
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: announced, user: BOT }]] }),
  });
  assert.equal(botComment.code, 0, botComment.stderr);
  assert.deepEqual(JSON.parse(botComment.stdout).actions, []);
  assert.deepEqual(botComment.argvs, [ISSUES, COMMENTS(41)]);

  const forgedIssue = await watch(t, ['--dry-run'], {
    WATCH_ISSUES: pages({ number: 42, body: issueBody(LINE, PASEO_BETA, paseo, undefined), user: SOMEONE }),
  });
  assert.equal(forgedIssue.code, 0, forgedIssue.stderr);
  assert.deepEqual(JSON.parse(forgedIssue.stdout).actions, [{ kind: 'open', line: LINE, version: PASEO_BETA }]);
  assert.deepEqual(forgedIssue.argvs, [ISSUES]);
});

test('a new line opens one labelled issue, and the next run reads it back instead of announcing again', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const opened = await watch(t, []);
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(opened.argvs, [
    ISSUES,
    ['gh', 'label', 'create', 'paseo-release', '--color', '0366d6', '--description', 'New Paseo releases', '--force'],
    ['gh', 'issue', 'create', '--title', `Support Paseo ${LINE}`, '--label', 'paseo-release', '--body-file', '-'],
  ]);
  const created = opened.calls.at(-1).input;
  assert.equal(created, issueBody(LINE, PASEO_BETA, paseo, undefined));

  const again = await watch(t, [], { WATCH_ISSUES: pages({ number: 41, body: created, user: BOT }) });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(again.argvs, [ISSUES, COMMENTS(41)]);
});

test('a later version is one bot comment on the line\'s issue, and the next run reads it back', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const issue = pages({ number: 41, body: issueBody(LINE, '999.1.0-beta.0', paseo, undefined), user: BOT });
  const recorded = await watch(t, [], { WATCH_ISSUES: issue });
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.deepEqual(recorded.argvs, [ISSUES, COMMENTS(41), ['gh', 'issue', 'comment', '41', '--body-file', '-']]);
  const posted = recorded.calls.at(-1).input;
  assert.equal(posted, commentBody(PASEO_BETA, undefined));

  const again = await watch(t, [], {
    WATCH_ISSUES: issue,
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: posted, user: BOT }]] }),
  });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(again.argvs, [ISSUES, COMMENTS(41)]);
});
