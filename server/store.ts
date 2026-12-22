import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import { JobSchema, missing, StoredOperationSchema, type State, type StateStore } from "./model";
import { finishedState } from "../shared/rpc";
import type { DurableWrites } from "./durable";
import type { Files } from "./files";
import type { Reporter } from "./report";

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
  if ((value as { operations?: unknown })?.operations !== undefined) return StateSchema.parse(value);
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

// The state file. Its write alone establishes whether a save landed: it
// completes when the file holds the state, rejects with StateWriteUnknown when
// that cannot be told, and with the write's own failure when it does not.
// `published` runs once, as soon as the file is known to hold the state.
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
      let before: State | null = null;
      let committed = false;
      // The rename can land and then a later step (removing the temporary file)
      // fail: the cache changes as soon as the file does.
      const commit = () => {
        before = cached;
        epoch++;
        cached = clone;
        committed = true;
      };
      try {
        await inner.write(clone, commit);
      } catch (error) {
        if (!committed) {
          // Nobody knows whether the file changed; the next read tells.
          cached = null;
          epoch++;
          throw error;
        }
        // The file already holds the new state; only the cleanup failed.
        reporter.report("state", error);
      }
      // A write that ended well has landed, whether or not it said so.
      if (!committed) commit();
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
      await writes.run(async () => {
        await files.mkdir(dirname(path), { recursive: true });
        await writes.replace(path, JSON.stringify(state, null, 2) + "\n", published);
      });
      return { kind: "saved" };
    },
  };
}
