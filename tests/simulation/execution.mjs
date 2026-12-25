import assert from 'node:assert/strict';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { paseoPackages } from './paseo-versions.mjs';
import { runCommand } from './process-tree.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';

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

// The lane runs on another OS, Paseo CLI or native Claude Code than the job
// asked for; the report keeps which check failed and both values, not only the message.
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

// How long a tool may take to print its version.
const VERSION_MS = 30 * SECOND_MS;

// What the tool at `command` prints for its version, trimmed. `name` is what a
// failure calls the command.
export async function toolVersion(scope, name, command, { args = ['--version'], env } = {}) {
  const { stdout } = await runCommand(scope.run, name, command, args, { env, timeout: VERSION_MS, signal: scope.signal });
  return stdout.trim();
}

// The Claude Code a run uses, by its full path, and what it prints for its
// version: the one at `named` when the caller gives a path, which is never
// replaced by another, else the one the tools folder holds.
export async function resolveClaude(scope, requireTools, named) {
  const binary = resolve(named || claudeIn(requireTools));
  await access(binary);
  return { binary, version: await toolVersion(scope, 'claude --version', binary) };
}

// The Paseo CLI of `version` in a tools folder, through that folder's
// `require`: the path of its `package.json` and the version read from it, which
// is the one asked for. The pinned tools install each release under an alias,
// and a folder made for one run holds the ordinary package; `names` says which
// are looked for and in what order. A name that is not installed is the only
// failure that moves on to the next: an installed CLI of another version is
// refused, not passed over.
export async function resolveCli(requireTools, version, names = 'alias-first') {
  const alias = paseoPackages.get(version), plain = '@getpaseo/cli';
  if (names === 'alias-only') assert(alias, `Paseo ${version} is not pinned in tests/simulation/paseo-versions.mjs`);
  const candidates = names === 'alias-only' ? [alias] : names === 'plain-first' ? [plain, alias] : [alias, plain];
  const causes = [];
  for (const name of candidates.filter(candidate => candidate !== undefined)) {
    let cliPackage;
    try {
      cliPackage = requireTools.resolve(`${name}/package.json`);
    } catch (error) {
      // resolve() loads nothing, so this code can only mean the name is not installed.
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
      causes.push(error);
      continue;
    }
    const installed = JSON.parse(await readFile(cliPackage, 'utf8')).version;
    requireMatch('Paseo CLI', installed, version);
    return { cliPackage, version: installed };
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
