import type { createGateway } from "../../server/gateway";
import type { StoredOperation } from "../../server/model";

type Observer = NonNullable<Parameters<typeof createGateway>[0]>["observer"];

// The request an observer prepares: every field the gateway reads from it.
export type Prepared = Awaited<ReturnType<Observer["prepare"]>["ready"]>;

// A host member a fake was not given. The fake names the member, so a test that
// reaches an unexpected part of it fails where it happened.
export class UnexpectedFakeCall extends Error {
  override readonly name = "UnexpectedFakeCall";
  readonly member: string;
  constructor(member: string) {
    super(`The fake was not given ${member}`);
    this.member = member;
  }
}

// A prepared request for a test that cares about some of its fields; the rest
// are a valid preparation of a fresh launch, one the observer's request parser
// reads as prepared: a request that requires the cache names its deadline.
export function preparedRequest(partial: Partial<Prepared> = {}): Prepared {
  return {
    directory: "/unused", id: "operation", preparation: "preparation", launchId: "launch", generation: "generation",
    sessionId: "native-a", revision: 1, preparedAt: 0, expiresAt: 60_000, requireCache: true,
    cacheDeadline: 3_600_000, clockEpoch: 0, status: "prepared", ...partial,
  };
}

// An observer fake for the gateway: the methods a test supplies, and a typed
// failure for every other, so an unexpected read or write fails at the call.
export function observerFake(parts: Partial<Observer> = {}): Observer {
  const missing = (member: string) => () => { throw new UnexpectedFakeCall(member); };
  return {
    read: parts.read ?? missing("read"),
    removeReceipt: parts.removeReceipt ?? missing("removeReceipt"),
    sweepReceipts: parts.sweepReceipts ?? missing("sweepReceipts"),
    prepareSession: parts.prepareSession ?? missing("prepareSession"),
    beginOpen: parts.beginOpen ?? missing("beginOpen"),
    failOpen: parts.failOpen ?? missing("failOpen"),
    pruneLaunches: parts.pruneLaunches ?? missing("pruneLaunches"),
    startedHere: parts.startedHere ?? missing("startedHere"),
    readiness: parts.readiness ?? missing("readiness"),
    prepare: parts.prepare ?? missing("prepare"),
    cancel: parts.cancel ?? missing("cancel"),
    receipt: parts.receipt ?? missing("receipt"),
    result: parts.result ?? missing("result"),
    recoverPrepared: parts.recoverPrepared ?? missing("recoverPrepared"),
    release: parts.release ?? missing("release"),
  };
}

// A stored operation for a test that cares about some of its fields; the rest
// are a finished, unsent manual operation that no read treats as pending.
export function storedOperation(partial: Partial<StoredOperation> = {}): StoredOperation {
  return {
    id: "operation", agentId: "a", revision: "revision", target: { sessionId: null, activityKey: null },
    kind: "manual", state: "unknown", createdAt: 0, updatedAt: 0, result: null, inputFingerprint: null,
    ...partial,
  };
}
