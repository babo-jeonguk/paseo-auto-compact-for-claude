import { createGroup } from "../../server/group";
import { createDurableWrites, type DurableWrites } from "../../server/durable";
import { systemFiles, type FileReader, type Files } from "../../server/files";

// The files a test gives the code under test: `base` (the real file system
// unless a test wraps it), with every call recorded by name in `calls` and
// counted as in flight from the call until it settles, a call on a file it
// opened included. The caller gets the call's own value or rejection, and a
// call that throws at once still throws.
//
// `settled()` resolves at a point where no recorded call is in flight and the
// code continuing after each call that ended has had an event-loop turn, which
// may start another call, waited on in turn; when nothing was recorded since it
// last resolved, it resolves at once. `busy()` says whether it would wait.
// Callers that settle at the same time share one wait. The test clock waits on
// it before it moves time, so the disk work the code under test started has
// ended by the time a timer runs. A hold the test controls
// belongs outside these files (a wrapper that holds, then calls them), so a
// move never waits on a step only the test can release.
export type RecordedFiles = { files: Files; calls: readonly string[]; busy(): boolean; settled(): Promise<void> };

export function recordedFiles(base: Files = systemFiles): RecordedFiles {
  const group = createGroup();
  const calls: string[] = [];
  // Advances as a recorded call starts and as one settles; `seen` is its value
  // when `settled()` last looked, so a call that started and ended within the
  // turn it waited is still seen.
  let activity = 0;
  let seen = 0;
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  function record<T>(name: string, call: () => Promise<T>): Promise<T> {
    calls.push(name);
    activity++;
    const work = call();
    return group.track((async () => {
      try { return await work; } finally { activity++; }
    })());
  }
  const reader = (file: FileReader): FileReader => ({
    stat: () => record("stat", () => file.stat()),
    read: (buffer, offset, length, position) => record("read", () => file.read(buffer, offset, length, position)),
    close: () => record("close", () => file.close()),
  });
  const files: Files = new Proxy(base, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key === "open")
        return (path: string, flags: "r") => record("open", () => target.open(path, flags)).then(reader);
      return (...args: unknown[]) => record(String(key), (): Promise<unknown> => {
        const result: unknown = Reflect.apply(value, target, args);
        return Promise.resolve(result);
      });
    },
  });
  // One settle at a time, shared by every caller, and busy while it runs: a
  // caller that came in during its turn would otherwise read `seen` as clean
  // before the code after a call that ended had its turn.
  let settling: Promise<void> | null = null;
  const busy = () => settling !== null || group.busy() || activity !== seen;
  async function settle() {
    try {
      while (group.busy() || activity !== seen) {
        await group.idle();
        seen = activity;
        await turn();
      }
    } finally {
      settling = null;
    }
  }
  return {
    files,
    calls,
    busy,
    settled() {
      if (settling) return settling;
      if (!busy()) return Promise.resolve();
      settling = settle();
      return settling;
    },
  };
}

// The files a component reads through and the durable writes built on the same
// files, as the plugin's entry pairs them: a test that moves a test clock gives
// `diskOf(clock.files)`, one that never moves fake time may give
// `diskOf(systemFiles)`.
export const diskOf = (files: Files): { files: Files; writes: DurableWrites } => ({ files, writes: createDurableWrites(files) });
