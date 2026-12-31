import { host, local, pending, type Pending, type Step } from "../../server/runtime/deadline";
import type { Gateway, Observation } from "../../server/state/model";

// What a fake of the gateway's conversation reads answers with: a plain
// promise, for a test that does not care which part of the read is running, or
// the read with its part.
type Read<T> = Promise<T> | Pending<T>;
export type RefreshFake = (agentId: string) => Read<Observation | null>;
export type ListFake = (observe: (agentId: string, start: () => Read<Observation>) => void) => Promise<void>;
type Recorded = (name: string, fake: (agentId: string) => Promise<Observation | null>) => (agentId: string) => Promise<Observation | null>;

const read = <T>(step: Step, given: Read<T>): Pending<T> => "step" in given ? given : pending(step, given);
// A refresh asks the host first, so a plain promise stands for that part.
export const refreshOf = (record: Recorded, fake: RefreshFake): Gateway["refresh"] => agentId => {
  let made = pending<Observation | null>(host("agent"), Promise.resolve(null));
  const result = record("refresh", id => { made = read(host("agent"), fake(id)); return made.result; })(agentId);
  return { result, step: () => made.step(), endsWhen: over => made.endsWhen(over) };
};
// A listed conversation's read is the observer's alone, since the listing
// already read the host. A plain promise stands for the listing's own part.
export const listOf = (fake: ListFake): Gateway["list"] => observe =>
  pending(host("list"), fake((agentId, start) => observe(agentId, () => read(local("observer"), start()))));
