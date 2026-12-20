// The one check loop every simulation runner uses (docs/testing.md, "The
// run"): a runner supplies its setup and its checks, and the loop owns the
// rest. That is admission of each check, the run itself (tests/simulation/
// scope.mjs), the record of the sources the run tested, the JSON and JUnit
// reports, and what the screen shows.
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { SECOND_MS } from '../../shared/units.ts';
import { NativeSlotOwned, PreflightMismatch, ToolsAbsent, packageFiles } from './execution.mjs';
import { runCommand } from './process-tree.mjs';
import { Interrupted, reported, runHarness, writeReport } from './scope.mjs';

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// How long git may take to list the harness's tracked files.
const GIT_LIST_MS = 30 * SECOND_MS;
// The folders whose tracked files are the harness the run tested.
const HARNESS_FOLDERS = ['tests/simulation', 'tests/e2e', 'tests/support'];

// A check skipped a capability its host must exercise (a pinned Paseo that
// has it): `reason` is the check's own skip.
export class RequiredSkipped extends Error {
  name = 'RequiredSkipped';

  constructor(check, capability, reason) {
    super(`${check} must exercise ${capability} on this host, but skipped it: ${reason}`);
    this.check = check;
    this.capability = capability;
    this.reason = reason;
  }
}

// sha256 of each file, by its path under the plugin. A tracked file deleted
// from the working tree is recorded as null: it was not part of the run.
async function hashes(paths) {
  const entries = [];
  for (const path of paths) {
    try {
      entries.push([path, createHash('sha256').update(await readFile(join(plugin, path))).digest('hex')]);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries.push([path, null]);
    }
  }
  return Object.fromEntries(entries);
}

// What the run tested: the package's files as npm lists them, each captured
// once as `{ path, bytes }` (a listed file that is missing fails the
// inventory; npm just listed it), and every tracked file of the harness with
// its sha256 (null when deleted). `temp` is the run's temporary root, which
// holds npm's cache for the listing.
export async function testedSources(run, temp) {
  const listed = await runCommand(run, 'git ls-files', 'git', ['ls-files', '-z', ...HARNESS_FOLDERS],
    { cwd: plugin, signal: run.signal, timeout: GIT_LIST_MS });
  const shipped = await packageFiles(run, plugin, { cache: join(temp, 'npm-cache'), signal: run.signal });
  const packaged = [];
  for (const path of shipped) packaged.push({ path, bytes: await readFile(join(plugin, path)) });
  return { package: packaged, harness: await hashes(listed.stdout.split('\0').filter(Boolean)) };
}

// sha256 of each captured package file's bytes, by its path under the plugin.
const packageHashes = packaged => Object.fromEntries(packaged.map(({ path, bytes }) =>
  [path, createHash('sha256').update(bytes).digest('hex')]));

// One line for a failure, without its stack: its name and the first line of
// its message.
const headline = error => (error instanceof Error ? `${error.name}: ${error.message.split('\n')[0]}` : String(error));

// What to do next about a failed run, for a failure whose cause the loop
// knows; otherwise the report has it.
function nextStep(outcome) {
  const errors = outcome.failures.map(({ error }) => error);
  const slot = errors.find(error => error instanceof NativeSlotOwned);
  if (slot) return `Next: another native run owns ${slot.directory}; wait for it to finish, or verify its PID has exited before removing the lock`;
  const mismatch = errors.find(error => error instanceof PreflightMismatch);
  if (mismatch) return `Next: run on the ${mismatch.check} the job asked for (${mismatch.expected}, found ${mismatch.found})`;
  if (errors.some(error => error instanceof ToolsAbsent)) return 'Next: install the pinned tools with npm ci --prefix tests/simulation --ignore-scripts';
  if (outcome.interrupted && errors.length === 0) return `Next: the run was interrupted by ${outcome.interrupted}; run it again`;
  return 'Next: read the report for the failure and the evidence';
}

