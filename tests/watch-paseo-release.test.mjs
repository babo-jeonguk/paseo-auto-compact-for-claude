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
const ISSUE_LIST = ['gh', 'issue', 'list', '--state', 'all', '--label', 'paseo-release', '--limit', '200',
  '--json', 'number,body,author'];
const BOT = { login: 'app/github-actions', is_bot: true };
const LINE = '999.1';
const marker = version => `<!-- paseo-release-watch line=${LINE} version=${version} -->`;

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
  assert.ok(logged.includes("'issue',") && logged.includes("'list',"), logged);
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

test('only markers in the body of an issue the bot opened count as announced', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const earlier = '999.1.0-beta.0';
  // The bot's issue for the line records only the earlier beta; a marker for
  // the new beta in a comment does not count, so the new beta is still recorded.
  const botIssue = { number: 41, body: issueBody(LINE, earlier, paseo, undefined), author: BOT,
    comments: [{ body: marker(PASEO_BETA) }] };
  const recorded = await watch(t, ['--dry-run'], { WATCH_ISSUES: JSON.stringify([botIssue]) });
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.deepEqual(JSON.parse(recorded.stdout).actions,
    [{ kind: 'comment', issue: 41, line: LINE, version: PASEO_BETA, body: `${botIssue.body.trimEnd()}\n${marker(PASEO_BETA)}\n` }]);
  assert.deepEqual(recorded.argvs, [ISSUE_LIST]);

  // Someone else's issue carrying the line's marker in its body is not the line's issue.
  const forged = { number: 42, body: issueBody(LINE, PASEO_BETA, paseo, undefined), author: { login: 'someone', is_bot: false } };
  const opened = await watch(t, ['--dry-run'], { WATCH_ISSUES: JSON.stringify([forged]) });
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(JSON.parse(opened.stdout).actions, [{ kind: 'open', line: LINE, version: PASEO_BETA }]);
});

test('a new line opens one labelled issue; a later version is recorded in the body before the notifying comment', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const opened = await watch(t, []);
  assert.equal(opened.code, 0, opened.stderr);
  assert.deepEqual(opened.argvs, [
    ISSUE_LIST,
    ['gh', 'label', 'create', 'paseo-release', '--color', '0366d6', '--description', 'New Paseo releases', '--force'],
    ['gh', 'issue', 'create', '--title', `Support Paseo ${LINE}`, '--label', 'paseo-release', '--body-file', '-'],
  ]);
  assert.equal(opened.calls.at(-1).input, issueBody(LINE, PASEO_BETA, paseo, undefined));

  const body = issueBody(LINE, '999.1.0-beta.0', paseo, undefined);
  const recorded = await watch(t, [], { WATCH_ISSUES: JSON.stringify([{ number: 41, body, author: BOT }]) });
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.deepEqual(recorded.argvs, [
    ISSUE_LIST,
    ['gh', 'issue', 'edit', '41', '--body-file', '-'],
    ['gh', 'issue', 'comment', '41', '--body-file', '-'],
  ]);
  assert.equal(recorded.calls[1].input, `${body.trimEnd()}\n${marker(PASEO_BETA)}\n`);
  assert.equal(recorded.calls[2].input, commentBody(PASEO_BETA, undefined));
});
