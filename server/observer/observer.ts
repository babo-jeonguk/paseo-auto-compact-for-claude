import type { PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { randomUUID } from 'node:crypto';
import { join, delimiter, sep } from 'node:path';
import type { z } from 'zod';
import { observerAsset } from './observer-assets.generated';
import { missing, OBSERVER_FAULT, observerFaulted, ObserverFileFault, type Observation } from '../state/model';
import type { Blocked } from '../../shared/rpc';
import { parseCheckedState } from '../../shared/observer';
import { Stopped } from '../runtime/deadline';
import type { DurableWrites } from '../runtime/durable';
import type { Files } from '../runtime/files';
import { createKeyedQueue } from '../../shared/queue';
import { DAY_MS } from '../../shared/units';
import { failureOf, waitAll } from '../runtime/group';
import { SubjectFailure } from '../runtime/report';
import type { ModFaultIntake } from './mod-faults';
import { dataLayout } from '../state/data-layout';
import { createNativeRequests } from './native-requests';
import { readRequest, type ObserverFile } from './observer-file';
import { cacheBlock, createObserverLedger, LedgerSchema, placeholderReason, RawLedgerSchema, readingOf, readManifest,
  type ManifestSchema, type RawRead } from './observer-ledger';
import { createReceiptFiles, RECEIPTS_DIRECTORY } from './receipt-files';

const keepRaw = (read: RawRead): RawRead => read;
// A ledger of this build as reuse reads it: the core `read` validates, with
// the fields it leaves out, such as the checked state, kept beside it.
const ReusableLedgerSchema = LedgerSchema.loose();
// What a reused launch must still have inside its folder: the folders and
// files Claude loads, each after the folder holding it. The launch folder, its
// ledger and its request are checked before these.
const LAUNCH_PARTS: readonly { name: string; kind: 'directory' | 'file' }[] = [
  { name: 'mod', kind: 'directory' },
  { name: 'mod/.claude-plugin', kind: 'directory' },
  { name: 'mod/hooks', kind: 'directory' },
  { name: 'mod/.claude-plugin/plugin.json', kind: 'file' },
  { name: 'mod/hooks/hooks.json', kind: 'file' },
  { name: 'mod/hooks/register.mjs', kind: 'file' },
];
// A running observer refreshes its ledger every few seconds, so a launch left
// idle this long belongs to an ended process.
const LAUNCH_IDLE_MS = DAY_MS;
// What preparing an open's session came to (table S): `opened` with the
// request to answer, `failed` with the setup error, `superseded` by a newer
// open with the request as it was (and whether its own setup failed, with that error), or
// `stopped` by the plugin's stop. Each carries the reuse faults met on the way.
export type SessionOpenOutcome =
  | { kind: 'opened'; request: PluginSessionOpenRequest; reuseFaults: unknown[] }
  | { kind: 'failed'; error: unknown; reuseFaults: unknown[] }
  | { kind: 'superseded'; request: PluginSessionOpenRequest; reuseFaults: unknown[]; failed: false }
  | { kind: 'superseded'; request: PluginSessionOpenRequest; reuseFaults: unknown[]; failed: true; error: unknown }
  | { kind: 'stopped'; reuseFaults: unknown[] };
// `intake` takes every ledger's diagnostics (design 2.4, 2.5).
export function createObserver(options: { home: string; now: () => number; files: Files; writes: DurableWrites;
  intake: ModFaultIntake }) {
  const base = dataLayout(options.home).observers;
  const now = options.now;
  const files = options.files;
  const writes = options.writes;
  // The newest interactive open of each conversation, by identity: only it
  // authorizes its launch or records a setup failure (design 2.4, table S). An
  // entry lives as long as the plugin, so it keeps nothing of the open's request.
  const newestOpen = new Map<string, symbol>();
  // The observer launch this plugin instance last started for each agent.
  const launchesStartedHere = new Map<string, string>();
  // Launches whose preparation has not settled: pruning leaves them alone
  // until the manifest names them or the preparation ends.
  const openingLaunches = new Set<string>();
  // Conversations whose session preparation failed in this instance: a running
  // Claude cannot load the observer afterwards, so the next open is the repair.
  const setupFailed = new Set<string>();
  // One preparation of a conversation's next launch at a time, keyed by its
  // hashed directory. The next entry starts once the previous one's actual file
  // work ended, not when a bounded wait on it did.
  const sessions = createKeyedQueue<string>();
  const ledger = createObserverLedger({ base, now, files, intake: options.intake });
  const { agentDirectory, readLedger } = ledger;
  const readAs = <T>(agentId: string, finish: (read: RawRead) => T) =>
    ledger.readAs(agentId, finish, id => setupFailed.has(id));
  const receiptFiles = createReceiptFiles({ files, observers: base, conversationDirectory: agentDirectory });
  const requests = createNativeRequests({ base, now, files, writes, ledger, receiptFiles,
    readRaw: agentId => readAs(agentId, keepRaw) });
  // Whether a launch other than the active one is due for removal: closed, or
  // idle for a day by its ledger's file time. A ledger that cannot be read is
  // judged by its file's age, and one that is gone, or whose file time cannot
  // be read either, by its folder's. Every failure met is returned for the
  // cleanup's owner rather than dropped; a launch with no age left is kept.
  async function dueForRemoval(directory: string): Promise<{ due: boolean; failures: unknown[] }> {
    const failures: unknown[] = [];
    const idle = (modifiedAt: number) => now() - modifiedAt >= LAUNCH_IDLE_MS;
    // Without the ledger's own time, the folder's age decides.
    const folderIdle = async () => {
      try { return idle((await files.lstat(directory)).mtimeMs); }
      catch (error) {
        if (!missing(error)) failures.push(error);
        return false;
      }
    };
    let ledger;
    try { ledger = await readLedger(directory, LedgerSchema); }
    catch (fault) {
      // A fault met after the ledger's time was read carries it, so the time
      // is not asked for again and one failure is not delivered twice.
      failures.push(fault);
      const modifiedAt = fault instanceof ObserverFileFault ? fault.modifiedAt : undefined;
      return { due: modifiedAt === undefined ? await folderIdle() : idle(modifiedAt), failures };
    }
    if (ledger.kind === 'value' && ledger.value.closed) return { due: true, failures };
    return { due: ledger.kind === 'absent' ? await folderIdle() : idle(ledger.modifiedAt), failures };
  }
  // An interactive open's session with this conversation's observer added
  // (design 2.4, table S). Entries run one at a time per conversation; every
  // decision re-reads the newest open, so a delayed earlier entry can neither
  // authorize nor record a failure after a newer open began.
  async function prepareSession(request: PluginSessionOpenRequest, eligible: boolean, isNewest: (agentId: string) => boolean):
    Promise<SessionOpenOutcome> {
    const agentId = request.agentId;
    const parent = agentDirectory(agentId);
    // Faults met while looking for a launch to reuse; they travel back with the
    // open whatever its outcome, and never inside its setup error.
    const reuseFaults: unknown[] = [];
    // One preparation of a conversation at a time, so its launches, and the
    // current.json publication of each, land in call order: a delayed earlier
    // publication cannot replace a newer active launch.
    return sessions.run(parent, async () => {
      // A newer open already decides this conversation's session: this entry
      // installs nothing and authorizes nothing.
      if (!isNewest(agentId)) return { kind: 'superseded' as const, request, reuseFaults: [], failed: false as const };
      if (!eligible) {
        // Nothing is installed, and the failure recorded for an earlier open no
        // longer applies; the session stays unauthorized for the newer open.
        setupFailed.delete(agentId);
        return { kind: 'opened' as const, request, reuseFaults: [] };
      }
      try {
        const prepared = await writes.run(async () => {
          const receipts = await receiptFiles.directoryForOpen(parent);
          // One reading of the newest launch decides reuse, the next launch's
          // `previous`, and `preparedOver`. A manifest or ledger fault makes
          // the launch unusable and is reported with the open that follows.
          let manifest: z.infer<typeof ManifestSchema> | null = null;
          try { manifest = await readManifest(files, parent); }
          catch (error) { reuseFaults.push(error); }
          const directory = manifest ? join(parent, manifest.launchId) : null;
          // An older build is never reused, so only its ledger is read.
          const current = manifest?.build === observerAsset.version;
          // Whether a part is as required. A missing one only makes the launch
          // not reusable; any other problem is a fault, recorded here.
          const check = async (path: string, kind: 'directory' | 'file'): Promise<'intact' | 'missing' | 'faulted'> => {
            try {
              const info = await files.lstat(path);
              if ((kind === 'directory' ? info.isDirectory() : info.isFile()) && !info.isSymbolicLink()) return 'intact';
              reuseFaults.push(new ObserverFileFault(
                kind === 'directory' ? 'Claude observer launch folder is not a directory'
                  : 'Claude observer launch file is not a regular file',
                path, { code: kind === 'directory' ? 'not_a_directory' : 'not_a_file' }));
            } catch (error) {
              if (missing(error)) return 'missing';
              reuseFaults.push(error);
            }
            return 'faulted';
          };
          // One check of the newest launch, which reports at most one fault:
          // the first of any kind ends it, so one broken path is one fault. The
          // folder comes first, then the ledger, which also tells whether the
          // launch ran, then what Claude loads. A launch of this build is read
          // as `read` reads it, so a ledger it would refuse is a fault here too.
          let found: 'intact' | 'missing' | 'faulted' = 'intact';
          let newest: ObserverFile<unknown> | null = null;
          // What this build's newest ledger says, once it has written one.
          let written: z.output<typeof ReusableLedgerSchema> | null = null;
          if (directory) {
            if (current) found = await check(directory, 'directory');
            if (found !== 'faulted') {
              try {
                if (current) {
                  const file = await readLedger(directory, ReusableLedgerSchema);
                  if (file.kind === 'value') written = file.value;
                  newest = file;
                } else {
                  newest = await readLedger(directory, RawLedgerSchema);
                }
              } catch (error) {
                reuseFaults.push(error);
                found = 'faulted';
              }
            }
            for (const part of LAUNCH_PARTS) {
              if (!current || found !== 'intact') break;
              found = await check(join(directory, part.name), part.kind);
            }
          }
          // After the parts, the request decides too: an absent request leaves
          // nothing to reuse, and an unreadable one is reported with the open.
          let requestPresent = false;
          if (current && found === 'intact' && directory) {
            try { requestPresent = (await readRequest(files, join(directory, 'request.json'))).kind !== 'absent'; }
            catch (error) { reuseFaults.push(error); }
          }
          // The newest ledger allows reuse only while it is the placeholder, or
          // this launch's record of a checked state parseCheckedState accepts.
          const checked = written ? parseCheckedState(written) : null;
          const checkedOkay = checked?.kind === 'valid' && !checked.checkedUnknown;
          const ledgerReusable = newest?.kind === 'placeholder' ||
            (written !== null && manifest !== null && written.launchId === manifest.launchId && checkedOkay);
          const intact = current && found === 'intact' && requestPresent && ledgerReusable;
          const composed = (mod: string) => {
            const existing = request.env.CLAUDE_CODE_PLUGIN_DIRS?.split(delimiter)
              .filter(path => path && !path.startsWith(parent + sep));
            return { ...request, env: { ...request.env,
              CLAUDE_CODE_PLUGIN_DIRS: [...(existing ?? []), mod].join(delimiter) } };
          };
          if (directory && manifest && intact) {
            // The newest launch still loads the same Mod, so Claude gets its
            // folder again and Paseo sees an unchanged launch. Only the
            // preparation is republished.
            const preparedOver = written?.generation ?? null;
            const keepPrevious = newest?.kind === 'placeholder' || newest?.kind === 'absent';
            // The preparation time is durable so a restarted plugin reads a
            // placeholder ledger the same way (see placeholderReason).
            await writes.replace(join(parent, 'current.json'), JSON.stringify({
              launchId: manifest.launchId, build: observerAsset.version, preparedAt: now(),
              ...(keepPrevious && manifest.previous ? { previous: manifest.previous } : {}), preparedOver }));
            return { launchId: manifest.launchId, request: composed(join(directory, 'mod')) };
          }
          // What the newest launch remembers: a launch that never wrote did
          // not run, so its own `previous` is carried forward; one that wrote,
          // or that could not be read, is the launch this one is opened over.
          const previous = !manifest ? undefined
            : newest && (newest.kind === 'placeholder' || newest.kind === 'absent')
              ? manifest.previous
              : { launchId: manifest.launchId, build: manifest.build };
          const launchId = randomUUID();
          // Pruning keeps this launch while its preparation is in flight, even
          // before the manifest names it.
          openingLaunches.add(launchId);
          try {
            const launch = join(parent, launchId), mod = join(launch, 'mod');
            await files.mkdir(join(mod, '.claude-plugin'), { recursive: true, mode: 0o700 });
            await files.mkdir(join(mod, 'hooks'), { recursive: true, mode: 0o700 });
            const configuration = { launchId, ledger: join(launch, 'ledger.json'), request: join(launch, 'request.json'), receipts };
            await files.writeFile(configuration.ledger, '{}', { mode: 0o600, flag: 'wx' });
            await files.writeFile(configuration.request, '{}', { mode: 0o600, flag: 'wx' });
            await files.writeFile(join(mod, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'paseo-auto-compact-observer', version: '1.0.0',
              description: 'Observe conversation activity and compaction for Paseo Auto Compact' }), { mode: 0o600 });
            await files.writeFile(join(mod, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.mjs'] }), { mode: 0o600 });
            await files.writeFile(join(mod, 'hooks', 'register.mjs'), observerAsset.source + '\nexport function register(on) { registerObserver(on, ' +
              JSON.stringify(configuration) + '); }\n', { mode: 0o600 });
            await writes.replace(join(parent, 'current.json'), JSON.stringify({
              launchId, build: observerAsset.version, preparedAt: now(),
              ...(previous ? { previous } : {}), preparedOver: null }));
            return { launchId, request: composed(mod) };
          } finally {
            openingLaunches.delete(launchId);
          }
        });
        // Still the newest open as the entry ends: it authorizes the launch it
        // reused or published, and this instance's earlier failure no longer
        // applies. Otherwise a newer open, queued behind this entry, decides.
        if (isNewest(agentId)) {
          launchesStartedHere.set(agentId, prepared.launchId);
          setupFailed.delete(agentId);
          return { kind: 'opened' as const, request: prepared.request, reuseFaults };
        }
        return { kind: 'superseded' as const, request, reuseFaults, failed: false as const };
      } catch (error) {
        // The plugin's own stop refuses the work; it is not this session's
        // observer failing to set up.
        if (error instanceof Stopped) return { kind: 'stopped' as const, reuseFaults };
        if (isNewest(agentId)) {
          setupFailed.add(agentId);
          return { kind: 'failed' as const, error, reuseFaults };
        }
        // The newer open decides what is recorded; this entry hands back only
        // its own failure, with the request as it was.
        return { kind: 'superseded' as const, request, reuseFaults, failed: true as const, error };
      }
    });
  }
  return {
    read: (agentId: string) => readAs(agentId, readingOf),
    removeReceipt: receiptFiles.remove,
    sweepReceipts: receiptFiles.sweep,
    // The open begins synchronously, before the open hook's first await, so a
    // delayed send cannot reach a launch an open in progress may replace. What
    // it gives ends this open, by how its host config read went.
    beginInteractiveOpen(request: PluginSessionOpenRequest) {
      const { agentId } = request;
      const open = Symbol();
      const isNewest = (agentId: string) => newestOpen.get(agentId) === open;
      newestOpen.set(agentId, open);
      launchesStartedHere.delete(agentId);
      return {
        // The open's host config could not be read: only the newest open records
        // the failure, since a newer one decides the session that follows.
        configUnavailable(): void {
          const { agentId } = request;
          if (isNewest(agentId)) setupFailed.add(agentId);
        },
        prepare: (eligible: boolean) => prepareSession(request, eligible, isNewest),
      };
    },
    // Each conversation's launches other than its active one, removed once
    // closed or a day idle; rejects with every folder it could not read or
    // remove, once every conversation has been tried.
    async pruneLaunches(): Promise<void> {
      const parents = await files.readdir(base, { withFileTypes: true }).catch((error: unknown) => {
        if (missing(error)) return [];
        throw error;
      });
      await waitAll(parents.map(async entry => {
        if (!/^[a-f0-9]{64}$/.test(entry.name)) return;
        const parent = join(base, entry.name);
        const failures: unknown[] = [];
        try {
          // Never traverse a linked agent directory.
          let info: Awaited<ReturnType<Files['lstat']>>;
          try { info = await files.lstat(parent); }
          catch (error) {
            if (missing(error)) return;
            throw error;
          }
          if (!info.isDirectory() || info.isSymbolicLink()) return;
          // Not knowing the active launch would risk removing it.
          const manifest = await readManifest(files, parent);
          const active = manifest?.launchId ?? null;
          // The launch the newest one was opened over stays until the newest one
          // has written. Its ledger is read only when the manifest names one.
          let previous: string | null = null;
          let unprotected: { launchId: string; newest: string } | null = null;
          if (manifest?.previous) {
            try {
              const newest = await readLedger(join(parent, manifest.launchId), RawLedgerSchema);
              // A written newest ledger, in whatever format, means the newer
              // launch has run and no longer needs the older one kept.
              if (newest.kind === 'value')
                unprotected = { launchId: manifest.previous.launchId, newest: manifest.launchId };
              else previous = manifest.previous.launchId;
            } catch (error) {
              // Not knowing whether the newest launch ran keeps it.
              failures.push(error);
              previous = manifest.previous.launchId;
            }
          }
          for (const launch of await files.readdir(parent, { withFileTypes: true })) {
            if (!launch.isDirectory() || launch.name === RECEIPTS_DIRECTORY || launch.name === active ||
                launch.name === previous || openingLaunches.has(launch.name)) continue;
            const directory = join(parent, launch.name);
            const decision = await dueForRemoval(directory);
            failures.push(...decision.failures);
            if (!decision.due) continue;
            // A launch published or prepared since the enumeration is active now.
            try {
              const current = await readManifest(files, parent);
              if (current) {
                if (current.launchId === launch.name) continue;
                // Keep the launch the newest one was opened over, unless it was
                // found outlived under that same newest launch above.
                if (current.previous?.launchId === launch.name &&
                    !(unprotected?.launchId === launch.name && unprotected.newest === current.launchId)) continue;
              }
            } catch (error) { failures.push(error); continue; }
            if (openingLaunches.has(launch.name)) continue;
            try { await files.rm(directory, { recursive: true, force: true }); }
            catch (error) { failures.push(error); continue; }
            // Only a launch that is gone stops being this instance's to forget;
            // the intake forgets it too, so a late read reports nothing.
            requests.forgetAt(directory);
            options.intake.forget(launch.name);
          }
        } catch (error) { failures.push(error); }
        if (failures.length)
          throw failureOf(failures.map(failure => new SubjectFailure(`observer folder ${entry.name}`, failure)));
      }));
    },
    // In memory, so it never fails: whether this instance started that launch.
    startedHere: (agentId: string, launchId: string) => launchesStartedHere.get(agentId) === launchId,
    // The observation already holds what reading the observer found, so this
    // reads nothing: a fault is reported, never thrown.
    readiness(agent: Observation, dueAt?: number): Blocked | null {
      const current = agent.observer;
      if (observerFaulted(current)) return OBSERVER_FAULT;
      if (current?.kind === 'torn')
        return { reason: 'observer_unreadable', detail: 'Claude observer status unavailable; retrying' };
      if (current?.kind === 'placeholder') return placeholderReason(current.preparedAt, agent);
      const at = now();
      if (current?.kind !== 'live' || current.facts.session !== agent.sessionId)
        return { reason: 'observer_missing', detail: 'Claude observer unavailable; start a new conversation session' };
      if (current.facts.working) return { reason: 'claude_working', detail: 'Claude is still working' };
      return cacheBlock(current.facts.cache, at, dueAt);
    },
    prepare: requests.prepare,
    receipt: requests.receipt,
    result: requests.result,
    recoverPrepared: requests.recoverPrepared,
    release: requests.release,
  };
}
