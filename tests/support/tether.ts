import { createServer, type Socket } from "node:net";
import type { CleanupScope } from "./scope";

// A line a test holds to processes it starts but means the scope to fail to
// end: a local server whose port the test passes to `tests/support/child.mjs`
// (`held`, `abandon`, `escape`), whose process given it runs until its
// connection closes. So a process left outside the scope's reach still ends
// with the test, by the test cutting the line rather than signalling a PID
// that could by then belong to another process.
export interface Tether {
  port: number;
  // Closes every connection, which ends each process holding one.
  cut(): void;
}

// Starts the line and registers its release with the scope, which cuts it
// and closes the server, before it listens, so the test cannot end with a
// server nobody closes.
export async function tether(scope: CleanupScope): Promise<Tether> {
  const lines = new Set<Socket>();
  const errors: unknown[] = [];
  const server = createServer(line => {
    lines.add(line);
    line.once("close", () => { lines.delete(line); });
    // A process the test ended or that was killed resets its connection; that
    // ends the line as closing it does. Anything else is the release's to report.
    line.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "ECONNRESET") errors.push(error); });
  });
  const cut = () => { for (const line of lines) line.destroy(); };
  scope.defer(async () => {
    cut();
    if (server.listening)
      await new Promise<void>((resolve, reject) => server.close(error => { if (error) reject(error); else resolve(); }));
    if (errors.length) throw new AggregateError(errors, "the tether's server or its connections failed");
  });
  const port = await new Promise<number>((resolve, reject) => {
    // One listener for the server's whole life: an error before it listens
    // fails the start, and one after is kept for the release, as a line's is,
    // so no error is lost or left unhandled.
    server.on("error", (error: Error) => { if (server.listening) errors.push(error); else reject(error); });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error(`the tether listens on ${String(address)}, not a port`));
      else resolve(address.port);
    });
  });
  return { port, cut };
}
