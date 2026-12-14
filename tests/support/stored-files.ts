// Typed reads of the files the plugin stores, for unit tests. Each parses with
// the product's own schema or parser, so a test never handles an untyped value
// and a file the product could not read fails where it is read.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LegacyStateSchema, StateSchema } from "../../server/store";
import { LedgerSchema, ManifestSchema } from "../../server/observer";
import { parseObserverRequest, type ParsedObserverRequest } from "../../shared/observer";

const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

// The state file at `path`, in the current format.
export const readState = async (path: string) => StateSchema.parse(await json(path));
// The state file at `path` as an earlier release wrote it, without operations.
export const readLegacyState = async (path: string) => LegacyStateSchema.parse(await json(path));
// The launch manifest (`current.json`) of a conversation's observer folder.
export const readManifest = async (parent: string) => ManifestSchema.parse(await json(join(parent, "current.json")));
// A launch's ledger, from its folder or from the text the Mod wrote.
export const parseLedger = (text: string) => LedgerSchema.parse(JSON.parse(text));
export const readLedger = async (launch: string) => parseLedger(await readFile(join(launch, "ledger.json"), "utf8"));

type RequestKind = ParsedObserverRequest["kind"];
// A launch's request file as the Mod reads it. Given `kind`, the read fails
// unless the request is of that kind, and answers it narrowed to that kind.
export async function readRequest(launch: string): Promise<ParsedObserverRequest>;
export async function readRequest<K extends RequestKind>(launch: string, kind: K): Promise<Extract<ParsedObserverRequest, { kind: K }>>;
export async function readRequest(launch: string, kind?: RequestKind) {
  const parsed = parseObserverRequest(await readFile(join(launch, "request.json"), "utf8"));
  if (kind !== undefined) assert.equal(parsed.kind, kind, `the request in ${launch}`);
  return parsed;
}
