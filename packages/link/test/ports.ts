// Test support (not core): a server the operating system put on a port that Node's fetch refuses is unreachable by fetch, so a
// test that binds port 0 and then fetches must bind again. The list is kept once, in @chitpad/local (D-SLC-08).
import { createServer } from 'node:net';
import { FETCH_BLOCKED_PORTS, isFetchBlockedPort } from '../../local/src/ports.ts';

/** The same list, under the name the tests of the other packages use. */
export const FETCH_BAD_PORTS: ReadonlySet<number> = FETCH_BLOCKED_PORTS;

/** Binds with `bind` (which picks a free port and returns it) until the port is one fetch accepts; `release` undoes a bind. */
export async function untilFetchable(bind: () => Promise<number>, release: () => Promise<void>): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const port = await bind();
    if (!isFetchBlockedPort(port) || attempt >= 50) return port;
    await release();
  }
}

/**
 * A port from `FETCH_BLOCKED_PORTS` at or above 1024 that nothing is listening on, for a test that makes a program's first
 * bind land on a refused port (D-SLC-09). Below 1024 the operating system never hands a port out, and 6000 may be held by an
 * X server, so the list is searched for one that can be bound here and now.
 */
export async function freeBlockedPort(): Promise<number> {
  for (const port of [...FETCH_BLOCKED_PORTS].filter((p) => p >= 1024)) {
    const free = await new Promise<boolean>((done) => {
      const probe = createServer();
      probe.once('error', () => done(false));
      probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error('every blocked port of 1024 or more is in use');
}
