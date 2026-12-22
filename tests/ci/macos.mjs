import { appendFile } from 'node:fs/promises';
import { isRecord } from '../../shared/records.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { realClock } from '../simulation/real-clock.mjs';

// A manually cancelled queued job can also have no runner and no steps.
// GitHub supplies the hosted capacity reason only in the check annotation.
const notAcquired = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const maxAnnotationPages = 50;
const REQUEST_TIMEOUT_MS = 10 * SECOND_MS;
// All of a command's requests together, well inside its job's five minutes.
const COMMAND_TIMEOUT_MS = MINUTE_MS;
const macName = /^check \(macos-latest, \d+\.\d+\.\d+\)$/;
const workflowPath = '.github/workflows/check.yml';

// A response that cannot be read as GitHub's documented shape is not evidence
// for or against macOS coverage: name the endpoint and what was malformed.
export class InvalidEvidence extends Error {
  constructor(path, problem) {
    super(`Malformed GitHub response for ${path}: ${problem}`);
    this.path = path;
    this.problem = problem;
  }
}

function requireRecord(value, path, what) {
  if (!isRecord(value)) throw new InvalidEvidence(path, `${what} must be an object`);
  return value;
}

function validateRun(data, path) {
  const run = requireRecord(data, path, 'workflow run');
  const { id, path: runPath, run_number: number, run_attempt: attempt, status, conclusion,
    workflow_id: workflowId, head_branch: branch, event } = run;
  if (typeof runPath !== 'string') throw new InvalidEvidence(path, 'path must be a string');
  if (!Number.isSafeInteger(id)) throw new InvalidEvidence(path, 'id must be an integer');
  if (!Number.isSafeInteger(number)) throw new InvalidEvidence(path, 'run_number must be an integer');
  if (!Number.isSafeInteger(attempt)) throw new InvalidEvidence(path, 'run_attempt must be an integer');
  if (typeof status !== 'string') throw new InvalidEvidence(path, 'status must be a string');
  if (conclusion !== null && typeof conclusion !== 'string')
    throw new InvalidEvidence(path, 'conclusion must be a string or null');
  if (!Number.isSafeInteger(workflowId)) throw new InvalidEvidence(path, 'workflow_id must be an integer');
  if (typeof branch !== 'string') throw new InvalidEvidence(path, 'head_branch must be a string');
  if (typeof event !== 'string') throw new InvalidEvidence(path, 'event must be a string');
  return { id, path: runPath, number, attempt, status, conclusion, workflowId, branch, event };
}

function validateJob(data, path) {
  const job = requireRecord(data, path, 'job');
  const { name, run_attempt: runAttempt, status, conclusion, id, runner_id: runnerId, steps } = job;
  if (typeof name !== 'string') throw new InvalidEvidence(path, 'job name must be a string');
  if (!Number.isSafeInteger(runAttempt)) throw new InvalidEvidence(path, 'job run_attempt must be an integer');
  if (typeof status !== 'string') throw new InvalidEvidence(path, 'job status must be a string');
  if (conclusion !== null && typeof conclusion !== 'string')
    throw new InvalidEvidence(path, 'job conclusion must be a string or null');
  if (!Number.isSafeInteger(id) || id <= 0) throw new InvalidEvidence(path, 'job id must be a positive integer');
  if (macName.test(name)) {
    if (!Number.isSafeInteger(runnerId))
      throw new InvalidEvidence(path, 'macOS job runner_id must be an integer');
    if (!Array.isArray(steps)) throw new InvalidEvidence(path, 'macOS job steps must be an array');
  }
  return { name, runAttempt, status, conclusion, id, runnerId, steps };
}

function validateAttemptJobs(data, path) {
  const page = requireRecord(data, path, 'attempt jobs response');
  const { jobs, total_count: totalCount } = page;
  if (!Array.isArray(jobs)) throw new InvalidEvidence(path, 'jobs must be an array');
  if (!Number.isSafeInteger(totalCount) || totalCount < 0)
    throw new InvalidEvidence(path, 'total_count must be a non-negative integer');
  const read = jobs.map(job => validateJob(job, path));
  if (new Set(read.map(job => job.id)).size !== read.length)
    throw new InvalidEvidence(path, 'job ids must be unique');
  return { totalCount, jobs: read };
}

