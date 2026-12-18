// Helpers shared by the E2E scripts: options, the refusing proxy, the check
// loop and its report, the installed plugin and its GitHub revision, and the
// plugin's own stderr in daemon logs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paseoPackages } from '../simulation/paseo-versions.mjs';
import { reported, writeReport } from '../simulation/scope.mjs';
import { MINUTE_MS } from '../../shared/units.ts';

export const PLUGIN = 'auto-compact-for-claude';

// Removes a passing run's temporary root; the retries give a Windows handle
// that closes late time to go.
export const removeRoot = root => rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 400 });
export const SOURCE = 'git:babo-jeonguk/paseo-auto-compact-for-claude';

// `--name value` pairs over `defaults`. Options in `required` ([name, hint]) have
// no default and are shown first by `--help`, which prints usage and exits.
export function parseOptions(script, defaults, required = []) {
  const options = new Map(defaults);
  if (process.argv.includes('--help')) {
    const named = required.map(([name, hint]) => `${name} <${hint}> `).join('');
    const rest = [...options].filter(([name]) => !required.some(([r]) => r === name))
      .map(([name, value]) => `[${name} ${value || '<path>'}]`).join(' ');
    console.log(`node --no-maglev tests/e2e/${script} ${named}${rest}`);
    process.exit(0);
  }
  for (let i = 2; i < process.argv.length; i += 2) {
    assert(options.has(process.argv[i]), `Unknown option: ${process.argv[i]}`);
    assert(process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith('--'), `Missing value: ${process.argv[i]}`);
    options.set(process.argv[i], process.argv[i + 1]);
  }
  for (const [name, hint] of required) assert(options.get(name), `Specify ${name} with ${hint} (see README.md)`);
  return name => options.get(name);
}

// The pinned simulation tools install each Paseo release under an alias; the simulation's
// version map is the one list of them.
export function cliPackagePath(tools, version) {
  const alias = paseoPackages.get(version);
  assert(alias, `Paseo ${version} is not pinned in tests/simulation/paseo-versions.mjs`);
  return tools.resolve(`${alias}/package.json`);
}

