// What the desktop run keeps, for its report, of the app's window and profile
// at each launch, so a cold start can be compared with a reload in the same
// profile. It only looks: nothing here clicks, waits for the app, or writes.
// Names, counts and states are kept, never the app's text, a path or stored data.
import { constants } from 'node:fs';
import { access, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

// The app's own messages about loading a plugin (Paseo 0.23's web client). A
// plugin's bundle comes over the daemon connection, not as a request of the
// page, so these are what the window says of it.
const SIGNALS = [
  ['bundle-cache-load-failed', /^Failed to load plugin client bundles/],
  ['bundle-cache-persist-failed', /^Failed to persist plugin client bundles/],
  ['plugin-evaluate-failed', /^\[Plugins\] Failed to evaluate /],
  ['plugin-uncaught-error', /^\[Plugins\] Uncaught error in /],
  ['plugin-surface-failed', /^\[Plugins\] Surface render failed/],
  ['plugin-catalog-failed', /^\[Plugins\] Failed to load catalog /],
  ['approval-load-failed', /^\[Plugins\] Failed to load client execution approvals/],
  ['approval-save-failed', /^\[Plugins\] Failed to save client execution approvals/],
];
// More kinds than a launch reports; past it, only the number left out is kept.
const MAX_RECORDS = 60;

// The names and codes the report may hold. The app can put anything in an
// error, its name included, so every other one is `other`.
const ERROR_NAMES = ['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'AggregateError', 'AbortError',
  'NetworkError', 'NotFoundError', 'InvalidStateError', 'QuotaExceededError', 'SecurityError', 'TimeoutError', 'UnknownError',
  'TargetClosedError', 'TimedOut', 'CommandFailed', 'NoDaemon', 'NoServerInfo'];
const FILE_CODES = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'EIO'];
const RESOURCES = ['document', 'script', 'stylesheet', 'image', 'font', 'fetch', 'xhr', 'websocket'];
const NETWORK_ERRORS = ['net::ERR_FAILED', 'net::ERR_ABORTED', 'net::ERR_TIMED_OUT', 'net::ERR_FILE_NOT_FOUND', 'net::ERR_ACCESS_DENIED',
  'net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED', 'net::ERR_TUNNEL_CONNECTION_FAILED',
  'net::ERR_PROXY_CONNECTION_FAILED', 'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_INTERNET_DISCONNECTED'];
const oneOf = (known, value) => (known.includes(value) ? value : 'other');
// Why a look failed.
export const unread = error => `unread: ${FILE_CODES.includes(error?.code) ? error.code : oneOf(ERROR_NAMES, error?.name)}`;
// Whether two IDs are the same one, which only two that are there can be.
export const sameId = (one, other) => (one && other ? one === other : 'unknown');

// The errors and warnings of each launch's window, counted by kind with the
// times of the first and the last, to set beside that launch's app log.
// `attach(page, launch)` listens to a window until the function it gives is called.
export function rendererEvidence({ clock }) {
  const records = [];
  function note(launch, kind, what) {
    const at = new Date(clock.wallNow()).toISOString();
    const known = records.find(record => record.launch === launch && record.kind === kind && record.what === what);
    if (known) Object.assign(known, { count: known.count + 1, last: at });
    else if (records.length < MAX_RECORDS) records.push({ launch, kind, what, count: 1, first: at, last: at });
    else evidence.omitted++;
  }
  const evidence = {
    records, omitted: 0,
    attach(page, launch) {
      const listeners = {
        console(message) {
          const type = message.type();
          if (type !== 'error' && type !== 'warning') return;
          note(launch, `console ${type}`, SIGNALS.find(([, text]) => text.test(message.text()))?.[0] ?? 'other');
        },
        pageerror(error) { note(launch, 'page error', oneOf(ERROR_NAMES, error?.name)); },
        requestfailed(request) {
          note(launch, 'request failed',
            `${oneOf(RESOURCES, request.resourceType())} ${oneOf(NETWORK_ERRORS, request.failure()?.errorText)}`);
        },
      };
      for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);
      return () => { for (const [event, listener] of Object.entries(listeners)) page.off(event, listener); };
    },
  };
  return evidence;
}

// Where the app's web client keeps the answers to its plugin approvals.
const APPROVALS_KEY = '@paseo:plugin-execution-approvals';

