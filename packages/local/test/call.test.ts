// REQ-PAD-10, D-SLC-07: a body goes only to a process that has just shown the reply token.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { callPadmgr, ENDPOINT_FILE } from '../src/index.ts';
import { untilFetchable } from '../../link/test/ports.ts';

const CALL = '00112233445566778899aabbccddeeff';
const REPLY = 'ffeeddccbbaa99887766554433221100';
const dirs: string[] = [];
const servers: Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Seen {
  method: string;
  path: string;
  call: string | undefined;
  bytes: number;
}

/** A server standing where a pad manager was. `reply` decides what it puts in X-Chitpad-Reply. */
async function standIn(reply: (method: string) => string | null): Promise<{ dir: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let bytes = 0;
    req.on('data', (c: Buffer) => (bytes += c.length));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', call: req.headers['x-chitpad-call'] as string | undefined, bytes });
      const token = reply(req.method ?? '');
      res.writeHead(200, token === null ? {} : { 'x-chitpad-reply': token });
      res.end('{"links":[]}');
    });
  });
  servers.push(server);
  const port = await untilFetchable(
    () => new Promise<number>((done) => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port))),
    () => new Promise<void>((done) => server.close(() => done())),
  );
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-call-'));
  dirs.push(dir);
  writeFileSync(
    join(dir, ENDPOINT_FILE),
    JSON.stringify({ format: 'chitpad-endpoint/1', party: 'alice', host: '127.0.0.1', port, call: CALL, reply: REPLY }),
    { mode: 0o600 },
  );
  return { dir, seen };
}

const content = { type: 'application/octet-stream', body: new Uint8Array(100).fill(7) };

test('a body goes only after the endpoint has shown the reply token: GET /v1/links first, then the request', async () => {
  const { dir, seen } = await standIn(() => REPLY);
  const response = await callPadmgr(dir, 'POST', '/v1/links/x/send?type=16&sealed=0', content);
  assert.notEqual(response, null);
  assert.deepEqual(seen.map((s) => [s.method, s.path, s.bytes]), [['GET', '/v1/links', 0], ['POST', '/v1/links/x/send?type=16&sealed=0', 100]]);
  assert.ok(seen.every((s) => s.call === CALL));
});

test('a process that does not show the reply token never receives a body', async () => {
  for (const reply of [() => null, () => '0'.repeat(32), () => REPLY.slice(1)]) {
    const { dir, seen } = await standIn(reply);
    assert.equal(await callPadmgr(dir, 'POST', '/v1/links/x/receive', content), null);
    assert.deepEqual(seen.map((s) => [s.method, s.bytes]), [['GET', 0]], 'one bodiless request, nothing more');
  }
});

test('a request without a body is one request, and its answer needs the reply token too', async () => {
  const good = await standIn(() => REPLY);
  assert.notEqual(await callPadmgr(good.dir, 'GET', '/v1/links'), null);
  assert.equal(good.seen.length, 1);
  const bad = await standIn(() => null);
  assert.equal(await callPadmgr(bad.dir, 'GET', '/v1/links'), null);
});

test('a missing or invalid endpoint file, or nothing listening, is null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-call-'));
  dirs.push(dir);
  assert.equal(await callPadmgr(dir, 'GET', '/v1/links'), null);
  writeFileSync(join(dir, ENDPOINT_FILE), '{}', { mode: 0o600 });
  assert.equal(await callPadmgr(dir, 'POST', '/v1/links', content), null);
  const { dir: gone } = await standIn(() => REPLY);
  servers.pop()?.close();
  servers.forEach((s) => s.closeAllConnections());
  writeFileSync(
    join(gone, ENDPOINT_FILE),
    JSON.stringify({ format: 'chitpad-endpoint/1', party: 'alice', host: '127.0.0.1', port: 1, call: CALL, reply: REPLY }),
    { mode: 0o600 },
  );
  assert.equal(await callPadmgr(gone, 'POST', '/v1/links', content), null);
});