// A proxy that refuses every request and lists each one in `blocked`: where
// Claude traffic other than the model's goes, so a run reaches nothing paid.
// `env` is what points a process at it; `close()` ends its connections too.
export async function refusingProxy(blocked) {
  const server = createServer((req, res) => { blocked.push(`HTTP ${req.method} ${req.headers.host}`); res.writeHead(502).end(); });
  server.on('connect', (req, socket) => { blocked.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 502 Blocked\r\n\r\n'); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  return {
    port, url,
    env: { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    close: () => new Promise((done, fail) => {
      server.closeAllConnections();
      server.close(error => (error ? fail(error) : done()));
    }),
  };
}

// Runs a script's checks in order into `report.checks` and stops at the first
// failure. Each check gets the run's scope. `diagnose` records what the run
// looked like when a check failed (a screenshot); its own failure is kept on
// the report beside the check's and does not replace it.
export async function runChecks(checks, report, scope, { diagnose } = {}) {
  for (const { name, run } of checks) {
    // No check starts once the run is interrupted.
    scope.signal.throwIfAborted();
    const started = scope.run.clock.now();
    console.log(`RUN  ${name}`);
    try {
      await run(scope);
      report.checks.push({ name, result: 'passed', durationMs: scope.run.clock.now() - started });
      console.log(`PASS ${name}`);
    } catch (error) {
      report.checks.push({ name, result: 'failed', durationMs: scope.run.clock.now() - started, error: String(error.stack ?? error) });
      if (diagnose && !scope.signal.aborted) {
        try {
          await diagnose();
        } catch (diagnosticError) {
          report.diagnosticFailures = [String(diagnosticError.stack ?? diagnosticError)];
        }
      }
      throw error;
    }
  }
}

// A script's one report of a finished run (the `publish` of its run): the
// outcome, each daemon start and every stop attempt, the checks that
// did not run, report.json and the closing line. `clock` is the run's.
export function publishReport(report, checks, outcome, { clock, reportDir, model, refused }) {
  Object.assign(report, reported(outcome));
  report.requests = model?.count ?? 0;
  report.daemonStarts = outcome.evidence.daemonStarts;
  report.daemonStops = outcome.evidence.daemonStops;
  report.finishedAt = new Date(clock.wallNow()).toISOString();
  report.checks.push(...checks.slice(report.checks.length).map(({ name }) => ({ name, result: 'not-run' })));
  const path = join(reportDir, 'report.json');
  writeReport(path, JSON.stringify(report, null, 2) + '\n');
  if (report.result !== 'passed') console.error(report.error);
  console.log(`${report.result.toUpperCase()}: ${report.checks.filter(c => c.result === 'passed').length}/${checks.length}; ` +
    `${report.requests} synthetic model requests; ${refused}; ${path}`);
}

export async function installedPlugin(fixture) {
  const listed = JSON.parse(await fixture.paseo('plugin', 'ls', PLUGIN, '--json'));
  return Array.isArray(listed) ? listed.find(p => p.id === PLUGIN) ?? listed[0] : listed;
}
export const revisionOf = info => info?.installation?.currentRevision ?? info?.commit ?? info?.revision ?? '';

// How long GitHub may take to answer one ls-remote.
const LS_REMOTE_MS = MINUTE_MS;

// The commit GitHub resolves `ref` to, or null for a non-GitHub source.
export async function remoteRevision(source, ref) {
  if (!source.startsWith('git:')) return null;
  const { stdout } = await promisify(execFile)('git', ['ls-remote', `https://github.com/${source.slice(4)}.git`, ref, `${ref}^{}`],
    { windowsHide: true, timeout: LS_REMOTE_MS, cwd: tmpdir() });
  const rows = stdout.trim().split('\n').filter(Boolean).map(line => line.split('\t'));
  return (rows.find(([, name]) => name.endsWith('^{}')) ?? rows[0])?.[0] ?? null;
}

// The plugin's output in one Paseo daemon's log, which records each line of plugin output
// as a JSON entry (`Plugin output`) naming the plugin, the stream and the entry's sequence in
// that daemon. Other entries name the plugin too, such as its registered methods. A line
// that does not start an object is text another program wrote to the same file (the CLI's
// own messages); a line that starts one and does not parse is a broken log and fails the read.
// Only lines that have ended count: the daemon may be writing the last one as the file is read.
export const pluginLogEntries = text => text.slice(0, text.lastIndexOf('\n') + 1).split(/\r?\n/)
  .filter(line => line.startsWith('{'))
  .map(line => JSON.parse(line))
  .filter(entry => entry.pluginId === PLUGIN && entry.msg === 'Plugin output');

// The plugin's own stderr among its log entries: its console.error reports and Paseo's
// load/hook failures for it.
export const stderrOf = entries => entries.filter(entry => entry.stream === 'stderr').map(entry => String(entry.message));

// The plugin's stderr in a daemon log file, such as the desktop app's own daemon log. A file
// that cannot be read fails the read.
export async function pluginStderr(path) {
  return stderrOf(pluginLogEntries(await readFile(path, 'utf8')));
}

// A daemon's plugin log that is not whole: entry `expected` of daemon `daemon` (from 1, in
// the order the run started them) is missing, and `found` stands in its place.
export class PluginLogIncomplete extends Error {
  constructor(daemon, expected, found) {
    super(`the plugin log of daemon ${daemon} is not whole: entry ${expected} is missing (found ${found})`);
    this.name = 'PluginLogIncomplete';
    this.daemon = daemon;
    this.expected = expected;
    this.found = found;
  }
}

// The plugin's log across every daemon a run starts, each one whole. `read` returns the
// running daemon's plugin log entries (Paseo's getPluginLogs). Paseo keeps them in the
// daemon's memory, numbered from 1, as a bounded tail a new daemon starts empty, so the run
// calls `daemonEnding()` just before it stops a daemon to replace it: that daemon's log is
// read, checked and kept. `entries()` is every kept log, then the running daemon's. A log
// is whole when its sequences are 1, 2, 3… with none missing or repeated, so a tail that
// lost its start fails rather than passes. Both reject with the read's own failure, or with
// PluginLogIncomplete; a failed `daemonEnding()` keeps nothing, so it can be retried.
// What this proves is what each daemon's buffer held when it answered the read: output it
// appended after that, during a stop or after the last read, is not covered, and a worker
// Paseo's supervisor replaced (which numbers from 1 again) is not detected.
export function pluginLogOfRun(read) {
  const kept = [];
  const whole = async daemon => {
    const entries = await read();
    const gap = entries.findIndex((entry, index) => entry.sequence !== index + 1);
    if (gap >= 0) throw new PluginLogIncomplete(daemon, gap + 1, entries[gap].sequence);
    return entries;
  };
  return {
    async daemonEnding() { kept.push(await whole(kept.length + 1)); },
    async entries() { return [...kept, await whole(kept.length + 1)].flat(); },
  };
}

const REPORT_HEADER = `[${PLUGIN}] `;
// Every interior line of Node's `util.formatWithOptions` output for a multi-line report is
// indented (stack frame, field, `[cause]:`, nested `}`), the closing `] {` of a frames-only
// stack line, or the report's closing `}`. Anything else (including unprefixed or `[paseo]`
// lines, and the first line of the next report) ends the report.
const isContinuationLine = line => !line.startsWith(REPORT_HEADER) &&
  (line.startsWith('  ') || line.endsWith('] {') || line === '}');
const opensBlock = line => line.trimEnd().endsWith('{');
const closesBlock = line => /^\s*\},?$/.test(line);
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The report that starts at `lines[start]`: its lines up to the one that closes its fields,
// and whether it is whole. Every report a scenario declares carries fields (a conversation's
// observer faults, a client defect's code), so a whole one ends with the `}` that closes them,
// on its first line or on the line where every `{` it opened is closed. A report another line
// cut into, or that ends before its fields close, such as only its first line or its stack, is
// not whole. Indented output after the closing `}` is not part of it.
function reportAt(lines, start) {
  let depth = opensBlock(lines[start]) ? 1 : 0;
  let opened = depth > 0;
  let end = start;
  while (!(opened && depth === 0) && end + 1 < lines.length && isContinuationLine(lines[end + 1])) {
    end++;
    if (closesBlock(lines[end])) depth--;
    if (opensBlock(lines[end])) { depth++; opened = true; }
  }
  const inline = end === start && !opened && lines[start].trimEnd().endsWith('}');
  return { end, whole: inline || (opened && depth === 0) };
}

// Whether the report whose first line is `line` is of `kind` under one of `subjects`: the
// subject comes first, then the report's own name, alone or bracketed for an error without a
// stack, so a cause of that kind inside another report is not one.
const headed = (line, subjects, kind) => [subjects].flat().some(subject =>
  new RegExp(`^${escaped(`${REPORT_HEADER}${subject} `)}\\[?${escaped(kind)}[\\s:\\]]`).test(line));

// The one matcher of the plugin's log for the native and E2E runs. A scenario declares each
// report it causes by the subject it is logged under (or the subjects it may be logged
// under, when which one the plugin knows is a race of the host's), the kind of error (the logged name,
// such as `ObserverModFault` or `ClientDefect`) and markers the report must carry, the first
// one on its first line. Each declaration consumes one whole report. Every other report,
// line or broken block is `unexpected`, and every declaration no report consumed is
// `unmatched`; a run fails on either.
export function matchPluginReports(lines, { expected = [] } = {}) {
  const split = lines
    .flatMap(entry => String(entry).split(/\r?\n/));
  const consumed = new Set();
  const unexpected = [];
  for (let i = 0; i < split.length; i++) {
    const line = split[i];
    if (!line.startsWith(REPORT_HEADER)) {
      unexpected.push(line);
      continue;
    }
    const { end, whole } = reportAt(split, i);
    const text = split.slice(i, end + 1).join('\n');
    const matchIndex = whole ? expected.findIndex((declared, index) =>
      !consumed.has(index) && headed(line, declared.subject, declared.kind) &&
      (declared.markers ?? []).every((marker, position) => (position === 0 ? line : text).includes(marker))) : -1;
    if (matchIndex < 0) {
      unexpected.push(line);
      continue;
    }
    consumed.add(matchIndex);
    i = end;
  }
  const unmatched = expected.filter((_, index) => !consumed.has(index));
  return { unexpected, unmatched };
}

// A run's final plugin log check, for the runs that read the log: it holds exactly
// the reports the run declared. The first 40 lines no declaration consumed are
// kept on `report` for diagnosis before the check fails.
export function checkPluginReports(lines, expected, report) {
  const { unexpected, unmatched } = matchPluginReports(lines, { expected });
  report.pluginErrorLines = unexpected.slice(0, 40);
  assert.deepEqual(unmatched, [], 'every report a scenario declared must appear in the plugin log');
  assert.deepEqual(unexpected, [], 'no report a scenario did not declare');
}
