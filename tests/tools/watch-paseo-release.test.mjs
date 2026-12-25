import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentBody, issueBody } from '../../scripts/paseo-release.ts';
import { runCiEntry, runCiScript } from '../support/ci-script.mjs';
import { PASEO_BETA, assertFixturesAhead } from '../support/update-fixtures.mjs';

// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('../support/watch-faults.mjs', import.meta.url).href;
const TAGS_URL = 'https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags';
// What the faked gh prints when it fails; the preload reads it from the child's environment.
const GH_STDERR = 'gh: authentication required';
const WATCH = 'scripts/paseo-release-cli.ts';
const CI_IO = 'scripts/ci-io.ts';
const API = ['gh', 'api', '--paginate', '--slurp'];
const ISSUES = [...API, 'repos/{owner}/{repo}/issues?labels=paseo-release&state=all&per_page=100'];
const COMMENTS = number => [...API, `repos/{owner}/{repo}/issues/${number}/comments?per_page=100`];
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const SOMEONE = { login: 'someone', type: 'User' };
const pages = (...items) => JSON.stringify([items]);
const LINE = '999.1';

// Runs the watch with its dependencies faked; `calls` is the exact command list
// the run must issue, and `error` the type and fields a failing run ends with.
const watch = (t, args, calls, values, error) =>
  runCiScript(t, { module: WATCH, preload: faults, args, values, calls, error });

// The tags read and the issues read start together, so a failing registry still issues the issues read.
test('a failed gh call fails the watch with its own type, naming the command and what gh printed', async (t) => {
  await watch(t, ['--dry-run'], [ISSUES], { WATCH_FAULT: 'gh', WATCH_GH_STDERR: GH_STDERR },
    { from: CI_IO, type: 'GhCommandFailed', fields: { args: ISSUES.slice(1), stderr: `${GH_STDERR}\n` } });
});

test('a registry that answers with an error status fails the watch with its own type, naming the status and URL', async (t) => {
  await watch(t, ['--dry-run'], [ISSUES], { WATCH_FAULT: 'registry' },
    { from: CI_IO, type: 'RegistryError', fields: { status: 503, url: TAGS_URL } });
});

test('dist-tags of the wrong shape fail the watch with their own type, naming the URL', async (t) => {
  await watch(t, ['--dry-run'], [ISSUES], { WATCH_FAULT: 'tags' },
    { from: 'scripts/paseo-release.ts', type: 'InvalidDistTags', fields: { url: TAGS_URL } });
});

test('only the bot\'s issues and comments count as announced; anyone else\'s markers are ignored', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const body = issueBody(LINE, '999.1.0-beta.0', paseo, undefined);
  const announced = commentBody(PASEO_BETA, undefined);

  // A comment from another account, or from a deleted one (`user: null`), is not a record.
  const forgedComment = await watch(t, ['--dry-run'], [ISSUES, COMMENTS(41)], {
    WATCH_ISSUES: pages({ number: 41, body, user: BOT }, { number: 43, body: announced, user: null }),
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: announced, user: SOMEONE }, { body: announced, user: null }, { user: BOT }]] }),
  });
  assert.deepEqual(JSON.parse(forgedComment.stdout).actions, [{ kind: 'comment', issue: 41, line: LINE, version: PASEO_BETA }]);

  const botComment = await watch(t, ['--dry-run'], [ISSUES, COMMENTS(41)], {
    WATCH_ISSUES: pages({ number: 41, body, user: BOT }),
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: announced, user: BOT }]] }),
  });
  assert.deepEqual(JSON.parse(botComment.stdout).actions, []);

  const forgedIssue = await watch(t, ['--dry-run'], [ISSUES], {
    WATCH_ISSUES: pages({ number: 42, body: issueBody(LINE, PASEO_BETA, paseo, undefined), user: SOMEONE }),
  });
  assert.deepEqual(JSON.parse(forgedIssue.stdout).actions, [{ kind: 'open', line: LINE, version: PASEO_BETA }]);
});

test('a new line opens one labelled issue, and the next run reads it back instead of announcing again', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const opened = await watch(t, [], [
    ISSUES,
    ['gh', 'label', 'create', 'paseo-release', '--color', '0366d6', '--description', 'New Paseo releases', '--force'],
    ['gh', 'issue', 'create', '--title', `Support Paseo ${LINE}`, '--label', 'paseo-release', '--body-file', '-'],
  ]);
  const created = opened.calls.at(-1).input;
  assert.equal(created, issueBody(LINE, PASEO_BETA, paseo, undefined));

  await watch(t, [], [ISSUES, COMMENTS(41)], { WATCH_ISSUES: pages({ number: 41, body: created, user: BOT }) });
});

test('a later version is one bot comment on the line\'s issue, and the next run reads it back', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const issue = pages({ number: 41, body: issueBody(LINE, '999.1.0-beta.0', paseo, undefined), user: BOT });
  const recorded = await watch(t, [], [ISSUES, COMMENTS(41), ['gh', 'issue', 'comment', '41', '--body-file', '-']],
    { WATCH_ISSUES: issue });
  const posted = recorded.calls.at(-1).input;
  assert.equal(posted, commentBody(PASEO_BETA, undefined));

  await watch(t, [], [ISSUES, COMMENTS(41)], {
    WATCH_ISSUES: issue,
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: posted, user: BOT }]] }),
  });
});

test('the workflow entry runs the watch and exits nonzero on a failure', async (t) => {
  const entry = { entry: 'scripts/watch-paseo-release.ts', preload: faults, args: ['--dry-run'] };
  await runCiEntry(t, { ...entry, values: {}, code: 0, calls: [ISSUES] });
  await runCiEntry(t, { ...entry, values: { WATCH_FAULT: 'gh', WATCH_GH_STDERR: GH_STDERR }, code: 1, calls: [ISSUES] });
});
