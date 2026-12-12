// The Node adapter: file stores, the HTTP server, the HTTP pad port and the command line (REQ-WIT-03, REQ-WIT-10).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeMessage, encodeMessage } from '@chitpad/link';
import type { AnyMessage } from '@chitpad/link';
import { acquireLock } from '@chitpad/local';
import { run } from '../src/node/cli.ts';
import { FileEnrollment, FileRecordStore } from '../src/node/files.ts';
import { HttpPadPort } from '../src/node/http-pad.ts';
import { createWitnessServer, listen } from '../src/node/server.ts';
import { FETCH_BAD_PORTS, freeBlockedPort, untilFetchable } from '../../link/test/ports.ts';
import { startFakePadmgr } from './fake-padmgr.ts';
import { Network, seededBytes } from './support.ts';

const OCTET = { 'content-type': 'application/octet-stream' };
/** Binds a witness server to a port fetch accepts. */
const bindFetchable = (server: Server): Promise<number> =>
  untilFetchable(() => listen(server, 0), () => new Promise<void>((done) => server.close(() => done())));

const scratchDirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-witness-'));
  scratchDirs.push(dir);
  return dir;
};

// CANON-0062: the temporary directories do not outlive the run.
test.after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

test('Record store round trip, with keys that are not file-name safe', async () => {
  const store = new FileRecordStore(scratch());
  assert.equal(await store.get('act/alice:1'), null);
  await store.put('act/alice:1', new Uint8Array([1, 2, 3]));
  await store.put('act/alice:1', new Uint8Array([4, 5]));
  assert.deepEqual([...((await store.get('act/alice:1')) as Uint8Array)], [4, 5]);
  assert.equal(await store.get('act/alice:2'), null);
});

test('Enrollment table: a later epoch replaces an earlier one', async () => {
  const dir = scratch();
  const table = new FileEnrollment(dir);
  assert.equal(await table.personOf('alice.w1.1'), null);
  table.enroll('alice', 'alice.w1.1');
  assert.equal(await table.personOf('alice.w1.1'), 'alice');
  assert.equal(await table.linkOf('alice'), 'alice.w1.1');
  table.enroll('alice', 'alice.w1.2');
  assert.equal(await new FileEnrollment(dir).linkOf('alice'), 'alice.w1.2');
  assert.equal(await table.personOf('alice.w1.1'), null);
  assert.equal(await table.personOf('alice.w1.2'), 'alice');
});

