import type { PluginHookEvents } from "@getpaseo/plugin/server";
import type { GatewayTimelineEvent, GatewayTimelinePage, TimelineItem } from "./host";

type End = PluginHookEvents["agent.turn.after"];
// The command's turn in the recent history, and whether that history shows its
// completed compaction.
type CommandPin = Readonly<{ turnId: string; boundary: boolean }>;
// What is proved now. `epoch` counts the live views lost so far, so two equal
// epochs mean no view was lost between them. `failed` outlives a lost view.
type Reading = Readonly<{ epoch: number; turnId: string | null; boundary: boolean; failed: boolean }>;
type CommandView = {
  // Every live event since subscribing; `armed` once the command may be sent.
  timeline(event: GatewayTimelineEvent["event"], armed: boolean): void;
  // A turn's end since the command may be sent: whether it is known as the command's.
  ended(event: Pick<End, "turnId" | "outcome">): boolean;
  // The recent history that was read, with the epoch from just before its read.
  // False when a view was lost meanwhile: the history then describes neither
  // the current boundary nor the current session. A failed read is no history.
  acceptHistory(epochAtStart: number, command: CommandPin | null): boolean;
  // A new value each time: one read before an await can be out of date after it.
  read(): Reading;
};

// The completed manual compaction of the /compact command's own turn.
const commandBoundary = (item: TimelineItem, turnId: string | null | undefined, commandTurn: string | null) =>
  item.type === "compaction" && item.status === "completed" && item.trigger === "manual" &&
  commandTurn !== null && turnId === commandTurn;
// What the recent history proves about the /compact sent with message ID `id`.
// History is evidence only when that caller-known ID pins the command's turn;
// bounded history can miss old work, so a missing command (null) is never proof
// of non-delivery. Other input around the command proves nothing either way:
// Paseo 0.16.2 and later deliver a steered message after the compaction, and
// any input that did stop it shows as Claude's failure or the turn's outcome.
export function pinnedCommand(entries: Readonly<GatewayTimelinePage["entries"]>, id: string): CommandPin | null {
  const turnId = entries.find(entry => entry.item.type === "user_message" && entry.item.clientMessageId === id)?.turnId ?? null;
  if (turnId === null) return null;
  return { turnId, boundary: entries.some(entry => commandBoundary(entry.item, entry.turnId, turnId)) };
}
// A reconnect (`subscription_restored`) may miss history, a `replacement`
// invalidates the previous epoch, a `rewind` retires entries, and an `error`
// releases the subscription and is also handed to the run. Refetch history to
// establish fresh proof.
const LOST_VIEW = new Set(["subscription_restored", "replacement", "rewind", "error"]);

export function createCommandView(id: string): CommandView {
  // Lost live views since subscribing. After one, the live command turn and
  // boundary prove nothing on their own; `pinned` holds what history read
  // since the last loss shows, and is cleared by every new loss.
  let epoch = 0;
  let pinned: CommandPin | null = null;
  let turnId: string | null = null;
  let boundary = false;
  // Attributing a turn lets a failure settle the attempt even if a later
  // timeline loss revokes its boundary. The two events can arrive in either order.
  const commandTurns = new Set<string>();
  const failedTurns = new Set<string>();
  return {
    timeline(event, armed) {
      if (LOST_VIEW.has(event.type)) { epoch++; pinned = null; }
      // A view can be lost at any time; only what follows the send is the command's.
      if (!armed) return;
      if (event.type !== "timeline" || !event.item) return;
      // Only the command's own message pins its turn; other input is not evidence.
      if (event.item.type === "user_message" && event.item.clientMessageId === id) {
        turnId = event.turnId ?? null;
        if (turnId) commandTurns.add(turnId);
      }
      if (commandBoundary(event.item, event.turnId, turnId)) boundary = true;
    },
    ended(event) {
      if (!event.turnId) return false;
      if (event.outcome.kind !== "completed") failedTurns.add(event.turnId);
      return commandTurns.has(event.turnId);
    },
    acceptHistory(epochAtStart, command) {
      // The request ID identifies its turn even in history superseded during the read.
      if (command) commandTurns.add(command.turnId);
      // Only current history describes the active boundary and session.
      if (epoch !== epochAtStart) return false;
      pinned = command;
      return true;
    },
    read() {
      const failed = Array.from(commandTurns).some(turn => failedTurns.has(turn));
      return epoch ? { epoch, turnId: pinned?.turnId ?? null, boundary: !!pinned?.boundary, failed }
        : { epoch, turnId, boundary, failed };
    },
  };
}