const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// What the client stored for this plugin on this host: an approval holds for
// the bundle it names, by the start of its hash.
export function approvalDecision(raw, serverId, pluginId) {
  if (raw === null) return 'nothing stored';
  if (typeof raw !== 'string') return 'malformed';
  let stored;
  try { stored = JSON.parse(raw); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return 'malformed';
  }
  if (!isRecord(stored)) return 'malformed';
  if (!Object.hasOwn(stored, serverId)) return 'none';
  const answers = stored[serverId];
  if (!isRecord(answers)) return 'malformed';
  if (!Object.hasOwn(answers, pluginId)) return 'none';
  const answer = answers[pluginId];
  if (answer === 'approved' || answer === 'declined') return answer;
  const hash = isRecord(answer) && answer.decision === 'approved' ? answer.clientBundleHash : null;
  return typeof hash === 'string' && /^[0-9a-f]{12,}$/.test(hash) ? `approved for ${hash.slice(0, 12)}` : 'malformed';
}

const look = async (read) => { try { return await read(); } catch (error) { return unread(error); } };

// Whether the app's route (`/h/<server>/workspace/<workspace>`) is this
// workspace's on this host; 'unknown' where it names no workspace.
function workspaceOpen(url, serverId, workspaceId) {
  const segments = /^\/h\/([^/]+)\/workspace\/([^/]+)$/.exec(URL.parse(url)?.pathname ?? '')?.slice(1);
  if (!segments) return 'unknown';
  let server, workspace;
  try { [server, workspace] = segments.map(decodeURIComponent); } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return 'unknown';
  }
  // The app writes an ID that is not safe in a URL as base64url.
  return server === serverId && [workspaceId, `b64_${Buffer.from(workspaceId).toString('base64url')}`].includes(workspace);
}

// The window as it is now: whether the conversation's workspace is the open
// one, the stored approval, and each of `controls` (a locator by name) as
// absent, hidden or visible.
export async function windowState(page, { workspaceId, serverId, pluginId, controls }) {
  const state = {
    workspaceOpen: await look(() => workspaceOpen(page.url(), serverId, workspaceId)),
    approval: await look(async () =>
      approvalDecision(await page.evaluate(key => window.localStorage.getItem(key), APPROVALS_KEY), serverId, pluginId)),
  };
  for (const [name, control] of Object.entries(controls)) {
    state[name] = await look(async () => {
      if (await control.count() === 0) return 'absent';
      return await control.first().isVisible() ? 'visible' : 'hidden';
    });
  }
  return state;
}

// The files some process holds a POSIX lock on, by inode; null where the
// system does not list them. An inode names a file only within its own file
// system, so a match is a lead rather than proof.
async function lockedInodes() {
  if (process.platform !== 'linux') return null;
  const locks = await readFile('/proc/locks', 'utf8');
  return new Set([...locks.matchAll(/ [0-9a-f]+:[0-9a-f]+:(\d+) /g)].map(([, inode]) => Number(inode)));
}

async function writable(path) {
  try { await access(path, constants.W_OK); } catch (error) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    return false;
  }
  return true;
}

// The app's two databases in its profile folder: whether each is there, is this
// user's and can be written, and how many LOCK files it has and are held. Only
// the folder's own absence says it is not there.
export async function profileState(userData, { heldInodes = lockedInodes, inodeOf = async path => (await stat(path)).ino } = {}) {
  // The LOCK files' inodes; one the app removed since it was listed is not counted.
  async function lockInodes(path) {
    const inodes = [];
    for (const name of await readdir(path, { recursive: true })) {
      if (!/(?:^|[\\/])LOCK$/.test(name)) continue;
      try { inodes.push(await inodeOf(join(path, name))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return inodes;
  }
  async function folderState(path) {
    let folder;
    try { folder = await stat(path); } catch (error) {
      return { present: error.code === 'ENOENT' ? false : unread(error) };
    }
    const inodes = await look(() => lockInodes(path));
    const listed = Array.isArray(inodes);
    return { present: true, owned: process.getuid ? folder.uid === process.getuid() : null, writable: await look(() => writable(path)),
      locks: listed ? inodes.length : inodes,
      held: listed ? await look(async () => {
        const held = await heldInodes();
        return held && inodes.filter(inode => held.has(inode)).length;
      }) : inodes };
  }
  return { indexedDb: await folderState(join(userData, 'IndexedDB')), localStorage: await folderState(join(userData, 'Local Storage')) };
}
