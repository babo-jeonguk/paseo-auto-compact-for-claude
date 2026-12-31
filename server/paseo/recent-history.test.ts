import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryCursorInvalid, readRecentHistory, type RecentHistory } from "./recent-history";
import type { GatewayTimelineOptions, GatewayTimelinePage } from "./host";
import { pinnedCommand } from "./command-view";
import { historyPage, type TestPage } from "../../tests/support/plugin-host";
import { anInstanceOf, sameAs } from "../../tests/support/same";

type Entry = GatewayTimelinePage["entries"][number];
const SESSION = { persistence: { sessionId: "native-a" } };
const message = (seq: number): Entry => ({ turnId: `turn-${seq}`, item: { type: "assistant_message" } });
const command: Entry = { turnId: "own", item: { type: "user_message", clientMessageId: "operation" } };
const boundary = (turnId: string): Entry => ({ turnId, item: { type: "compaction", status: "completed", trigger: "manual" } });
const rows = (count: number) => Array.from({ length: count }, (_, seq) => message(seq));

// A conversation whose host puts at most `perPage` entries on a page. A change
// to `more` before a page is read shows on that page, as one the host made.
function conversation(entries: Entry[], perPage: number) {
  const reads: GatewayTimelineOptions[] = [];
  const more: TestPage = { entries: [], agent: SESSION, retirements: [] };
  let beforePage: (page: number) => void = () => {};
  const refetch = async (options: GatewayTimelineOptions) => {
    reads.push(options);
    beforePage(reads.length);
    const end = options.cursor?.seq ?? entries.length;
    const start = Math.max(0, end - Math.min(perPage, options.limit ?? Infinity));
    return historyPage({ window: { maxSeq: entries.length }, startCursor: { epoch: more.epoch ?? "epoch", seq: start }, hasOlder: start > 0,
      ...more, entries: entries.slice(start, end) });
  };
  return { reads, more, refetch, onPage(change: typeof beforePage) { beforePage = change; } };
}
const all = () => false;

test("a command and its boundary on different short pages are found together, and no older page is read", async () => {
  const entries = [...rows(4), command, message(5), boundary("someone-else"), message(7), message(8), boundary("own"), message(10)];
  const f = conversation(entries, 4);
  const found = (history: RecentHistory) => !!pinnedCommand(history.entries, "operation")?.boundary;
  const history = await readRecentHistory(f.refetch, found);
  assert.ok(history && found(history));
  assert.equal(f.reads.length, 2);
  const whole = await readRecentHistory(conversation(entries, 4).refetch, all);
  assert.deepEqual(whole?.entries, entries, "three pages in the conversation's order");
  const other = conversation(entries.filter(entry => entry !== entries[9]), 4);
  assert.equal(pinnedCommand((await readRecentHistory(other.refetch, found))?.entries ?? [], "operation")?.boundary, false,
    "another turn's boundary is not the command's");
});

test("only the latest 200 entries are read, also from a host that sends more", async () => {
  const entries = [command, ...rows(200)];
  for (const perPage of [30, 200]) {
    const history = await readRecentHistory(conversation(entries, perPage).refetch, all);
    assert.deepEqual(history?.entries, entries.slice(1), `${perPage} a page`);
  }
  const oversized = await readRecentHistory(async () => historyPage({ entries, hasOlder: true }), all);
  assert.deepEqual(oversized?.entries, entries.slice(1));
  let page = 0;
  const newest = Array.from({ length: 10 }, (_, seq) => message(1000 + seq));
  const later = await readRecentHistory(async () => historyPage({ window: { maxSeq: 1 }, hasOlder: true,
    startCursor: { epoch: "epoch", seq: 500 - page }, entries: page++ === 0 ? newest : entries }), all);
  assert.deepEqual(later?.entries, [...entries.slice(11), ...newest]);
});

for (const [change, apply] of [
  ["a rewind", (more: TestPage) => { more.window = { maxSeq: 12 }; more.retirements = [{ seq: 12, retireFromSeq: 3 }]; }],
  ["a new entry", (more: TestPage) => { more.window = { maxSeq: 12 }; }],
  ["a new epoch", (more: TestPage) => { more.epoch = "epoch-2"; }],
  ["another Claude session under the same numbers", (more: TestPage) => { more.agent = { persistence: { sessionId: "native-b" } }; }],
  ["a page that no longer names the session", (more: TestPage) => { more.agent = null; }],
  ["a page from the newest entry instead of the cursor", (more: TestPage) => { more.reset = true; }],
] as const) {
  test(`${change} between two pages makes them no proof`, async () => {
    const f = conversation(rows(11), 4);
    f.onPage(page => { if (page === 2) apply(f.more); });
    // The conversation is read again from its newest entry as it now is.
    const settled = await readRecentHistory(f.refetch, all);
    if (change.startsWith("a page from")) assert.equal(settled, null);
    else assert.equal(settled?.entries.length, 11);
    assert.ok(f.reads[2], "it is read a third time");
    assert.equal(f.reads[2].cursor, undefined, "from its newest entry");
  });
}

test("a conversation that keeps moving is read twice and proves nothing", async () => {
  const f = conversation(rows(11), 4);
  f.onPage(page => { f.more.window = { maxSeq: 11 + page }; });
  assert.equal(await readRecentHistory(f.refetch, all), null);
  assert.equal(f.reads.length, 4);
});

test("retirements that differ between the pages of one snapshot are each page's own", async () => {
  const f = conversation(rows(11), 4);
  f.onPage(page => { f.more.retirements = [{ seq: page, retireFromSeq: page }]; });
  const history = await readRecentHistory(f.refetch, all);
  assert.deepEqual([history?.entries.length, history?.rewinds], [11, true]);
});

test("a page without a cursor to its older entries fails the read instead of proving they are missing", async () => {
  for (const [name, startCursor] of [["missing", null], ["of another epoch", { epoch: "other", seq: 1 }],
    ["that stands still", { epoch: "epoch", seq: 7 }]] as const) {
    let pages = 0;
    await assert.rejects(readRecentHistory(async () => { pages++; return historyPage({ entries: rows(4), hasOlder: true, startCursor }); },
      all), sameAs(anInstanceOf(HistoryCursorInvalid)), name);
    assert.equal(pages, name === "that stands still" ? 2 : 1, name);
  }
});

test("a failed later page fails the read", async () => {
  const failure = new Error("page failed");
  const f = conversation(rows(11), 4);
  f.onPage(page => { if (page === 2) throw failure; });
  await assert.rejects(readRecentHistory(f.refetch, all), error => error === failure);
});