function validateWorkflowRuns(data, path) {
  const page = requireRecord(data, path, 'workflow runs response');
  if (!Array.isArray(page.workflow_runs)) throw new InvalidEvidence(path, 'workflow_runs must be an array');
  return page.workflow_runs.map(data => {
    const { id, run_number: number } = requireRecord(data, path, 'workflow run');
    if (!Number.isSafeInteger(id)) throw new InvalidEvidence(path, 'workflow run id must be an integer');
    if (!Number.isSafeInteger(number)) throw new InvalidEvidence(path, 'workflow run_number must be an integer');
    return { id, number };
  });
}

function validateAnnotations(data, path) {
  if (!Array.isArray(data)) throw new InvalidEvidence(path, 'annotations must be an array');
  return data.map(note => {
    const annotation = requireRecord(note, path, 'annotation');
    if (typeof annotation.message !== 'string')
      throw new InvalidEvidence(path, 'annotation message must be a string');
    return { level: annotation.annotation_level, message: annotation.message };
  });
}

const eligibleRun = (run, id) =>
  run.id === id && run.path === workflowPath && run.attempt === 1 &&
  run.status === 'completed' && run.conclusion === 'failure' &&
  run.branch.length > 0 && run.event.length > 0;

const isNewest = (runs, run) => runs.some(each => each.id === run.id) && !runs.some(each => each.number > run.number);

// The attempt's one macOS job, when it ended without ever getting a machine.
function unassignedLane({ totalCount, jobs }, attempt) {
  if (jobs.length !== totalCount) return;
  const lanes = jobs.filter(job => macName.test(job.name));
  if (lanes.length !== 1) return;
  const [mac] = lanes;
  if (mac.runAttempt !== attempt || mac.status !== 'completed') return;
  if (mac.conclusion !== 'cancelled' || mac.runnerId !== 0 || mac.steps.length !== 0) return;
  return mac;
}

// Whether every job but macOS passed. The gate has failed by the time the retry
// reads the first attempt, and is still running when it reads its own.
function onlyMacMissing({ jobs }, mac, attempt) {
  if (jobs.some(job => job.runAttempt !== attempt)) return false;
  const gateJobs = jobs.filter(job => job.name === 'gate');
  if (gateJobs.length !== 1) return false;
  const [gateJob] = gateJobs;
  const [status, conclusion] = attempt === 1 ? ['completed', 'failure'] : ['in_progress', null];
  if (gateJob.status !== status || gateJob.conclusion !== conclusion) return false;
  return jobs.every(job => job === mac || job === gateJob ||
    (job.status === 'completed' && job.conclusion === 'success'));
}

// Decides only once every page was read.
async function wasNotAcquired(api, mac) {
  let found = false;
  for (let page = 1; page <= maxAnnotationPages; page++) {
    const path = `check-runs/${mac.id}/annotations?per_page=100&page=${page}`;
    const notes = validateAnnotations(await api(path), path);
    found ||= notes.some(note => note.level === 'failure' && note.message === notAcquired);
    if (notes.length < 100) return found;
  }
  return false;
}

async function attemptJobs(api, id, attempt) {
  const path = `actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`;
  return validateAttemptJobs(await api(path), path);
}

// The gate's decision when its required jobs already decide it; otherwise the
// run evidence has to be read.
function gateWithoutEvidence(needs, attempt) {
  if (needs.plan !== 'success' || needs.bundle !== 'success' || needs.simulation !== 'success') return 'fail';
  if (needs.check === 'success') return 'pass';
  if (!(attempt >= 2) || !['failure', 'cancelled', 'abandoned'].includes(needs.check)) return 'fail';
}

const sameLane = (previous, lane) => previous.name === lane.name && previous.id !== lane.id;

// A job missing from this attempt's list was not seen passing. The first
// attempt ran them all.
const listsEveryJob = (page, first) => first.jobs.length === first.totalCount &&
  first.jobs.every(({ name }) => page.jobs.some(job => job.name === name));