// XML 1.0 has no form, not even a character reference, for a C0 control other
// than tab, newline and return (terminal colours in a tool's output), a lone
// surrogate, or U+FFFE and U+FFFF: such a character is written as its \u
// escape. The JSON report keeps the text as it was.
const notXmlChar = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const xml = value => String(value)
  .replace(notXmlChar, c => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`)
  .replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
// Errors anywhere in a report become text that carries their causes and fields.
const errorsAsText = (key, value) => (value instanceof Error ? inspect(value, { depth: 6 }) : value);

// The JUnit file: one case per check, and one "setup or cleanup" case for
// every failure that is not a check's own (setup, a release, a leak, work
// still open, an interrupt).
function junitOf(name, report, outcome) {
  const cases = report.checks.map(check => `<testcase name="${xml(check.name)}" time="${(check.durationMs ?? 0) / SECOND_MS}">${
    check.result === 'not-run' ? '<skipped/>'
      : check.result === 'skipped' ? `<skipped message="${xml(check.detail.skipped)}"/>`
        : check.result === 'failed' ? `<failure>${xml(inspect(check.error, { depth: 6 }))}</failure>` : ''}</testcase>`);
  const others = outcome.failures.filter(({ phase, error }) => phase !== 'work' && !(error instanceof Interrupted))
    .map(({ phase, name: what, error }) => `${phase}${what ? ` ${what}` : ''}: ${inspect(error, { depth: 6 })}`);
  if (outcome.interrupted) others.unshift(`interrupted by ${outcome.interrupted}`);
  if (others.length > 0) cases.push(`<testcase name="setup or cleanup"><failure>${xml(others.join('\n\n'))}</failure></testcase>`);
  const failures = report.checks.filter(check => check.result === 'failed').length + (others.length > 0 ? 1 : 0);
  return `<testsuite name="Auto Compact ${xml(name)} ${process.platform}" tests="${cases.length}" failures="${failures}">\n${cases.join('\n')}\n</testsuite>\n`;
}

// Runs a suite's checks as one run and reports it.
//
// - `setup(root, { temp, packaged })` acquires what the run needs into the
//   run's root scope and gives the context every check gets; `temp` is the
//   run's temporary root and `packaged` the captured package files
//   (`[{ path, bytes }]`) the report hashed and setup stages. A setup that
//   fails runs no check: what it registered is released, and its failure is
//   the run's `setup` failure.
// - `checks` run in order, each `run(context, { scope, root, evidence })` in
//   its own child scope (`scope`), released when it ends. `root` is for what
//   a check acquires that later checks use; `evidence(value)` keeps what the
//   check saw, on its entry, however it ends. A check returns its detail, and
//   a detail `{ skipped }` is a skip, which fails the check when its
//   `capability` is in `required`. No check starts once the run is
//   interrupted, the first one included; the first failing check ends the
//   list, and the rest are `not-run`.
// - `diagnose(context, error)` runs after a failing check and before any
//   release, while what the check used is still up; what it reads (when it
//   gives anything), or its own failure, goes to `evidence.diagnostics` and
//   replaces nothing.
// - `extra` holds the runner's own report fields, read when the report is
//   written, so a runner fills it as it learns them.
// - The report is `report.json` and `junit.xml` in `reportDir`. The screen
//   shows RUN, PASS, SKIP and FAIL per check, with no stack, and one closing
//   line, followed on a failure by the next step.
// - `inventory(run, temp)` gives the tested sources (testedSources): the
//   captured package files, whose bytes the report hashes, and the harness
//   hashes; `process`, `signals` and `screen` are the host's (fakes in a test).
export async function runChecks({ name, reportDir, clock, setup, checks, diagnose, required = new Set(), extra = {},
  rootPrefix, inventory = testedSources, process: proc = process, signals, screen = line => { proc.stdout.write(`${line}\n`); } }) {
  await mkdir(reportDir, { recursive: true });
  const report = { name, startedAt: new Date(clock.wallNow()).toISOString(), platform: process.platform, arch: process.arch,
    osRelease: release(), node: process.version, revision: process.env.GITHUB_SHA ?? null, sources: null, checks: [] };
  return runHarness(async root => {
    const { run } = root;
    let context;
    try {
      const temp = await run.tempRoot(rootPrefix);
      const { package: packaged, harness } = await inventory(run, temp);
      report.sources = { package: packageHashes(packaged), harness };
      context = await setup(root, { temp, packaged });
    } catch (error) {
      screen(`FAIL setup: ${headline(error)}`);
      run.note({ phase: 'setup', error });
      return;
    }
    for (const check of checks) {
      if (run.signal.aborted) return;
      screen(`RUN  ${check.name}`);
      const entry = { name: check.name };
      const started = clock.now();
      try {
        const detail = await root.within(async scope => {
          try {
            const value = await check.run(context, { scope, root, evidence: seen => { entry.evidence = seen; } });
            if (value?.skipped && required.has(check.capability)) throw new RequiredSkipped(check.name, check.capability, value.skipped);
            return value;
          } catch (error) {
            if (diagnose && !run.signal.aborted) {
              try {
                const read = await diagnose(context, error);
                if (read !== undefined) run.evidence.diagnostics.push({ check: check.name, read });
              } catch (diagnosticError) {
                run.evidence.diagnostics.push({ check: check.name, error: diagnosticError });
              }
            }
            throw error;
          }
        });
        const skipped = Boolean(detail?.skipped);
        report.checks.push({ ...entry, result: skipped ? 'skipped' : 'passed', durationMs: clock.now() - started,
          ...(detail === undefined ? {} : { detail }) });
        screen(`${skipped ? 'SKIP' : 'PASS'} ${check.name}`);
      } catch (error) {
        report.checks.push({ ...entry, result: 'failed', durationMs: clock.now() - started, error });
        screen(`FAIL ${check.name}: ${headline(error)}`);
        run.note({ phase: 'work', name: check.name, error });
        return;
      }
    }
  }, {
    clock, process: proc, signals,
    publish(outcome) {
      report.checks.push(...checks.slice(report.checks.length).map(check => ({ name: check.name, result: 'not-run' })));
      const mismatch = outcome.failures.map(({ error }) => error).find(error => error instanceof PreflightMismatch);
      Object.assign(report, extra, reported(outcome), { finishedAt: new Date(clock.wallNow()).toISOString(), evidence: outcome.evidence,
        ...(mismatch ? { mismatch: { check: mismatch.check, found: mismatch.found, expected: mismatch.expected } } : {}),
        ...(outcome.root === undefined ? {} : { root: outcome.root }) });
      const path = join(reportDir, 'report.json');
      writeReport(path, `${JSON.stringify(report, errorsAsText, 2)}\n`);
      writeReport(join(reportDir, 'junit.xml'), junitOf(name, report, outcome));
      const done = report.checks.filter(check => check.result === 'passed' || check.result === 'skipped').length;
      screen(`${outcome.result.toUpperCase()} ${done}/${checks.length}; ${path}`);
      if (outcome.result !== 'passed') screen(nextStep(outcome));
    },
  });
}
