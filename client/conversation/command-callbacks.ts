import type { CommandResult, CompactResult } from "../../shared/rpc";
import { accessDenied, hostDisconnected } from "../../shared/host";
import type { Denied } from "../common/access";
import type { ClientReport } from "../common/report";
import { afterCommand, commandFailureText, commandNotice, compactCompletionNotice, compactOutcomeNotice, compactReasonText,
  compactReplyOutcome, type SessionStatus } from "./session-state";

// The host's own rejection of an RPC call, kept as its cause so the one error
// path can tell it from this client's own failure and report what the host said.
class HostRejection extends Error {
  override readonly name = "HostRejection";
  constructor(cause: unknown) {
    super("The host rejected the call", { cause });
  }
}

export const refused = (error: unknown): boolean => error instanceof HostRejection && accessDenied(error.cause);

// Only the host's call is inside this: its rejection becomes a HostRejection,
// while anything else that fails in the mutation stays this client's own.
export async function hostCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new HostRejection(error);
  }
}

// What the controls tell the user about their requests: the host's toast.
export interface Notices {
  show(message: string, options?: { variant?: "success" }): void;
  error(message: string): void;
}

type Cached = SessionStatus | Denied | undefined;
export type CommandAnswer =
  | Readonly<{ kind: "toggle" | "skip" | "undo-skip"; result: CommandResult; started: Cached }>
  | Readonly<{ kind: "compact" } & CompactResult>;

// What the controls of one registration do once a command of theirs has ended,
// which can be after they are gone. `setStatus` changes the registration's own
// cached status and `notices` ends with the registration.
export function createCommandCallbacks({ setStatus, notices, report, setConfirmRevision, setCompactOperationId }: {
  setStatus: (change: (cached: Cached) => Cached) => void;
  notices: Notices;
  report: ClientReport;
  setConfirmRevision: (revision: null) => void;
  setCompactOperationId: (id: string | null) => void;
}) {
  return {
    succeeded(answer: CommandAnswer) {
      if (answer.kind === "compact") {
        setConfirmRevision(null);
        const outcome = compactReplyOutcome(answer);
        if (outcome.status === "running") {
          setCompactOperationId(answer.operationId);
          notices.show("Compaction requested");
          return;
        }
        setCompactOperationId(null);
        const notice = compactOutcomeNotice(outcome) ?? { variant: "error", message: compactReasonText(undefined) };
        if (notice.variant === "success") notices.show(notice.message, { variant: "success" });
        else notices.error(notice.message);
        return;
      }
      // The server's row, changed or refused alike: the component builds none.
      setStatus(cached => afterCommand(cached, answer.started, answer.result.row));
      const notice = commandNotice(answer.kind, answer.result);
      if (!notice) return;
      if (notice.variant === "success") notices.show(notice.message);
      else notices.error(notice.message);
    },
    failed(error: unknown, kind: CommandAnswer["kind"]) {
      const host = error instanceof HostRejection ? error.cause : null;
      if (!(host !== null && hostDisconnected(host))) report("conversation controls", host ?? error);
      if (refused(error)) notices.error(commandFailureText(kind, true));
      else if (kind === "compact") notices.show("Request status unconfirmed. Checking compaction status.");
      else notices.error(commandFailureText(kind));
    },
    // The compaction `awaited` was followed to its end.
    completed(operation: Parameters<typeof compactCompletionNotice>[0], awaited: string | null) {
      const notice = compactCompletionNotice(operation, awaited);
      if (!notice) return;
      setCompactOperationId(null);
      if (notice.variant === "success") notices.show(notice.message, { variant: "success" });
      else notices.error(notice.message);
    },
  };
}