export async function gate(api, id, attempt, needs) {
  const decided = gateWithoutEvidence(needs, attempt);
  if (decided !== undefined) return decided;
  const page = await attemptJobs(api, id, attempt);
  const lane = unassignedLane(page, attempt);
  if (!lane || !onlyMacMissing(page, lane, attempt)) return 'fail';
  const before = await attemptJobs(api, id, attempt - 1);
  const previous = unassignedLane(before, attempt - 1);
  if (!previous || !sameLane(previous, lane)) return 'fail';
  if (!listsEveryJob(page, attempt === 2 ? before : await attemptJobs(api, id, 1))) return 'fail';
  return await wasNotAcquired(api, lane) && await wasNotAcquired(api, previous) ? 'unverified' : 'fail';
}

async function eligible(api, id) {
  const runPath = `actions/runs/${id}`;
  const run = validateRun(await api(runPath), runPath);
  if (!eligibleRun(run, id)) return false;
  const query = new URLSearchParams({ branch: run.branch, event: run.event, per_page: '20' });
  const runsPath = `actions/workflows/${run.workflowId}/runs?${query}`;
  const recent = validateWorkflowRuns(await api(runsPath), runsPath);
  return isNewest(recent, run);
}

export async function retry(api, id) {
  if (!await eligible(api, id)) return false;
  const page = await attemptJobs(api, id, 1);
  const lane = unassignedLane(page, 1);
  if (!lane || !onlyMacMissing(page, lane, 1) || !await wasNotAcquired(api, lane)) return false;
  // Recheck after reading annotations in case a push or manual rerun intervened.
  if (!await eligible(api, id)) return false;
  await api(`actions/runs/${id}/rerun-failed-jobs`, 'POST');
  return true;
}

class GitHubRequestFailed extends Error {
  constructor(path, status) {
    super(`GitHub returned ${status} for ${path}`);
    this.path = path;
    this.status = status;
  }
}

export class GitHubRequestTimedOut extends Error {
  constructor(path) {
    super(`GitHub did not answer ${path} in time`);
    this.path = path;
  }
}

export function githubApi(clock) {
  const deadline = clock.now() + COMMAND_TIMEOUT_MS;
  return async (path, method = 'GET') => {
    const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
    const left = deadline - clock.now();
    if (left <= 0) throw new GitHubRequestTimedOut(path);
    const stop = new AbortController();
    const timer = clock.setTimeout(() => stop.abort(new GitHubRequestTimedOut(path)),
      Math.min(REQUEST_TIMEOUT_MS, left));
    try {
      const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
        method, redirect: 'error', headers: { Authorization: `Bearer ${GITHUB_TOKEN}` }, signal: stop.signal,
      });
      if (!response.ok) throw new GitHubRequestFailed(path, response.status);
      if (method === 'GET') return await response.json();
    } finally {
      clock.clearTimeout(timer);
    }
  };
}

export async function runCommand(mode, env, api, log, summary) {
  if (mode === 'retry') {
    const requested = await retry(api, Number(env.RUN_ID));
    log(requested ? 'Requested one macOS retry.' : 'Run is ineligible for automatic retry.');
    return 0;
  }
  if (mode === 'gate') {
    const verdict = await gate(api, Number(env.GITHUB_RUN_ID), Number(env.GITHUB_RUN_ATTEMPT), {
      plan: env.PLAN, check: env.CHECK, simulation: env.SIMULATION, bundle: env.BUNDLE,
    });
    log(`Check gate: ${verdict}`);
    if (verdict === 'fail') return 1;
    if (verdict === 'unverified') {
      const warning = 'macOS unverified. GitHub assigned no hosted runner on this attempt or the one before it.';
      log(`::warning::${warning}`);
      await summary(`${warning}\n`);
    }
    return 0;
  }
  return 1;
}

if (import.meta.main) {
  const env = process.env;
  process.exitCode = await runCommand(process.argv[2], env, githubApi(realClock),
    line => console.log(line),
    text => appendFile(env.GITHUB_STEP_SUMMARY, text));
}
