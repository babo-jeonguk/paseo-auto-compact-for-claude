import { OBSERVER_FAULT, observerFaulted, type Observation } from '../state/model';
import type { Blocked } from '../../shared/rpc';
import type { DurableWrites } from '../runtime/durable';
import type { Files } from '../runtime/files';
import type { ModFaultIntake } from './mod-faults';
import { dataLayout } from '../state/data-layout';
import { createLaunches } from './launches';
import { createNativeRequests } from './native-requests';
import { cacheBlock, createObserverLedger, placeholderReason, readingOf, type RawRead } from './observer-ledger';
import { createReceiptFiles } from './receipt-files';

const keepRaw = (read: RawRead): RawRead => read;
// What Claude is doing in each conversation, and the native request sent to it.
// Reading, launches and requests each have their module; this one joins them.
// `intake` takes every ledger's diagnostics (design 2.4, 2.5).
export function createObserver(options: { home: string; now: () => number; files: Files; writes: DurableWrites;
  intake: ModFaultIntake }) {
  const base = dataLayout(options.home).observers;
  const now = options.now;
  const files = options.files;
  const writes = options.writes;
  const ledger = createObserverLedger({ base, now, files, intake: options.intake });
  const receiptFiles = createReceiptFiles({ files, observers: base, conversationDirectory: ledger.agentDirectory });
  const launches = createLaunches({ base, now, files, writes, ledger, receiptFiles });
  const readAs = <T>(agentId: string, finish: (read: RawRead) => T) =>
    ledger.readAs(agentId, finish, launches.hasSetupFailed);
  const requests = createNativeRequests({ base, now, files, writes, ledger, receiptFiles,
    readRaw: agentId => readAs(agentId, keepRaw) });
  return {
    read: (agentId: string) => readAs(agentId, readingOf),
    removeReceipt: receiptFiles.remove,
    sweepReceipts: receiptFiles.sweep,
    beginInteractiveOpen: launches.beginInteractiveOpen,
    pruneLaunches: () => launches.pruneLaunches((directory, launchId) => {
      // Only a launch that is gone stops being this instance's to forget;
      // the intake forgets it too, so a late read reports nothing.
      requests.forgetAt(directory);
      options.intake.forget(launchId);
    }),
    startedHere: launches.startedHere,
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
