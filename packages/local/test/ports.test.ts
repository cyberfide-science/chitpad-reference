// REQ-PAD-04, D-SLC-08: the list of ports fetch refuses, checked against this Node.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { bindUnblocked, FETCH_BLOCKED_PORTS, isFetchBlockedPort } from '../src/index.ts';

/** A name RFC 6761 reserves: it never resolves, so a request to it can never connect to anything (D-SLC-10). */
const PROBE_HOST = 'chitpad-probe.invalid';

/**
 * What `fetch` says about `port` when asked of the reserved host: 'bad port' (refused before any lookup), 'unresolved' (the
 * name did not resolve, which proves the port was not refused and that no connection was made: ENOTFOUND, or EAI_AGAIN on
 * a machine without a resolver), or the error text of anything else.
 */
async function askReservedHost(port: number): Promise<string> {
  try {
    const response = await fetch(`http://${PROBE_HOST}:${port}/`, { signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    return 'answered';
  } catch (e) {
    const cause = (e as { cause?: { message?: string; code?: string } }).cause;
    if (cause?.message === 'bad port') return 'bad port';
    if (cause?.code === 'ENOTFOUND' || cause?.code === 'EAI_AGAIN') return 'unresolved';
    return `${cause?.code ?? ''} ${cause?.message ?? (e as Error).message}`;
  }
}

/** True when fetch rejects a port of 127.0.0.1 as a bad port; the connected direction asks only ports this test has a server on. */
async function refusedAsBadPortLoopback(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) });
    await response.body?.cancel();
    return false;
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause;
    return (cause?.message ?? (e as Error).message) === 'bad port';
  }
}

test('The blocked list matches this Node: every listed port is refused as a bad port', async () => {
  assert.equal(FETCH_BLOCKED_PORTS.size, 82);
  const unrefused: [number, string][] = [];
  for (const port of FETCH_BLOCKED_PORTS) {
    const said = await askReservedHost(port);
    if (said !== 'bad port') unrefused.push([port, said]);
  }
  assert.deepEqual(unrefused, []);
});

/** Starts an HTTP server on 127.0.0.1 at `port` (0: the operating system picks); null when the port cannot be bound. */
async function startServer(port: number): Promise<{ server: Server; port: number } | null> {
  const server = createServer((request, response) => {
    request.resume();
    response.end('ok');
  });
  const bound = await new Promise<number | null>((done) => {
    server.once('error', () => done(null));
    server.listen(port, '127.0.0.1', () => done((server.address() as AddressInfo).port));
  });
  return bound === null ? null : { server, port: bound };
}

test('The blocked list matches this Node: ports not on the list, each with a server this test started, are not refused as a bad port', async () => {
  // A test cannot show that the list is complete. It can show that nothing is listed that fetch accepts: ports the
  // operating system hands out, and the neighbours of every listed port from 1024 up, each with a server of its own.
  const started: { server: Server; port: number }[] = [];
  try {
    for (let i = 0; i < 6; i++) {
      const s = await startServer(0);
      if (s === null) continue;
      if (isFetchBlockedPort(s.port) || started.some((o) => o.port === s.port)) await new Promise<void>((done) => s.server.close(() => done()));
      else started.push(s);
    }
    for (const listed of FETCH_BLOCKED_PORTS) {
      if (listed < 1024) continue;
      for (const near of [listed - 1, listed + 1]) {
        if (isFetchBlockedPort(near) || started.some((o) => o.port === near)) continue;
        const s = await startServer(near);
        if (s !== null) started.push(s);
      }
    }
    assert.ok(started.length >= 3, `at least three unlisted ports have a server: ${started.length}`);
    const refused: number[] = [];
    for (const { port } of started) {
      assert.equal(isFetchBlockedPort(port), false, `port ${port} is not on the list`);
      if (await refusedAsBadPortLoopback(port)) refused.push(port);
    }
    assert.deepEqual(refused, []);
    // And the servers really answer, so that "not refused" is not the same as "nothing there".
    for (const { port } of started) assert.equal(await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) })).text(), 'ok', `port ${port}`);
  } finally {
    await Promise.all(started.map(({ server }) => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done())))));
  }
});

/** The cause code of the refusing dispatcher: seen on a request only when `fetch` handed it to the dispatcher (D-SLC-11). */
const PROBE_CODE = 'CHITPAD_PROBE';

