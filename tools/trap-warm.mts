// Warm-up for tools/trap-primitives.mjs (REQ-LED-08, D-SLC-07, D-SLC-08, D-SLC-09). Tooling, not core.
//
// Node uses a few trapped primitives on its own account, the first time a program needs a feature: it compiles one
// WebAssembly module to strip TypeScript types, and another for the HTTP parser behind `fetch`, and `fetch` asks
// `node:crypto` for its list of hash names. The trap has no exemption for any caller, so it makes Node do each of those
// once, here, before it replaces anything. No program code has run at that point. This file is itself TypeScript, so
// that importing it is the first of the two.
//
// The operating system may hand the throwaway server a port that `fetch` refuses to connect to (REQ-PAD-04). This file
// keeps no list of such ports and imports nothing from `packages/`: no file under `packages/` may be evaluated before the
// trap is installed (D-SLC-09), because whatever such a module captured at evaluation would be the untrapped primitive,
// and the program would later receive that same module instance. Any failure of the one `fetch` is treated as a refused
// port: the server is closed and bound again, up to MAX_REBINDS times, instead of ending the program before its first line.
//
// Two environment variables exist for tests only:
//   CHITPAD_TRAP_WARM_FIRST_PORT  the port to try first instead of port 0, so that a test can force a refused first port;
//   CHITPAD_TRAP_WARM_NOTE        a file that every port bound here is appended to, one line each, so that a test can see
//                                 the first bind and the bind after it.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** How many times the warm-up binds again after a failed `fetch` before it gives up. */
const MAX_REBINDS = 50;

function newServer(): Server {
  return createServer((request, response) => {
    request.resume();
    request.on('end', () => response.end('ok'));
  });
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise<number>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', fail);
      done((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise<void>((done) => server.close(() => done()));
}

/**
 * Starts a throwaway HTTP server on 127.0.0.1, makes one `fetch` POST to it, and closes it again. When the bind or the
 * `fetch` fails for any reason, the server is closed and the whole attempt is made again on a port the operating system picks.
 */
export async function warm(): Promise<void> {
  const forced = Number(process.env.CHITPAD_TRAP_WARM_FIRST_PORT ?? '0');
  const note = process.env.CHITPAD_TRAP_WARM_NOTE;
  for (let attempt = 0; ; attempt++) {
    const server = newServer();
    try {
      const port = await listen(server, attempt === 0 ? forced : 0);
      if (note !== undefined && note !== '') appendFileSync(note, `${port}\n`);
      const reply = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: new Uint8Array(1) });
      await reply.text();
      return;
    } catch (error) {
      if (attempt >= MAX_REBINDS) throw new Error(`trap warm-up: ${MAX_REBINDS + 1} attempts failed, the last with: ${String(error)}`);
    } finally {
      await closeServer(server);
    }
  }
}
