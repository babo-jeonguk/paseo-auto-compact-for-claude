import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { paseoPackages } from './paseo-versions.mjs';
import { runCommand } from './process-tree.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { MINUTE_MS } from '../../shared/units.ts';

// Another run holds the machine's native-test slot: `directory` is the lock and
// `owner` what its owner file says (or that it is still being written).
export class NativeSlotOwned extends Error {
  name = 'NativeSlotOwned';
  constructor(directory, owner, cause) {
    super(`Another native test owns ${directory}: ${owner}. Wait for it to finish. If it crashed, verify its PID has exited before removing this lock.`, { cause });
    this.directory = directory;
    this.owner = owner;
  }
}

// The lane runs on another OS or another native Claude Code than the job asked
// for; the report keeps which check failed and both values, not only the message.
export class PreflightMismatch extends Error {
  name = 'PreflightMismatch';
  constructor(check, found, expected, hint) {
    super(`${check} mismatch: found ${found}, expected ${expected}${hint ? `; ${hint}` : ''}`);
    this.check = check;
    this.found = found;
    this.expected = expected;
  }
}

export function requireMatch(check, found, expected, hint) {
  if (found !== expected) throw new PreflightMismatch(check, found, expected, hint);
}

// `claude --version` prints `<version> (Claude Code)`; returns the version once it is the expected one.
export function requireClaudeVersion(output, expected) {
  const version = output.trim().split(/\s+/)[0];
  requireMatch('claude', version, expected);
  return version;
}

// All checkouts share one native-test slot on this machine. Do not wait for
// capacity while a daemon/emulator from another run competes for resources.
// `clock` is the run's: its wall time stamps when the owner took the slot.
export async function acquireNativeSlot(clock, directory = join(tmpdir(), 'auto-compact-native-test.lock')) {
  try {
    await mkdir(directory);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // The owner writes its file just after taking the slot; any other read
    // failure is its own.
    const owner = await readFile(join(directory, 'owner.json'), 'utf8').catch((readError) => {
      if (readError.code === 'ENOENT') return 'initializing';
      throw readError;
    });
    throw new NativeSlotOwned(directory, owner, error);
  }
  try {
    await writeFile(join(directory, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date(clock.wallNow()).toISOString(), cwd: process.cwd() }));
  } catch (error) {
    try { await rm(directory, { recursive: true, force: true }); } catch (undoError) { throw failureOf([error, undoError]); }
    throw error;
  }
  return () => rm(directory, { recursive: true, force: true });
}

// The tools folder holds no Paseo CLI for `version`: `causes` are the failed
// lookups, one per name it could be installed under.
export class ToolsAbsent extends Error {
  name = 'ToolsAbsent';
  constructor(version, causes) {
    super(`No Paseo ${version} CLI is installed in the tools folder`);
    this.version = version;
    this.causes = causes;
  }
}

// The native Claude Code executable a tools folder holds for this host: its
// platform package `@anthropic-ai/claude-code-<platform>-<arch>`, found
// through that folder's `require`.
export const claudeIn = requireTools => join(dirname(requireTools.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)),
  process.platform === 'win32' ? 'claude.exe' : 'claude');

// The path of the `package.json` of the Paseo CLI for `version` in a tools
// folder, through that folder's `require`. The pinned tools install each
// release under an alias, and a folder made for one run holds the plain
// package; `prefer` says which to look for first. A package that is not there
// is the only failure that moves on to the other name; the plain package must
// be the version asked for.
export function resolveCli(requireTools, version, { prefer = 'alias' } = {}) {
  const alias = paseoPackages.get(version);
  const plain = '@getpaseo/cli/package.json';
  const names = [...(alias ? [`${alias}/package.json`] : []), plain];
  if (prefer === 'plain') names.reverse();
  const causes = [];
  for (const name of names) {
    let found;
    try {
      found = requireTools.resolve(name);
    } catch (error) {
      // resolve() loads nothing, so this code can only mean the name is not installed.
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      causes.push(error);
      continue;
    }
    if (name === plain) requireMatch('Paseo CLI', requireTools(found).version, version);
    return found;
  }
  throw new ToolsAbsent(version, causes);
}

// How long npm may take to list the package's files; it downloads nothing.
const PACK_LIST_MS = 2 * MINUTE_MS;

// The files the plugin's package at `source` ships, as npm lists them without
// running any lifecycle script: what staging copies and what a report hashes.
// `cache` is the npm cache folder for the call, one of the run's own.
export async function packageFiles(run, source, { cache, signal }) {
  // The shell resolves npm.cmd on Windows. Keep all paths out of the command.
  const { stdout } = await runCommand(run, 'npm pack --dry-run', 'npm pack --dry-run --ignore-scripts --json', [],
    { shell: true, cwd: source, env: { ...process.env, npm_config_cache: cache }, signal, timeout: PACK_LIST_MS });
  const [pack] = JSON.parse(stdout);
  return pack.files.map(({ path }) => path);
}