/**
 * A dispatcher that fails every request it is handed at once, with its own cause code, and makes no name lookup and no
 * connection (D-SLC-11). It is a plain object: `fetch` calls `dispatch(options, handler)` and the handler's `onResponseError`.
 */
const refusingDispatcher = {
  dispatch(_options: unknown, handler: { onResponseError?: (controller: unknown, error: Error) => void; onError?: (error: Error) => void }): boolean {
    const error = Object.assign(new Error('chitpad probe: refused by the test dispatcher'), { code: PROBE_CODE });
    if (handler.onResponseError !== undefined) handler.onResponseError({}, error);
    else handler.onError?.(error);
    return true;
  },
};

/** What `fetch` says about `port` through the refusing dispatcher: 'bad port', the cause code of the dispatcher, or other error text. */
async function askThroughRefuser(port: number): Promise<string> {
  try {
    // The test's plain object stands in for undici's Dispatcher, which has many methods that fetch does not call here.
    const init: RequestInit = { dispatcher: refusingDispatcher as unknown as RequestInit['dispatcher'] };
    await fetch(`http://${PROBE_HOST}:${port}/`, init);
    return 'answered';
  } catch (e) {
    const cause = (e as { cause?: { message?: string; code?: string } }).cause;
    if (cause?.message === 'bad port') return 'bad port';
    if (cause?.code === PROBE_CODE) return PROBE_CODE;
    return `${cause?.code ?? ''} ${cause?.message ?? (e as Error).message}`;
  }
}

test('The blocked list matches this Node: every port 1 to 65535 asked through a refusing dispatcher, the listed ones as a bad port and the others as CHITPAD_PROBE', { timeout: 40_000 }, async () => {
  // Limit 40 s: the scan took 2.8 to 19.5 s inside the full `npm test` on a shared 32-processor machine (8 unloaded and loaded runs, D-SLC-13 lane); 40 s is twice the slowest.
  // fetch makes its bad-port check before it hands a request to a dispatcher, so asking every port of a dispatcher that fails
  // at once shows which ports fetch refuses, with no name lookup and no connection (D-SLC-11). Guard 1: the listed ports are
  // asked too, and each must come back as a bad port (a Node that moved the check behind the dispatcher gives CHITPAD_PROBE
  // and fails here). Guard 2: every other port must come back as CHITPAD_PROBE and nothing else (a Node that ignored the
  // dispatcher option would give ENOTFOUND and fail here; the host is reserved, so nothing is connected to even then).
  const wrong: [number, string][] = [];
  let next = 1;
  async function worker(): Promise<void> {
    while (next <= 65535) {
      const port = next++;
      const said = await askThroughRefuser(port);
      if (said !== (isFetchBlockedPort(port) ? 'bad port' : PROBE_CODE)) wrong.push([port, said]);
    }
  }
  await Promise.all(Array.from({ length: 256 }, worker));
  // Only the first few are shown: a Node that answers every port wrongly would otherwise ask the assertion to print 65535 pairs.
  assert.deepEqual(wrong.sort((a, b) => a[0] - b[0]).slice(0, 20), [], `${wrong.length} ports were answered otherwise than the spec says`);
});

test('isFetchBlockedPort is membership of the list', () => {
  for (const port of [6000, 10080, 1, 6697]) assert.equal(isFetchBlockedPort(port), true, String(port));
  for (const port of [0, 2, 80, 8080, 6001, 10079, 65535]) assert.equal(isFetchBlockedPort(port), false, String(port));
});

test('bindUnblocked: a free port is returned at once, and a blocked one named outright is refused before any bind', async () => {
  let binds = 0;
  assert.equal(await bindUnblocked(0, async () => (binds++, 40000), async () => undefined), 40000);
  assert.equal(binds, 1);
  await assert.rejects(bindUnblocked(6000, async () => (binds++, 6000), async () => undefined), /fetch refuses/);
  assert.equal(binds, 1, 'nothing was bound');
});

test('bindUnblocked: with port 0 it binds again while the port handed out is blocked, releasing each', async () => {
  const handed = [6000, 6665, 10080, 40001];
  let released = 0;
  const port = await bindUnblocked(0, async () => handed.shift() as number, async () => void released++);
  assert.equal(port, 40001);
  assert.equal(released, 3);
});

test('bindUnblocked: gives up after 50 re-binds', async () => {
  let binds = 0;
  await assert.rejects(bindUnblocked(0, async () => (binds++, 6000), async () => undefined));
  assert.equal(binds, 51);
});
