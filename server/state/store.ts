import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import { JobSchema, missing, StoredOperationSchema, type State, type StateStore } from "./model";
import { finishedState } from "../../shared/rpc";
import type { DurableWrites } from "../runtime/durable";
import type { Files } from "../runtime/files";
import type { Reporter } from "../runtime/report";

// Jobs as v1.0.2 wrote them, plus their operation link. Unknown keys are dropped,
// just as v1.0.2 drops ours.
// The state file is there but cannot be read as state: `path` names it and the
// cause says why. Automation stops rather than replace the policies it holds.
export class StateUnreadable extends Error {
  override readonly name = "StateUnreadable";
  readonly path: string;
  constructor(path: string, cause: unknown) {
    super("Auto Compact state is unreadable; automation stopped", { cause });
    this.path = path;
  }
}

export const LegacyStateSchema = z.object({
  version: z.literal(1),
  disabled: z.array(z.string()),
  jobs: z.array(JobSchema),
});
// Additive: a file without `operations` is v1.0.2's, or rolled back through it.
export const StateSchema = LegacyStateSchema.extend({
  operations: z.array(StoredOperationSchema),
}).superRefine((state, context) => {
  const ids = state.operations.map(operation => operation.id);
  if (new Set(ids).size !== ids.length)
    context.addIssue({ code: "custom", message: "Duplicate operation identities" });
});

function decode(value: unknown): State {
  if ((value as { operations?: unknown })?.operations !== undefined) {
    const state = StateSchema.parse(value);
    // Earlier releases left the unsent work's retry time on work they sent.
    for (const operation of state.operations) {
      if (operation.evidence?.dispatchStartedAt !== undefined) delete operation.nextAttemptAt;
    }
    return state;
  }
  const legacy = LegacyStateSchema.parse(value);
  const operations: State["operations"] = [];
  for (const job of legacy.jobs) {
    if (!["running", "completed", "failed", "unknown"].includes(job.status)) continue;
    // Stable IDs make repeated reads/migration retries deterministic.
    const id = "legacy-" + createHash("sha256").update(JSON.stringify([
      job.agentId, job.revision, job.attemptedAt ?? job.endedAt,
    ])).digest("hex");
    if (job.status === "running") {
      job.status = "unknown";
      job.detail = "Plugin restarted during compaction; no automatic retry";
    }
    operations.push({
      id, agentId: job.agentId, revision: job.revision,
      target: { sessionId: job.sessionId ?? null, activityKey: job.activityKey ?? null },
      kind: "legacy", inputFingerprint: null,
      state: finishedState(job.status as "completed" | "failed" | "unknown"),
      createdAt: job.attemptedAt ?? job.endedAt, updatedAt: job.attemptedAt ?? job.endedAt,
      result: { code: "legacy_outcome", message: job.detail },
    });
    job.operationId = id;
  }
  return StateSchema.parse({ ...legacy, operations });
}

// A save whose rename failed when the file could not be read afterwards: nobody
// knows whether it landed. `errors` holds the write's failure, then the read's.
export class StateWriteUnknown extends AggregateError {
  override readonly name = "StateWriteUnknown";
  readonly path: string;
  constructor(path: string, failures: readonly unknown[]) {
    super(failures, "Auto Compact state may or may not have been saved");
    this.path = path;
  }
}

// What a completed write says: the file holds the state it was given, and what
// failed on the way, if anything did.
export type Saved = { kind: "saved" } | { kind: "saved-with-failure"; error: unknown };

// The state file. Its write alone establishes whether a save landed. It
// completes once that is confirmed, by the rename or, after a rename that
// failed, by the file's bytes. It rejects with StateWriteUnknown when a failed
// rename could not be checked, and with the write's own failure when no rename
// was asked for or the file does not hold the state.
// `published` runs once, when the save is confirmed.
export type StateFile = {
  read(): Promise<State>;
  write(state: State, published?: () => void): Promise<Saved>;
};

