import { appendFile } from 'node:fs/promises';

// A manually cancelled queued job can also have no runner and no steps.
// GitHub supplies the hosted capacity reason only in the check annotation.
const notAcquired = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const macName = /^check \(macos-latest, \d+\.\d+\.\d+\)$/;

async function missingLane(api, id, attempt) {
  const { jobs, total_count } = await api(`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
  if (!Array.isArray(jobs) || jobs.length !== total_count || jobs.some(job => job.run_attempt !== attempt)) return;
  const lanes = jobs.filter(job => macName.test(job.name));
  const gates = jobs.filter(job => job.name === 'gate');
  // The gate is still running on the second attempt.
  if (lanes.length !== 1 || gates.length !== 1) return;
  const [current] = gates;
  if (attempt === 1 && (current.status !== 'completed' || current.conclusion !== 'failure')) return;
  if (attempt === 2 && (current.status !== 'in_progress' || current.conclusion !== null)) return;
  if (jobs.some(job => job !== current && job.status !== 'completed')) return;
  const [mac] = lanes;
  if (jobs.some(job => job !== mac && job !== gates[0] && job.conclusion !== 'success')) return;
  if (mac.conclusion !== 'cancelled' || mac.runner_id !== 0 || !Array.isArray(mac.steps) || mac.steps.length ||
      !Number.isSafeInteger(mac.id) || mac.id <= 0) return;
  const notes = await api(`check-runs/${mac.id}/annotations?per_page=100`);
  if (notes.some(note => note.message === notAcquired)) return mac;
}

export async function gate(api, id, attempt, needs) {
  if (needs.plan !== 'success' || needs.bundle !== 'success' || needs.simulation !== 'success') return 'fail';
  if (needs.check === 'success') return 'pass';
  if (attempt !== 2 || !['failure', 'cancelled'].includes(needs.check)) return 'fail';
  const lane = await missingLane(api, id, 2);
  if (!lane) return 'fail';
  const first = await missingLane(api, id, 1);
  return first && first.name === lane.name && first.id !== lane.id ? 'unverified' : 'fail';
}

async function eligible(api, id) {
  const run = await api(`actions/runs/${id}`);
  if (run.id !== id || run.path !== '.github/workflows/check.yml' || run.run_attempt !== 1 ||
      run.status !== 'completed' || run.conclusion !== 'failure' || !Number.isSafeInteger(run.workflow_id) ||
      !run.head_branch || !run.event) return false;
  const query = new URLSearchParams({ branch: run.head_branch, event: run.event, per_page: '1' });
  const recent = await api(`actions/workflows/${run.workflow_id}/runs?${query}`);
  return recent.workflow_runs[0]?.id === id;
}

export async function retry(api, id) {
  if (!await eligible(api, id)) return false;
  const lane = await missingLane(api, id, 1);
  // Recheck after reading annotations in case a push or manual rerun intervened.
  if (!lane || !await eligible(api, id)) return false;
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

async function github(path, method = 'GET') {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN } = process.env;
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
    method, redirect: 'error', headers: { Authorization: `Bearer ${GITHUB_TOKEN}` },
  });
  if (!response.ok) throw new GitHubRequestFailed(path, response.status);
  if (method === 'GET') return response.json();
}

if (import.meta.main) {
  const env = process.env;
  if (process.argv[2] === 'retry') {
    const requested = await retry(github, Number(env.RUN_ID));
    console.log(requested ? 'Requested one macOS retry.' : 'Run is ineligible for automatic retry.');
  } else if (process.argv[2] === 'gate') {
    const verdict = await gate(github, Number(env.GITHUB_RUN_ID), Number(env.GITHUB_RUN_ATTEMPT), {
      plan: env.PLAN, check: env.CHECK, simulation: env.SIMULATION, bundle: env.BUNDLE,
    });
    console.log(`Check gate: ${verdict}`);
    if (verdict === 'fail') process.exitCode = 1;
    if (verdict === 'unverified') {
      const warning = 'macOS unverified. GitHub assigned no hosted runner on either attempt.';
      console.log(`::warning::${warning}`);
      await appendFile(env.GITHUB_STEP_SUMMARY, `${warning}\n`);
    }
  } else process.exitCode = 1;
}

export class InvalidEvidence extends Error {}
export async function runCommand(_mode, _env, _api, _log, _summary) {
  throw new InvalidEvidence('Not implemented');
}
