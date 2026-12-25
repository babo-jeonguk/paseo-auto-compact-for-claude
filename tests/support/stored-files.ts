// Typed reads of the files the plugin stores, for unit tests. Each parses with
// the product's own schema or parser, so a test never handles an untyped value
// and a file the product could not read fails where it is read. A product
// parse drops what it does not read, so a test that pins the whole shape a
// writer wrote reads the file once through a `…File` reader, which answers
// both the parse and the record as written.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LegacyStateSchema, StateSchema } from "../../server/state/store";
import { LedgerSchema, ManifestSchema } from "../../server/observer/observer-ledger";
import { parseObserverRequest, type ParsedObserverRequest } from "../../shared/observer";
import { isRecord } from "../../shared/records";

const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

// The state file at `path`, in the current format.
export const readState = async (path: string) => StateSchema.parse(await json(path));
// The state file at `path` as an earlier release wrote it, without operations.
export const readLegacyState = async (path: string) => LegacyStateSchema.parse(await json(path));
// The launch manifest (`current.json`) of a conversation's observer folder.
export const readManifest = async (parent: string) => (await manifestFile(parent)).parsed;
// The record a file holds as written; the product's parse has already accepted it.
const writtenRecord = (written: unknown, path: string) => {
  assert.ok(isRecord(written), `${path} holds a record`);
  return written;
};
// The launch manifest read once: as the product reads it, and as written.
export async function manifestFile(parent: string) {
  const path = join(parent, "current.json");
  const written = await json(path);
  return { parsed: ManifestSchema.parse(written), written: writtenRecord(written, path) };
}
// A launch's ledger, from its folder or from the text the Mod wrote.
export const parseLedger = (text: string) => LedgerSchema.parse(JSON.parse(text));
export const readLedger = async (launch: string) => parseLedger(await readFile(join(launch, "ledger.json"), "utf8"));

type RequestKind = ParsedObserverRequest["kind"];
// A request's text as the Mod reads it. Given `kind`, the read fails unless the
// request is of that kind, and answers it narrowed to that kind.
export function parseRequest(text: string, what: string): ParsedObserverRequest;
export function parseRequest<K extends RequestKind>(text: string, what: string, kind: K): Extract<ParsedObserverRequest, { kind: K }>;
export function parseRequest(text: string, what: string, kind?: RequestKind) {
  const parsed = parseObserverRequest(text);
  if (kind !== undefined) assert.equal(parsed.kind, kind, what);
  return parsed;
}
// A launch's request file as the Mod reads it, narrowed to `kind` when given.
export async function readRequest(launch: string): Promise<ParsedObserverRequest>;
export async function readRequest<K extends RequestKind>(launch: string, kind: K): Promise<Extract<ParsedObserverRequest, { kind: K }>>;
export async function readRequest(launch: string, kind?: RequestKind) {
  return (await requestFile(launch, kind)).parsed;
}
// A launch's request file read once: as the Mod reads it (narrowed to `kind`
// when given), and as written.
export async function requestFile(launch: string, kind?: RequestKind) {
  const path = join(launch, "request.json");
  const text = await readFile(path, "utf8");
  const parsed = kind === undefined ? parseRequest(text, path) : parseRequest(text, path, kind);
  return { parsed, written: writtenRecord(JSON.parse(text), path) };
}
