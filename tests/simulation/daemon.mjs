// The daemon processes of every start and the port each one bound. A stub:
// the module is not written yet.
export const DAEMON_POLL_MS = 150;
export class DaemonNotReady extends Error {
  name = 'DaemonNotReady';
}
export class DaemonUnowned extends Error {
  name = 'DaemonUnowned';
}
export const listeningPort = () => {
  throw new Error('not implemented');
};
export const logFiles = {};
export function daemonOwner() {
  throw new Error('not implemented');
}
