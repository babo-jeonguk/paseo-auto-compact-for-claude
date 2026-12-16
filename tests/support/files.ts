import { changes } from "./changes";
import { gate, type Gate } from "./gate";
import type { CleanupScope } from "./scope";
import { systemFiles, type Files } from "../../server/files";

// The files the code under test is given, `base` (the real file system unless
// a test passes the test clock's recorded files), with steps a test can hold.
// A hold comes before the call reaches `base`, so recorded files never count a
// held step as disk work in flight. `holdWrite(target)` holds the next write of a temporary
// file for `target` before it starts, so its publication has not been issued
// yet; `holdRename(target)` holds the next rename onto `target` once it has
// been called, as a rename the OS has not finished, and `landed()` says whether
// the real rename has, a state no file operation waits on: `until(done)` waits
// for it as changes() does.
// Each hold is used once and is held through the test's cleanup scope, which
// settles it if the test ends first; holds on different targets are
// independent, so a test can hold several files at the same time.
export function heldFiles(scope: CleanupScope, base: Files = systemFiles) {
  const writes = new Map<string, Gate>();
  const renames = new Map<string, { held: Gate; landed: boolean }>();
  const signal = changes();
  const files: Files = {
    ...base,
    writeFile: async (path, data, options) => {
      // A hold names a path; a write to anything else is never held.
      const write = typeof path === "string" ? [...writes].find(([target]) => path.startsWith(target + ".")) : undefined;
      if (write !== undefined) {
        const [target, held] = write;
        writes.delete(target);
        await held.pass();
      }
      return base.writeFile(path, data, options);
    },
    rename: async (from, to) => {
      const hold = renames.get(String(to));
      if (hold) {
        renames.delete(String(to));
        await hold.held.pass();
        try { return await base.rename(from, to); } finally { hold.landed = true; signal.changed(); }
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
    holdRename(target: string) {
      const hold = { held: gate(scope), landed: false };
      renames.set(target, hold);
      return { ...hold.held, landed: () => hold.landed };
    },
  };
}
