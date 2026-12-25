import { z } from 'zod';
import type { Files } from '../runtime/files';
import { ObserverFileFault, missing } from '../state/model';
import { OBSERVER_FILE_MAX_BYTES, parseObserverRequest, type ParsedObserverRequest } from '../../shared/observer';
import { isRecord } from '../../shared/records';

// What reading one of the observer's files found. `placeholder` and `torn` are
// states normal operation produces; everything else that goes wrong is thrown
// with the cause that explains it.
export type ObserverFile<T> =
  | { kind: 'absent' }
  | { kind: 'placeholder'; modifiedAt: number }
  | { kind: 'torn'; modifiedAt: number }
  | { kind: 'value'; value: T; modifiedAt: number };
type ObserverText = { kind: 'absent' } | { kind: 'text'; text: string; modifiedAt: number };
// The reader under every observer file: it applies the link, regular-file and
// size rules and wraps read faults, so each file type adds only its own format.
export async function readObserverText(files: Files, path: string): Promise<ObserverText> {
  const unreadable = (cause: unknown, modifiedAt?: number) =>
    new ObserverFileFault("Claude observer file could not be read", path, { cause, modifiedAt });
  let info: Awaited<ReturnType<Files["lstat"]>>;
  try { info = await files.lstat(path); }
  catch (error) {
    if (missing(error)) return { kind: 'absent' };
    throw unreadable(error);
  }
  // From here the file's time is known, and every fault carries it.
  const modifiedAt = info.mtimeMs;
  // Nothing in normal operation makes a link or an oversized file of ours.
  if (!info.isFile() || info.isSymbolicLink())
    throw new ObserverFileFault("Claude observer file is not a regular file", path, { code: "not_a_file", modifiedAt });
  if (info.size > OBSERVER_FILE_MAX_BYTES)
    throw new ObserverFileFault(`Claude observer file is over ${OBSERVER_FILE_MAX_BYTES} bytes`, path,
      { code: "over_size_limit", modifiedAt });
  let text: string;
  try { text = await files.readFile(path, 'utf8'); }
  catch (error) {
    if (missing(error)) return { kind: 'absent' };
    throw unreadable(error, modifiedAt);
  }
  return { kind: 'text', text, modifiedAt };
}
// The one reader of the observer's JSON files. A fault keeps its cause so
// nothing treats a permission error, a schema drift or a defect as "not written
// yet", and names the file it concerns. `onValue` runs on any non-empty record
// before the schema check, so a ledger's diagnostics are decoded even when its
// core fails this release's schema.
export async function readObserverFile<S extends z.ZodType>(files: Files, path: string, schema: S,
  { inPlace, placeholder, onValue }: { inPlace: boolean; placeholder: boolean;
    onValue?: (value: Record<string, unknown>) => void }): Promise<ObserverFile<z.output<S>>> {
  const file = await readObserverText(files, path);
  if (file.kind === 'absent') return { kind: 'absent' };
  const { text, modifiedAt } = file;
  const unreadable = (cause: unknown) =>
    new ObserverFileFault("Claude observer file could not be read", path, { cause, modifiedAt });
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (error) {
    // A file the Mod rewrites in place can be caught mid-write; the others are
    // replaced whole, so a parse error there is a real fault.
    if (inPlace && error instanceof SyntaxError) return { kind: 'torn', modifiedAt };
    throw unreadable(error);
  }
  if (isRecord(raw)) {
    if (Object.keys(raw).length > 0) onValue?.(raw);
    else if (placeholder) return { kind: 'placeholder', modifiedAt };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw unreadable(parsed.error);
  return { kind: 'value', value: parsed.data, modifiedAt };
}
// A request as its retirement and recovery paths read it: absent, or one state
// the shared parser understands. A record it cannot read is a fault, thrown by
// readRequest, so no caller rewrites a request this release cannot understand.
type ObserverRequestRead = { kind: 'absent' } | Exclude<ParsedObserverRequest, { kind: 'unreadable' }>;
// A request file as its retirement paths read it, through the shared parser.
// The parser's own `unreadable` becomes the file's fault, with the parser's
// SyntaxError or InvalidObserverRequest as its cause.
export async function readRequest(files: Files, path: string): Promise<ObserverRequestRead> {
  const file = await readObserverText(files, path);
  if (file.kind === 'absent') return { kind: 'absent' };
  const parsed = parseObserverRequest(file.text);
  if (parsed.kind === 'unreadable')
    throw new ObserverFileFault('Claude observer request could not be read', path,
      { cause: parsed.error, modifiedAt: file.modifiedAt });
  return parsed;
}