test('Server over HTTP with the HTTP pad port: health, a frame, an oversize body; the record file holds the document', async () => {
  const net = new Network(['alice', 'bob'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const server = createWitnessServer({
    witness: 'w1',
    pad: new HttpPadPort(padmgr.dir),
    records: new FileRecordStore(join(dir, 'records')),
    enrollment: net.rig('w1').enrollment,
    now: () => 'now',
    log: () => undefined,
  });
  const port = await bindFetchable(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.deepEqual(await health.json(), { status: 'ok', witness: 'w1' });

    const doc = seededBytes(2000, 77);
    const message: AnyMessage = { name: 'ASSENT', meta: { act_id: 'alice:1', signer: 'alice', counterparty: 'bob' }, doc };
    const { type, body } = encodeMessage(message);
    const sent = await net.pad('alice').send('alice.w1.1', type, false, body);
    assert.ok(sent.ok);
    const response = await fetch(`${base}/v1/frames`, { method: 'POST', body: sent.frame, headers: OCTET });
    assert.equal(response.status, 200);
    const received = await net.pad('alice').receive('alice.w1.1', new Uint8Array(await response.arrayBuffer()));
    assert.ok(received.ok);
    const decoded = decodeMessage(received.type, received.body);
    assert.ok(decoded.ok);
    assert.equal((decoded.message.meta as { status: string }).status, 'RECORDED');

    // The 2,000 document bytes are in a data file, unchanged.
    const found = filesUnder(dir).filter((f) => Buffer.from(readFileSync(f)).includes(Buffer.from(doc)));
    assert.equal(found.length, 1);
    assert.ok(statSync(found[0] as string).size >= 2000);

    // Both outcomes are correct refusals (D-SLC-08): a 413, or a connection the node closed while the sender was still
    // writing. Either way nothing was recorded and the pad manager was not asked.
    const filesBefore = filesUnder(dir).length;
    const padRequestsBefore = padmgr.requests();
    const huge = await fetch(`${base}/v1/frames`, { method: 'POST', body: new Uint8Array(16_777_216 + 17), headers: OCTET }).catch((error: unknown) => error);
    if (huge instanceof Response) {
      assert.equal(huge.status, 413);
      // The node may close the connection after the status line and before the body has arrived: that is the same refusal.
      const refusal = await huge.json().catch((error: unknown) => error);
      if (refusal instanceof TypeError) assert.match(String(refusal.cause), /other side closed|reset|aborted/);
      else assert.equal((refusal as { error: string }).error, 'BODY_TOO_LARGE');
    } else {
      assert.ok(huge instanceof TypeError, `a closed connection is a fetch TypeError, got ${String(huge)}`);
    }
    assert.equal(filesUnder(dir).length, filesBefore, 'nothing was recorded');
    assert.equal(padmgr.requests(), padRequestsBefore, 'no pad request was made');

    // The node closes the connection after an oversized body, and fetch's pool can still hand that dying socket to the next
    // request, which then fails with "other side closed" (the flake of D-SLC-08, reproduced: bytesWritten on the failing
    // socket included the huge body). A fresh connection per request here, so that the check is of the server and not of the pool.
    const statusOf = (path: string): Promise<number> =>
      new Promise((done, fail) => {
        const req = request(`${base}${path}`, { agent: false }, (res) => {
          res.resume();
          res.once('end', () => done(res.statusCode ?? 0));
        });
        req.once('error', fail);
        req.end();
      });
    assert.equal(await statusOf('/nope'), 404);
    assert.equal(await statusOf('/v1/frames'), 405);
  } finally {
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

test('Command line: help, usage errors, enroll', async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) };
  assert.equal(await run(['--help'], io), 0);
  assert.match(out.join(''), /flash/);
  assert.match(out.join(''), /physically destroyed/);
  assert.doesNotMatch(out.join(''), /securely erased/);
  assert.equal(await run([], io), 2);
  assert.equal(await run(['serve', '--data-dir', 'x', '--padmgr-dir', 'y'], io), 2);
  assert.equal(await run(['serve', '--id', 'W1', '--port', '0', '--data-dir', 'x', '--padmgr-dir', 'y'], io), 2);
  assert.equal(await run(['bogus', '--data-dir', 'x', '--padmgr-dir', 'y'], io), 2);
  assert.equal(await run(['serve', '--id', 'w1', '--port', '0', '--data-dir', 'x', '--padmgr', 'http://127.0.0.1:1'], io), 2, 'the URL option is gone');
  assert.match(out.join(''), /--padmgr-dir/);
  assert.doesNotMatch(out.join(''), /--padmgr <url>/);
  assert.equal(await run(['serve', '--host', '0.0.0.0'], io), 2, 'there is no option to bind another address');

  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  try {
    assert.equal(await run(['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', 'alice.w1.1'], io), 0);
    assert.equal(await new FileEnrollment(dir).linkOf('alice'), 'alice.w1.1');
    assert.equal(await run(['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', 'nobody.w1.1'], io), 1);
  } finally {
    await padmgr.close();
  }
});

test('An earlier epoch does not replace a later one', async () => {
  const net = new Network(['alice'], ['w1']);
  net.link('alice', 'w1', 2, false);
  net.link('alice', 'w1', 3, false);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const err: string[] = [];
  const io = { out: () => undefined, err: (t: string) => err.push(t) };
  const enroll = (padDir: string) => run(['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', padDir], io);
  const table = () => new FileEnrollment(dir);
  try {
    assert.equal(await enroll('alice.w1.2'), 0);
    assert.equal(await table().linkOf('alice'), 'alice.w1.2');
    // The same link again changes nothing and exits 0 (the pad manager answers 200 the second time).
    assert.equal(await enroll('alice.w1.2'), 0);
    assert.equal(await table().linkOf('alice'), 'alice.w1.2');
    // A higher epoch replaces it; the earlier link is then unknown.
    assert.equal(await enroll('alice.w1.3'), 0);
    assert.equal(await table().personOf('alice.w1.2'), null);
    // A lower epoch is refused and the table is unchanged.
    err.length = 0;
    assert.equal(await enroll('alice.w1.2'), 1);
    assert.match(err.join(''), /OLDER_EPOCH/);
    assert.equal(await table().linkOf('alice'), 'alice.w1.3');
    assert.equal(await table().personOf('alice.w1.2'), null);
  } finally {
    await padmgr.close();
  }
});

// ---- D-SLC-05, D-SLC-06: the door, the endpoint file, the locks, the file modes ----

const BIN = join(import.meta.dirname, '..', 'src', 'node', 'bin.ts');

function witnessServer(net: Network, padmgrDir: string, dataDir: string, lock?: ReturnType<typeof acquireLock>) {
  return createWitnessServer(
    {
      witness: 'w1',
      pad: new HttpPadPort(padmgrDir),
      records: new FileRecordStore(join(dataDir, 'records')),
      enrollment: net.rig('w1').enrollment,
      now: () => 'now',
      log: () => undefined,
    },
    lock === undefined ? {} : { lock },
  );
}

/** A raw request, so the test controls Host and every other header. */
function raw(port: number, method: string, path: string, headers: Record<string, string>, body?: Uint8Array): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

async function aliceFrame(net: Network, n = 1): Promise<Uint8Array> {
  const { type, body } = encodeMessage({ name: 'HELLO', meta: { n }, doc: new Uint8Array(0) });
  const sent = await net.pad('alice').send('alice.w1.1', type, false, body);
  assert.ok(sent.ok);
  return sent.frame;
}

test('REQ-PAD-08 the witness refuses at the door, before its pad manager is asked', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const server = witnessServer(net, padmgr.dir, scratch());
  const port = await bindFetchable(server);
  const host = `127.0.0.1:${port}`;
  try {
    const frame = await aliceFrame(net);
    const refusals: Array<[string, Record<string, string>, number, string]> = [
      ['Host evil.example', { Host: `evil.example:${port}`, ...OCTET }, 403, 'FORBIDDEN'],
      ['Host localhost', { Host: `localhost:${port}`, ...OCTET }, 403, 'FORBIDDEN'],
      ['Host with another port', { Host: `127.0.0.1:${port + 1}`, ...OCTET }, 403, 'FORBIDDEN'],
      ['Origin http://evil.example', { Host: host, Origin: 'http://evil.example', ...OCTET }, 403, 'FORBIDDEN'],
      ['Origin null', { Host: host, Origin: 'null', ...OCTET }, 403, 'FORBIDDEN'],
      ['Sec-Fetch-Site cross-site', { Host: host, 'Sec-Fetch-Site': 'cross-site', ...OCTET }, 403, 'FORBIDDEN'],
      ['Sec-Fetch-Site same-origin', { Host: host, 'Sec-Fetch-Site': 'same-origin', ...OCTET }, 403, 'FORBIDDEN'],
      ['Content-Type text/plain', { Host: host, 'content-type': 'text/plain' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
      ['Content-Type application/json', { Host: host, 'content-type': 'application/json' }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
      ['no Content-Type', { Host: host }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
    ];
    for (const [name, headers, status, code] of refusals) {
      const res = await raw(port, 'POST', '/v1/frames', headers, frame);
      assert.equal(res.status, status, name);
      assert.equal((JSON.parse(res.text) as { error: string }).error, code, name);
      assert.deepEqual(Object.keys(res.headers).filter((h) => h.startsWith('access-control-')), [], name);
    }
    const health = await raw(port, 'GET', '/health', { Host: `evil.example:${port}` });
    assert.equal(health.status, 403, 'every route is checked');
    const preflight = await raw(port, 'OPTIONS', '/v1/frames', { Host: host, Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' });
    assert.equal(preflight.status, 403);
    assert.deepEqual(Object.keys(preflight.headers).filter((h) => h.startsWith('access-control-')), []);
    assert.equal(padmgr.requests(), 0, 'the pad manager received no request');
    assert.equal(net.pad('w1').rx('alice.w1.1'), 0);
    // Case and padding of the content type do not matter; a plain fetch is admitted.
    assert.equal((await raw(port, 'POST', '/v1/frames', { Host: host, 'content-type': '  Application/Octet-Stream ' }, frame)).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

test('REQ-WIT-03 the request target is parsed once: the door, the lock check and routing see the same path (D-SLC-19)', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const lock = acquireLock(join(dir, 'witness.lock'));
  const server = witnessServer(net, padmgr.dir, dir, lock);
  const port = await bindFetchable(server);
  const host = `127.0.0.1:${port}`;
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    const frame = await aliceFrame(net);
    const code = (text: string): string => (JSON.parse(text) as { error: string }).error;
    for (const target of ['*/v1/frames', '//v1/frames']) {
      const res = await raw(port, 'POST', target, { Host: host, ...OCTET }, frame);
      assert.equal(res.status, 404, target);
      assert.equal(code(res.text), 'NOT_FOUND', target);
    }
    const wrongType = await raw(port, 'POST', '/v1/x/../frames', { Host: host, 'content-type': 'text/plain' }, frame);
    assert.equal(wrongType.status, 415);
    assert.equal(code(wrongType.text), 'UNSUPPORTED_MEDIA_TYPE');
    writeFileSync(join(dir, 'witness.lock'), String(other.pid));
    const locked = await raw(port, 'POST', '/v1/x/../frames', { Host: host, ...OCTET }, frame);
    assert.equal(locked.status, 503);
    assert.equal(code(locked.text), 'WITNESS_LOCKED');
    assert.equal(net.pad('w1').rx('alice.w1.1'), 0, 'the pad manager was not asked');
  } finally {
    other.kill();
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

test('The witness reaches its pad manager through the endpoint file, which it reads for every request', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const server = witnessServer(net, padmgr.dir, scratch());
  const port = await bindFetchable(server);
  const post = async (n: number): Promise<number> =>
    (await fetch(`http://127.0.0.1:${port}/v1/frames`, { method: 'POST', body: await aliceFrame(net, n), headers: OCTET })).status;
  try {
    assert.equal(await post(1), 200);
    const first = padmgr.tokens();
    await padmgr.restart();
    assert.notDeepEqual(padmgr.tokens(), first);
    assert.equal(await post(2), 200, 'a restart on another port with new tokens needs no restart of the witness');
  } finally {
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

test('REQ-PAD-10 the pad port treats a missing endpoint, a missing or wrong reply token and a refused call as no answer', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const frame = await aliceFrame(net);
  const port = new HttpPadPort(padmgr.dir);
  const unavailable = { ok: false, status: 0, code: 'PADMGR_UNAVAILABLE', detail: {} };
  try {
    assert.equal((await port.receive('alice.w1.1', frame)).ok, true);
    const slicesBefore = net.pad('w1').rx('alice.w1.1');
    for (const mode of ['no-reply', 'wrong-reply'] as const) {
      padmgr.mode = mode;
      const sent = await net.pad('alice').send('alice.w1.1', 0x10, false, new Uint8Array(2));
      assert.ok(sent.ok);
      assert.deepEqual(await port.receive('alice.w1.1', sent.frame), unavailable, mode);
      assert.deepEqual(await port.send('alice.w1.1', 0x10, false, new Uint8Array(0)), unavailable, mode);
      assert.deepEqual(await port.register('alice.w1.1'), unavailable, mode);
    }
    padmgr.mode = 'honest';
    assert.ok(net.pad('w1').rx('alice.w1.1') >= slicesBefore, 'the answers were discarded, not acted on');
    // A refusal from the real thing (an error with the reply token) is still an answer.
    const refused = await port.register('nobody.w1.1');
    assert.equal(refused.ok, false);
    assert.equal(refused.ok === false && refused.code, 'INVALID_PAD');
    // No endpoint file: unavailable, and the fake receives nothing.
    const before = padmgr.requests();
    const none = new HttpPadPort(join(scratch(), 'nowhere'));
    assert.deepEqual(await none.receive('alice.w1.1', frame), unavailable);
    writeFileSync(join(padmgr.dir, 'endpoint.json'), '{"format":"chitpad-endpoint/1"}');
    assert.deepEqual(await port.receive('alice.w1.1', frame), unavailable, 'an invalid endpoint file');
    assert.equal(padmgr.requests(), before);
    // A call token the fake does not accept is refused 403 without a reply token: no answer.
    writeFileSync(
      join(padmgr.dir, 'endpoint.json'),
      JSON.stringify({ format: 'chitpad-endpoint/1', party: 'w1', host: '127.0.0.1', port: Number(new URL(padmgr.url()).port), call: '0'.repeat(32), reply: padmgr.tokens().reply }),
    );
    assert.deepEqual(await port.receive('alice.w1.1', frame), unavailable);
    assert.ok(padmgr.refused() >= 1);
  } finally {
    await padmgr.close();
  }
});

interface Spawned {
  child: ChildProcess;
  port: number;
  stderr: () => string;
  exit: Promise<number | null>;
}

const spawned: ChildProcess[] = [];

async function spawnWitness(dataDir: string, padmgrDir: string): Promise<Spawned> {
  for (let attempt = 0; ; attempt++) {
    const node = await spawnWitnessOnce(dataDir, padmgrDir);
    if (!FETCH_BAD_PORTS.has(node.port) || attempt >= 20) return node;
    node.child.kill();
    await node.exit;
  }
}

function spawnWitnessOnce(dataDir: string, padmgrDir: string): Promise<Spawned> {
  const child = spawn(process.execPath, [BIN, 'serve', '--id', 'w1', '--data-dir', dataDir, '--port', '0', '--padmgr-dir', padmgrDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  spawned.push(child);
  let err = '';
  child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
  const exit = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('\n')) resolve({ child, port: (JSON.parse(out.split('\n')[0] as string) as { listening: { port: number } }).listening.port, stderr: () => err, exit });
    });
    void exit.then((code) => reject(new Error(`exited with ${code}: ${err}`)));
  });
}

test.after(() => {
  for (const c of spawned) c.kill();
});

test('REQ-WIT-11 a second witness node on the same data directory exits 3 and the first keeps serving', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  try {
    const first = await spawnWitness(dir, padmgr.dir);
    assert.equal(readFileSync(join(dir, 'witness.lock'), 'utf8'), String(first.child.pid));
    const second = spawn(process.execPath, [BIN, 'serve', '--id', 'w1', '--data-dir', dir, '--port', '0', '--padmgr-dir', padmgr.dir], { stdio: 'ignore' });
    assert.equal(await new Promise<number | null>((done) => second.once('exit', (code) => done(code))), 3);
    assert.equal((await fetch(`http://127.0.0.1:${first.port}/health`)).status, 200);
    first.child.kill();
    await first.exit;
  } finally {
    await padmgr.close();
  }
});

test('REQ-WIT-11 a stale witness.lock does not block a node', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const dead = spawn(process.execPath, ['-e', '0']);
  await new Promise((done) => dead.once('exit', done));
  writeFileSync(join(dir, 'witness.lock'), String(dead.pid));
  try {
    const node = await spawnWitness(dir, padmgr.dir);
    assert.equal(readFileSync(join(dir, 'witness.lock'), 'utf8'), String(node.child.pid));
    node.child.kill();
    await node.exit;
  } finally {
    await padmgr.close();
  }
});

test('REQ-WIT-11 enrollment works while the node runs, one at a time', async () => {
  const net = new Network(['alice', 'bob'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const io = { out: () => undefined, err: () => undefined };
  try {
    const node = await spawnWitness(dir, padmgr.dir);
    const results = await Promise.all(['alice.w1.1', 'bob.w1.1'].map((padDir) => run(['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', padDir], io)));
    for (const code of results) assert.ok(code === 0 || code === 3, String(code));
    assert.ok(results.includes(0));
    const table = new FileEnrollment(dir);
    if (results[0] === 0) assert.equal(await table.linkOf('alice'), 'alice.w1.1');
    if (results[1] === 0) assert.equal(await table.linkOf('bob'), 'bob.w1.1');
    assert.equal(existsSync(join(dir, 'enroll.lock')), false, 'the lock is released when the command ends');
    // witness.lock is untouched by enroll, and the node still serves.
    assert.equal(readFileSync(join(dir, 'witness.lock'), 'utf8'), String(node.child.pid));
    assert.equal((await fetch(`http://127.0.0.1:${node.port}/health`)).status, 200);
    node.child.kill();
    await node.exit;
  } finally {
    await padmgr.close();
  }
});

test('REQ-WIT-11 enroll exits 3 while another enroll holds enroll.lock, and a stale one is taken over', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const err: string[] = [];
  const io = { out: () => undefined, err: (t: string) => err.push(t) };
  const args = ['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', 'alice.w1.1'];
  try {
    const held = acquireLock(join(dir, 'enroll.lock'));
    assert.equal(await run(args, io), 3);
    assert.match(err.join(''), /enroll\.lock is held/);
    assert.equal(await new FileEnrollment(dir).linkOf('alice'), null);
    held.release();
    const dead = spawn(process.execPath, ['-e', '0']);
    await new Promise((done) => dead.once('exit', done));
    writeFileSync(join(dir, 'enroll.lock'), String(dead.pid));
    assert.equal(await run(args, io), 0);
  } finally {
    await padmgr.close();
  }
});

test('REQ-WIT-11 a witness node whose lock was replaced stops recording', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const dir = scratch();
  const lock = acquireLock(join(dir, 'witness.lock'));
  const server = witnessServer(net, padmgr.dir, dir, lock);
  const port = await bindFetchable(server);
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const assent = async (n: number): Promise<Response> => {
    const { type, body } = encodeMessage({ name: 'ASSENT', meta: { act_id: `alice:${n}`, signer: 'alice', counterparty: 'bob' }, doc: new Uint8Array(10) });
    const sent = await net.pad('alice').send('alice.w1.1', type, false, body);
    assert.ok(sent.ok);
    return fetch(`http://127.0.0.1:${port}/v1/frames`, { method: 'POST', body: sent.frame, headers: OCTET });
  };
  try {
    net.rig('w1').enrollment.enroll('bob', 'bob.w1.1');
    assert.equal((await assent(1)).status, 200);
    writeFileSync(join(dir, 'witness.lock'), String(other.pid));
    const refused = await assent(2);
    assert.equal(refused.status, 503);
    assert.equal(((await refused.json()) as { error: string }).error, 'WITNESS_LOCKED');
    assert.equal(await net.rig('w1').records.get('act/alice:2'), null, 'no record was written');
    const rx = net.pad('w1').rx('alice.w1.1');
    // The node does not serve again even if the lock text is put back.
    writeFileSync(join(dir, 'witness.lock'), String(process.pid));
    assert.equal((await assent(3)).status, 503);
    assert.equal(net.pad('w1').rx('alice.w1.1'), rx, 'the pad manager was not asked');
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  } finally {
    other.kill();
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

test('REQ-PAD-09 witness records and the enrollment table are private (POSIX)', { skip: process.platform === 'win32' ? 'file modes exist only on POSIX' : false }, async () => {
  const dir = join(scratch(), 'data');
  const store = new FileRecordStore(join(dir, 'records'));
  await store.put('act/alice:1', new Uint8Array([1]));
  new FileEnrollment(dir).enroll('alice', 'alice.w1.1');
  assert.ok(filesUnder(dir).length >= 2);
  for (const file of filesUnder(dir)) assert.equal(statSync(file).mode & 0o777, 0o600, file);
  for (const sub of [dir, join(dir, 'records'), join(dir, 'records', 'act')]) assert.equal(statSync(sub).mode & 0o077, 0, sub);
});

// ---- D-SLC-07: prove first, the directory refusal, --padmgr-dir resolved once ----

import { chmodSync, mkdirSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { dirname, basename, relative } from 'node:path';

test('REQ-PAD-10 a process on the dead pad manager\'s port receives no request body from the witness', async () => {
  const net = new Network(['alice'], ['w1']);
  const seen: Array<{ method: string; bytes: number }> = [];
  const impostor = createHttpServer((req, res) => {
    let bytes = 0;
    req.on('data', (c: Buffer) => (bytes += c.length));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', bytes });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"links":[]}');
    });
  });
  const impostorPort = await untilFetchable(
    () => new Promise<number>((done) => impostor.listen(0, '127.0.0.1', () => done((impostor.address() as { port: number }).port))),
    () => new Promise<void>((done) => impostor.close(() => done())),
  );
  // The endpoint file of the dead run points at the port the impostor now holds.
  const padmgrDir = scratch();
  writeFileSync(
    join(padmgrDir, 'endpoint.json'),
    JSON.stringify({ format: 'chitpad-endpoint/1', party: 'w1', host: '127.0.0.1', port: impostorPort, call: '1'.repeat(32), reply: '2'.repeat(32) }),
    { mode: 0o600 },
  );
  const server = witnessServer(net, padmgrDir, scratch());
  const port = await bindFetchable(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/frames`, { method: 'POST', body: await aliceFrame(net), headers: OCTET });
    assert.equal(response.status, 503);
    assert.equal(((await response.json()) as { error: string }).error, 'PADMGR_UNAVAILABLE');
    assert.ok(seen.length >= 1, `the impostor on port ${impostorPort} (a port fetch refuses: ${FETCH_BAD_PORTS.has(impostorPort)}) was asked nothing`);
    assert.deepEqual(seen.filter((s) => s.bytes > 0), [], 'no request that carried a body reached the impostor');
    assert.ok(seen.every((s) => s.method === 'GET'));
  } finally {
    server.closeAllConnections();
    server.close();
    impostor.closeAllConnections();
    impostor.close();
  }
});

test('REQ-PAD-10 against the real fake the witness proves first, then sends: GET /v1/links before every body', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const server = witnessServer(net, padmgr.dir, scratch());
  const port = await bindFetchable(server);
  try {
    const before = padmgr.requests();
    const response = await fetch(`http://127.0.0.1:${port}/v1/frames`, { method: 'POST', body: await aliceFrame(net), headers: OCTET });
    assert.equal(response.status, 200);
    // receive and send: each preceded by one proof.
    assert.equal(padmgr.requests() - before, 4);
  } finally {
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

test('--padmgr-dir is resolved to an absolute path once: the port keeps working after the working directory changes', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const frame = await aliceFrame(net);
  const here = process.cwd();
  try {
    const rel = relative(here, padmgr.dir);
    const port = new HttpPadPort(rel);
    process.chdir(dirname(padmgr.dir));
    try {
      assert.equal((await port.receive('alice.w1.1', frame)).ok, true);
    } finally {
      process.chdir(here);
    }
    assert.ok(basename(padmgr.dir).length > 0);
  } finally {
    await padmgr.close();
  }
});

test('REQ-PAD-09 serve and enroll exit 2 on a data directory that group or others can write (POSIX)', { skip: process.platform === 'win32' ? 'file modes exist only on POSIX' : false }, async () => {
  const dir = join(scratch(), 'data');
  mkdirSync(dir, { mode: 0o700 });
  const errors: string[] = [];
  const io = { out: () => undefined, err: (t: string) => errors.push(t) };
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  try {
    for (const mode of [0o770, 0o707, 0o777]) {
      chmodSync(dir, mode);
      assert.equal(await run(['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', 'alice.w1.1'], io), 2, mode.toString(8));
      assert.equal(await run(['serve', '--id', 'w1', '--port', '0', '--data-dir', dir, '--padmgr-dir', padmgr.dir], io), 2, mode.toString(8));
      assert.match(errors.join(''), /writable by group or others/);
      assert.equal(existsSync(join(dir, 'enroll.lock')), false);
      assert.equal(existsSync(join(dir, 'witness.lock')), false);
    }
    chmodSync(dir, 0o700);
    assert.equal(await run(['enroll', '--data-dir', dir, '--padmgr-dir', padmgr.dir, '--pad-dir', 'alice.w1.1'], io), 0, 'a private directory is fine');
  } finally {
    await padmgr.close();
  }
});

// ---- D-SLC-08: a port that fetch refuses is never used ----

test('REQ-WIT-03 serve on a port that fetch refuses is exit 2, with no lock taken and nothing bound', async () => {
  for (const port of ['6000', '10080', '1']) {
    const dir = join(scratch(), 'data');
    const errors: string[] = [];
    const io = { out: () => undefined, err: (t: string) => errors.push(t) };
    assert.equal(await run(['serve', '--id', 'w1', '--port', port, '--data-dir', dir, '--padmgr-dir', scratch()], io), 2, port);
    assert.match(errors.join(''), /fetch refuses/, port);
    assert.equal(existsSync(join(dir, 'witness.lock')), false, port);
  }
});

test('REQ-WIT-03 listen on port 0 undoes a bind that lands on a port fetch refuses and binds again', async () => {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const server = createWitnessServer({
    witness: 'w1',
    pad: new HttpPadPort(padmgr.dir),
    records: new FileRecordStore(join(scratch(), 'records')),
    enrollment: net.rig('w1').enrollment,
    now: () => '2026-12-05T00:00:00Z',
    log: () => undefined,
  });
  try {
    // Test seam: the first bind is made to land on a blocked port, as the operating system might hand it out.
    const blocked = await freeBlockedPort();
    const port = await listen(server, 0, (requested, attempt) => (attempt === 0 ? blocked : requested));
    assert.equal(FETCH_BAD_PORTS.has(port), false, `the port is ${port}`);
    const response = await fetch(`http://127.0.0.1:${port}/v1/frames`, { method: 'POST', body: new Uint8Array(1), headers: { 'content-type': 'application/octet-stream' } });
    assert.ok(response.status >= 400, 'the node answers on the new port');
  } finally {
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
});

// ---- D-SLC-09: an answer sent without reading the whole body closes the connection ----

/** Sends `head` to the node over a raw socket and resolves with the reply header block and whether the node then closed. */
async function rawExchange(port: number, head: string): Promise<{ reply: string; closed: boolean }> {
  const { connect } = await import('node:net');
  return new Promise((done, fail) => {
    const socket = connect(port, '127.0.0.1');
    let reply = '';
    const timer = setTimeout(() => {
      socket.destroy();
      done({ reply, closed: false });
    }, 5000);
    socket.on('data', (d: Buffer) => (reply += d.toString('latin1')));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(timer);
      done({ reply, closed: true });
    });
    socket.on('connect', () => socket.write(head));
    socket.on('timeout', () => fail(new Error('timeout')));
  });
}


/** Starts a witness node as the tests do (or with a lock whose `holds()` returns false), runs `body`, and stops it. */
async function withNode(lockLost: boolean, body: (port: number) => Promise<void>): Promise<void> {
  const net = new Network(['alice'], ['w1']);
  const padmgr = await startFakePadmgr(net.pad('w1'));
  const ports = {
    witness: 'w1',
    pad: new HttpPadPort(padmgr.dir),
    records: new FileRecordStore(join(scratch(), 'records')),
    enrollment: net.rig('w1').enrollment,
    now: () => 'now',
    log: () => undefined,
  };
  const lost = { path: 'witness.lock', holds: () => false, release: () => undefined };
  const server = createWitnessServer(ports, lockLost ? { lock: lost } : {});
  const port = await bindFetchable(server);
  try {
    await body(port);
  } finally {
    server.closeAllConnections();
    server.close();
    await padmgr.close();
  }
}

const CLOSE = /\r\nconnection: close\r\n/i;
const OCTET_TYPE = 'Content-Type: application/octet-stream';

// REQ-WIT-03, D-SLC-10: "An answer that leaves the body unread closes the connection" (seven examples).
const mustClose: { name: string; lockLost?: true; request: (port: number) => string; status: string }[] = [
  { name: '413 BODY_TOO_LARGE', request: (p) => `POST /v1/frames HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n${OCTET_TYPE}\r\nContent-Length: 99999999\r\n\r\n`, status: '413' },
  { name: '403 FORBIDDEN, foreign Host, Content-Length 5000', request: () => `POST /v1/frames HTTP/1.1\r\nHost: evil.example\r\n${OCTET_TYPE}\r\nContent-Length: 5000\r\n\r\n`, status: '403' },
  { name: '415 UNSUPPORTED_MEDIA_TYPE', request: (p) => `POST /v1/frames HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Type: text/plain\r\nContent-Length: 5000\r\n\r\n`, status: '415' },
  { name: '403 FORBIDDEN, chunked, no Content-Length', request: () => `POST /v1/frames HTTP/1.1\r\nHost: evil.example\r\n${OCTET_TYPE}\r\nTransfer-Encoding: chunked\r\n\r\n`, status: '403' },
  { name: '503 WITNESS_LOCKED', lockLost: true, request: (p) => `POST /v1/frames HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n${OCTET_TYPE}\r\nContent-Length: 10\r\n\r\n`, status: '503' },
  { name: '405 METHOD_NOT_ALLOWED, PUT with a body', request: (p) => `PUT /v1/frames HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n${OCTET_TYPE}\r\nContent-Length: 5\r\n\r\nabcde`, status: '405' },
  { name: '200, GET /health with a body', request: (p) => `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\nContent-Length: 5\r\n\r\nabcde`, status: '200' },
];

for (const row of mustClose) {
  test(`REQ-WIT-03 an answer that leaves the body unread closes the connection: ${row.name}`, async () => {
    await withNode(row.lockLost === true, async (port) => {
      const got = await rawExchange(port, row.request(port));
      assert.ok(got.reply.startsWith(`HTTP/1.1 ${row.status}`), got.reply);
      assert.match(got.reply, CLOSE);
      assert.equal(got.closed, true, 'the node closed the socket within 5 seconds');
    });
  });
}

// REQ-WIT-03, D-SLC-10: "An answer with nothing unread keeps the connection" (three examples).
const mustKeep: { name: string; request: (port: number) => string; status: RegExp }[] = [
  { name: 'GET /health, no body', request: (p) => `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n\r\n`, status: /^HTTP\/1\.1 200/ },
  { name: 'GET /health, foreign Host, no body', request: () => 'GET /health HTTP/1.1\r\nHost: evil.example\r\n\r\n', status: /^HTTP\/1\.1 403/ },
  { name: 'POST of a malformed frame read in full', request: (p) => `POST /v1/frames HTTP/1.1\r\nHost: 127.0.0.1:${p}\r\n${OCTET_TYPE}\r\nContent-Length: 1\r\n\r\n\u0000`, status: /^HTTP\/1\.1 [45]\d\d/ },
];

for (const row of mustKeep) {
  test(`REQ-WIT-03 an answer with nothing unread keeps the connection: ${row.name}`, async () => {
    await withNode(false, async (port) => {
      const got = await rawExchange(port, row.request(port));
      assert.match(got.reply, row.status);
      assert.doesNotMatch(got.reply, CLOSE);
      assert.equal(got.closed, false, 'the socket is still open 5 seconds later');
    });
  });
}
