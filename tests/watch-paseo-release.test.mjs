import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { commentBody, issueBody } from '../scripts/paseo-release.ts';
import { runCiScript } from './support/ci-script.mjs';
import { PASEO_BETA, assertFixturesAhead } from './support/update-fixtures.mjs';

// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('./support/watch-faults.mjs', import.meta.url).href;
const TAGS_URL = 'https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags';
// What the faked gh prints when it fails; the preload reads it from the child's environment.
const GH_STDERR = 'gh: authentication required';
const API = ['gh', 'api', '--paginate', '--slurp'];
const ISSUES = [...API, 'repos/{owner}/{repo}/issues?labels=paseo-release&state=all&per_page=100'];
const COMMENTS = number => [...API, `repos/{owner}/{repo}/issues/${number}/comments?per_page=100`];
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const SOMEONE = { login: 'someone', type: 'User' };
const pages = (...items) => JSON.stringify([items]);
const LINE = '999.1';

// Runs the watch with its dependencies faked; `calls` is the exact command list the run must issue.
const watch = (t, args, code, calls, values) =>
  runCiScript(t, { script: 'scripts/watch-paseo-release.ts', preload: faults, args, values, code, calls });

// The tags read and the issues read start together, so a failing registry still issues the issues read.
async function failedRun(t, fault, calls) {
  return (await watch(t, ['--dry-run'], 1, calls, { WATCH_FAULT: fault, WATCH_GH_STDERR: GH_STDERR })).stderr;
}

test('a failed gh call fails the watch with its own type, naming the command and what gh printed', async (t) => {
  const logged = await failedRun(t, 'gh', [ISSUES]);
  assert.ok(logged.includes('GhCommandFailed: gh api --paginate --slurp repos/{owner}/{repo}/issues?labels=paseo-release'), logged);
  assert.ok(logged.includes(`stderr: ${inspect(`${GH_STDERR}\n`)}`), logged);
});

test('a registry that answers with an error status fails the watch with its own type, naming the status and URL', async (t) => {
  const logged = await failedRun(t, 'registry', [ISSUES]);
  assert.ok(logged.includes('RegistryError: '), logged);
  assert.ok(logged.includes('status: 503'), logged);
  assert.ok(logged.includes(`url: ${inspect(TAGS_URL)}`), logged);
});

test('dist-tags of the wrong shape fail the watch with their own type, naming the URL', async (t) => {
  const logged = await failedRun(t, 'tags', [ISSUES]);
  assert.ok(logged.includes('InvalidDistTags: '), logged);
  assert.ok(logged.includes(`url: ${inspect(TAGS_URL)}`), logged);
});

test('only the bot\'s issues and comments count as announced; anyone else\'s markers are ignored', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const body = issueBody(LINE, '999.1.0-beta.0', paseo, undefined);
  const announced = commentBody(PASEO_BETA, undefined);

  // A comment from another account, or from a deleted one (`user: null`), is not a record.
  const forgedComment = await watch(t, ['--dry-run'], 0, [ISSUES, COMMENTS(41)], {
    WATCH_ISSUES: pages({ number: 41, body, user: BOT }, { number: 43, body: announced, user: null }),
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: announced, user: SOMEONE }, { body: announced, user: null }, { user: BOT }]] }),
  });
  assert.deepEqual(JSON.parse(forgedComment.stdout).actions, [{ kind: 'comment', issue: 41, line: LINE, version: PASEO_BETA }]);

  const botComment = await watch(t, ['--dry-run'], 0, [ISSUES, COMMENTS(41)], {
    WATCH_ISSUES: pages({ number: 41, body, user: BOT }),
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: announced, user: BOT }]] }),
  });
  assert.deepEqual(JSON.parse(botComment.stdout).actions, []);

  const forgedIssue = await watch(t, ['--dry-run'], 0, [ISSUES], {
    WATCH_ISSUES: pages({ number: 42, body: issueBody(LINE, PASEO_BETA, paseo, undefined), user: SOMEONE }),
  });
  assert.deepEqual(JSON.parse(forgedIssue.stdout).actions, [{ kind: 'open', line: LINE, version: PASEO_BETA }]);
});

test('a new line opens one labelled issue, and the next run reads it back instead of announcing again', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const opened = await watch(t, [], 0, [
    ISSUES,
    ['gh', 'label', 'create', 'paseo-release', '--color', '0366d6', '--description', 'New Paseo releases', '--force'],
    ['gh', 'issue', 'create', '--title', `Support Paseo ${LINE}`, '--label', 'paseo-release', '--body-file', '-'],
  ]);
  const created = opened.calls.at(-1).input;
  assert.equal(created, issueBody(LINE, PASEO_BETA, paseo, undefined));

  await watch(t, [], 0, [ISSUES, COMMENTS(41)], { WATCH_ISSUES: pages({ number: 41, body: created, user: BOT }) });
});

test('a later version is one bot comment on the line\'s issue, and the next run reads it back', async (t) => {
  const { paseo } = await assertFixturesAhead();
  const issue = pages({ number: 41, body: issueBody(LINE, '999.1.0-beta.0', paseo, undefined), user: BOT });
  const recorded = await watch(t, [], 0, [ISSUES, COMMENTS(41), ['gh', 'issue', 'comment', '41', '--body-file', '-']],
    { WATCH_ISSUES: issue });
  const posted = recorded.calls.at(-1).input;
  assert.equal(posted, commentBody(PASEO_BETA, undefined));

  await watch(t, [], 0, [ISSUES, COMMENTS(41)], {
    WATCH_ISSUES: issue,
    WATCH_COMMENTS: JSON.stringify({ 41: [[{ body: posted, user: BOT }]] }),
  });
});