export function createCachedStore(
  inner: StateFile,
  reporter: Reporter,
  onSaved?: (before: State | null, after: State) => void
): StateStore {
  let cached: State | null = null;
  // Advances whenever the file may hold something newer than the cache, so an
  // older read cannot refill the cache.
  let epoch = 0;
  // The plugin is the only writer; an external edit to the file is not detected.
  return {
    async read() {
      if (cached) return structuredClone(cached);
      const started = epoch;
      let state: State;
      try {
        state = await inner.read();
      } catch (error) {
        // The failed read invalidates whatever another read cached meanwhile.
        cached = null;
        epoch++;
        throw error;
      }
      // A write that completed meanwhile already stored the newer snapshot.
      if (started === epoch && !cached) cached = structuredClone(state);
      return state;
    },
    async write(state) {
      // The file and the cache get one copy, so a caller that changes its state
      // while the write runs cannot make them differ.
      const clone = structuredClone(state);
      // What the cache held when the write began: a save is announced against
      // that snapshot, even if a read filled the cache while the write ran.
      const before = cached;
      let published = false;
      const commit = () => {
        epoch++;
        cached = clone;
      };
      let result: Saved;
      try {
        // The cache changes once the file's write confirms the save, which can
        // be before the temporary file is removed.
        result = await inner.write(clone, () => {
          published = true;
          commit();
        });
      } catch (error) {
        // Only an unknown outcome may have changed the file; the next read
        // tells. Any other failure left the file as it was.
        if (error instanceof StateWriteUnknown) {
          cached = null;
          epoch++;
        }
        throw error;
      }
      // A write that ended well has landed, whether or not it said so.
      if (!published) commit();
      if (result.kind === "saved-with-failure") reporter.report("state", result.error);
      // Every committed save passes through here, so this is where the state
      // changes are noticed. It runs after the write settled and outside its
      // failure handling, so a listener's error is not taken for a file error.
      // Both snapshots are clones, which later caller mutation cannot change.
      onSaved?.(before, clone);
    },
  };
}

export function createStore(
  path: string,
  { files, writes }: { files: Files; writes: DurableWrites }
): StateFile {
  return {
    async read() {
      try {
        const state = decode(JSON.parse(await files.readFile(path, "utf8")));
        for (const job of state.jobs) {
          if (!job.activityKey && ["scheduled", "blocked", "busy", "disabled"].includes(job.status)) {
            job.status = "expired";
            job.detail = "Reservation predates native observation; waiting for new conversation activity";
          }
        }
        return state;
      } catch (error) {
        if (missing(error))
          return { version: 1, disabled: [], jobs: [], operations: [] };
        // Do not discard disabled policies or processed revisions on corruption.
        throw new StateUnreadable(path, error);
      }
    },
    async write(state: State, published?: () => void) {
      StateSchema.parse(state);
      return await writes.run(async (): Promise<Saved> => {
        const contents = JSON.stringify(state, null, 2) + "\n";
        let wasPublished = false;
        let renameIssued = false;
        try {
          await files.mkdir(dirname(path), { recursive: true });
          await writes.replace(
            path,
            contents,
            () => {
              wasPublished = true;
              published?.();
            },
            () => { renameIssued = true; }
          );
          return { kind: "saved" };
        } catch (error) {
          // Only the temporary file could not be removed.
          if (wasPublished) return { kind: "saved-with-failure", error };
          // Without a rename the file was never touched.
          if (!renameIssued) throw error;
          // A rename can fail although it replaced the file, so the file's bytes
          // tell. Who wrote them does not matter: the plugin is the only writer,
          // and the save asks whether the file holds this state.
          let held: Buffer;
          try {
            held = await writes.run(() => files.readFile(path));
          } catch (readError) {
            // A missing file cannot hold what was written; any other failed read
            // leaves the outcome unknown.
            if (missing(readError)) throw error;
            throw new StateWriteUnknown(path, [error, readError]);
          }
          if (!held.equals(Buffer.from(contents))) throw error;
          published?.();
          return { kind: "saved-with-failure", error };
        }
      });
    },
  };
}
