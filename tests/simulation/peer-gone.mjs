// How a socket reports that the other end refused it or went away. The code
// says which step noticed: the connect (ECONNREFUSED), a read (ECONNRESET) or
// a write (EPIPE). One reset can arrive as either of the last two, so a caller
// asks for the condition and never for one of its codes.
const PEER_GONE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

export const peerGone = error => PEER_GONE.has(error.code);
