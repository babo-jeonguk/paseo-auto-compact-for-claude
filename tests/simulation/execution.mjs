import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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
export async function acquireNativeSlot(directory = join(tmpdir(), 'auto-compact-native-test.lock')) {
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
    await writeFile(join(directory, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), cwd: process.cwd() }));
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return () => rm(directory, { recursive: true, force: true });
}
