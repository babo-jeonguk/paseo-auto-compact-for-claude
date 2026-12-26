// Whether a socket's error says that the other end refused the connection or
// went away. The same loss can surface under different codes: a reset that is
// usually ECONNRESET was EPIPE in a macOS run. So a caller with this question
// asks it here instead of listing codes.
const PEER_GONE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

export const peerGone = error => PEER_GONE.has(error.code);
