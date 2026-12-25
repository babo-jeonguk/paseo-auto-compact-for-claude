import { changes } from "./changes";
import { gate, type Gate } from "./gate";
import type { CleanupScope } from "./scope";
import { systemFiles, type Files } from "../../server/runtime/files";

// The files the code under test is given, `base` (the real file system unless
// a test passes the test clock's recorded files), with steps a test can hold.
// A hold comes before the call reaches `base`, so recorded files never count a
// held step as disk work in flight. `holdWrite(target)` holds the next write of a temporary
// file for `target` before it starts, so its publication has not been issued
// yet; `holdRename(target)` holds the next rename onto `target` once it has
// been called, as a rename the OS has not finished, and `landed()` says whether
// the real rename has succeeded, a state no file operation waits on:
// `until(done)` waits for it as changes() does. `holdRemove(target)` holds the
// next removal of a temporary file for `target`, which a write asks for whether
// or not its rename succeeded, so reaching it says nothing about `target`;
// failing the hold is a removal that failed. `failRename(target, error, landed)`
// makes the next rename onto `target` reject with `error`, after it replaced
// `target` when `landed`, as a file system that lost its answer does, and
// `failRead(target, ...errors)` makes the next reads of `target` reject, one for
// each error.
// Each hold is used once and is held through the test's cleanup scope, which
// settles it if the test ends first; holds on different targets are
// independent, so a test can hold several files at the same time.
export function heldFiles(scope: CleanupScope, base: Files = systemFiles) {
  const writes = new Map<string, Gate>();
  const renames = new Map<string, { held: Gate; landed: boolean }>();
  const removals = new Map<string, Gate>();
  const failures = new Map<string, { error: Error; landed: boolean }>();
  const unreadable = new Map<string, Error[]>();
  const signal = changes();
  // The hold on `path` when it is a temporary file of a held target, used once.
  const take = (holds: Map<string, Gate>, path: unknown) => {
    const found = typeof path === "string" ? [...holds].find(([target]) => path.startsWith(target + ".")) : undefined;
    if (found) holds.delete(found[0]);
    return found?.[1];
  };
  const files: Files = {
    ...base,
    // A proxy keeps readFile's overloads.
    readFile: new Proxy(base.readFile, {
      apply(readFile, _self, args: Parameters<Files["readFile"]>) {
        const error = typeof args[0] === "string" ? unreadable.get(args[0])?.shift() : undefined;
        return error ? Promise.reject(error) : Reflect.apply(readFile, base, args);
      },
    }),
    writeFile: async (path, data, options) => {
      // A hold names a path; a write to anything else is never held.
      await take(writes, path)?.pass();
      return base.writeFile(path, data, options);
    },
    rm: async (path, options) => {
      await take(removals, path)?.pass();
      return base.rm(path, options);
    },
    rename: async (from, to) => {
      const hold = renames.get(String(to));
      if (hold) {
        renames.delete(String(to));
        await hold.held.pass();
        try {
          await base.rename(from, to);
          hold.landed = true;
        } finally { signal.changed(); }
        return;
      }
      const failure = failures.get(String(to));
      if (failure) {
        failures.delete(String(to));
        if (failure.landed) await base.rename(from, to);
        throw failure.error;
      }
      return base.rename(from, to);
    },
  };
  return {
    files,
    until: signal.until,
    holdWrite(target: string) {
      const held = gate(scope);
      writes.set(target, held);
      return held;
    },
    holdRemove(target: string) {
      const held = gate(scope);
      removals.set(target, held);
      return held;
    },
    failRename(target: string, error: Error, landed: boolean) { failures.set(target, { error, landed }); },
    failRead(target: string, ...errors: Error[]) { unreadable.set(target, errors); },
    holdRename(target: string) {
      const hold = { held: gate(scope), landed: false };
      renames.set(target, hold);
      return { ...hold.held, landed: () => hold.landed };
    },
  };
}
