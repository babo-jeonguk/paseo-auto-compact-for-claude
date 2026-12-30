import type { GatewayTimelineCursor, GatewayTimelineOptions, GatewayTimelinePage } from "./host";

// How far back evidence is looked for: the conversation's latest entries.
export const HISTORY_ENTRIES = 200;
// A conversation that moves on during a read is read again from its newest
// entry once; the caller's next check comes soon after.
const HISTORY_READS = 2;

// The latest entries as one snapshot of the conversation. `agent` is the
// conversation as its last page named it, and `rewinds` whether the host
// reports rewinds.
export type RecentHistory = Readonly<{
  entries: GatewayTimelinePage["entries"];
  agent: GatewayTimelinePage["agent"];
  rewinds: boolean;
}>;

// A page that says older entries exist without a cursor that leads to them.
export class HistoryCursorInvalid extends Error {
  override readonly name = "HistoryCursorInvalid";
  readonly code = "HISTORY_CURSOR_INVALID";
  constructor(readonly cursor: GatewayTimelineCursor | null) {
    super("Paseo returned a timeline page without a usable cursor to its older entries");
  }
}

// Reads the conversation's latest HISTORY_ENTRIES entries, however few of them
// the host puts on a page, and stops early once `enough`. Null when the pages
// could not be read as one snapshot: that proves nothing, not even that an
// entry is missing. A failed page fails the read.
export async function readRecentHistory(refetch: (options: GatewayTimelineOptions) => Promise<GatewayTimelinePage>,
  enough: (history: RecentHistory) => boolean): Promise<RecentHistory | null> {
  for (let read = 0; read < HISTORY_READS; read++) {
    const history = await readOnce(refetch, enough);
    if (history) return history;
  }
  return null;
}

// A host may answer with more entries than were asked for.
const newest = (entries: GatewayTimelinePage["entries"]) => entries.slice(-HISTORY_ENTRIES);

async function readOnce(refetch: (options: GatewayTimelineOptions) => Promise<GatewayTimelinePage>,
  enough: (history: RecentHistory) => boolean): Promise<RecentHistory | null> {
  const head = await refetch({ limit: HISTORY_ENTRIES });
  const rewinds = Array.isArray(head.retirements);
  const session = head.agent?.persistence?.sessionId;
  let page = head, entries = newest(head.entries);
  let before = Infinity;
  // Each page holds at least one entry, so this many reach the oldest needed.
  for (let pages = 1; pages <= HISTORY_ENTRIES; pages++) {
    const history = { entries, agent: page.agent, rewinds };
    if (enough(history) || entries.length >= HISTORY_ENTRIES || !page.hasOlder) return history;
    const cursor = page.startCursor;
    if (!cursor || cursor.epoch !== head.epoch || !(cursor.seq < before)) throw new HistoryCursorInvalid(cursor);
    before = cursor.seq;
    page = await refetch({ limit: HISTORY_ENTRIES - entries.length, direction: "before", cursor });
    // The host numbers every change, a rewind included, so an unchanged newest
    // number says nothing happened between the pages. A rewind on a host that
    // does not report them changes the epoch instead. The numbers can outlive
    // a Claude session, so the session is compared as well.
    if (page.reset || page.epoch !== head.epoch || page.window.maxSeq !== head.window.maxSeq ||
      page.agent?.persistence?.sessionId !== session) return null;
    entries = newest([...page.entries, ...entries]);
  }
  return null;
}
