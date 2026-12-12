// REQ-DRL-09: a local process without the capability (REQ-PAD-10, REQ-PAD-08, ledger C-14). Real pad managers and a real
// witness node; the attackers are scripts in this file that know ports and link ids but have not read endpoint.json.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeMessage } from '@chitpad/link';
import { CALL_HEADER, REPLY_HEADER } from '@chitpad/local';
import { endpointOf, linkOf, listLinks, makeDoc, padCall, postFrame, provisionPad, rawRequest, readRecordFile, World } from '../support/harness.ts';

interface Seen {
  method: string;
  path: string;
  call: string | undefined;
  bodyBytes: number;
}

/** A server that answers every request with a forged ASSENT (200, no reply token) and records what it was sent. */
function forger(seen: Seen[]): Server {
  return createServer((req: IncomingMessage, res) => {
    const entry: Seen = { method: req.method ?? '', path: req.url ?? '', call: req.headers[CALL_HEADER] as string | undefined, bodyBytes: 0 };
    seen.push(entry);
    req.on('data', (chunk: Buffer) => {
      entry.bodyBytes += chunk.length;
    });
    const assent = encodeMessage({ name: 'ASSENT', meta: { act_id: 'alice:1', signer: 'alice', counterparty: 'bob' }, doc: makeDoc(100) });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-chitpad-type': String(assent.type), 'x-chitpad-counter': '0', 'x-chitpad-sealed': '0', 'x-chitpad-gap': '0' });
      res.end(assent.body);
    });
  });
}

const listen = (server: Server, port: number): Promise<void> =>
  new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', done);
  });

const noReply = (headers: Record<string, string | string[] | undefined>): boolean => headers[REPLY_HEADER] === undefined;

test('REQ-DRL-09 A local process that cannot read the endpoint file gets nothing: 403 FORBIDDEN, no reply token, no slice spent, nothing registered', async () => {
  const world = await World.create({ slices: 64 });
  try {
    const port = endpointOf(world.padmgrDataDir('alice')).port; // the attacker knows the port, and the link ids
    const before = await listLinks(world.padmgrDataDir('alice'));
    assert.equal(before.length, 5);
    const spare = await provisionPad(world.root, 'alice', 'w9', 1, 32);

    const attempts: { what: string; method: string; path: string; body?: Uint8Array | string; type?: string }[] = [
      ...before.map((l) => ({ what: `send on ${l.link_id}`, method: 'POST', path: `/v1/links/${l.link_id}/send?type=16&sealed=0`, body: new Uint8Array(8), type: 'application/octet-stream' })),
      ...before.map((l) => ({ what: `receive on ${l.link_id}`, method: 'POST', path: `/v1/links/${l.link_id}/receive`, body: new Uint8Array(80), type: 'application/octet-stream' })),
      { what: 'list links', method: 'GET', path: '/v1/links' },
      { what: 'register a pad directory', method: 'POST', path: '/v1/links', body: JSON.stringify({ pad_dir: spare.outA }), type: 'application/json' },
    ];
    for (const a of attempts) {
      for (const call of [null, '0'.repeat(32)]) {
        const headers: Record<string, string> = {};
        if (call !== null) headers[CALL_HEADER] = call;
        if (a.type !== undefined) headers['Content-Type'] = a.type;
        const r = await rawRequest(port, { method: a.method, path: a.path, headers, ...(a.body === undefined ? {} : { body: a.body }) });
        const label = `${a.what} with ${call === null ? 'no call token' : 'a zero call token'}`;
        assert.deepEqual([r.status, r.json().error], [403, 'FORBIDDEN'], label);
        assert.equal(noReply(r.headers), true, `${label}: no X-Chitpad-Reply header`);
        assert.equal(Object.keys(r.headers).some((h) => h.startsWith('access-control-')), false, `${label}: no CORS header`);
      }
    }

    const after = await listLinks(world.padmgrDataDir('alice'));
    assert.deepEqual(after.map((l) => [l.link_id, l.tx_next, l.rx_next, l.status]), before.map((l) => [l.link_id, l.tx_next, l.rx_next, l.status]), 'no link of alice\'s spent a slice or changed');
    assert.equal(after.length, 5, 'and no link was registered');
    assert.equal(after.some((l) => l.link_id === 'alice.w9.1'), false);
  } finally {
    await world.close();
  }
});

test('REQ-DRL-09 A token of an earlier start, and the reply token in place of the call token, are refused by the restarted manager', async () => {
  const world = await World.create({ slices: 64 });
  try {
    const dir = world.padmgrDataDir('alice');
    const old = endpointOf(dir);
    await world.restartPadmgr('alice');
    const fresh = endpointOf(dir);
    assert.notEqual(fresh.call, old.call);
    const path = '/v1/links/alice.w1.1/send?type=16&sealed=0';
    const before = (await linkOf(dir, 'alice.w1.1')).tx_next;
    for (const [what, call] of [['the previous start\'s call token', old.call], ['the reply token', fresh.reply]] as const) {
      const r = await padCall(dir, 'POST', path, { call, body: new Uint8Array(4) });
      assert.deepEqual([r.status, r.json().error], [403, 'FORBIDDEN'], what);
      assert.equal(noReply(r.headers), true, what);
    }
    assert.equal((await linkOf(dir, 'alice.w1.1')).tx_next, before, 'no slice was spent');
    assert.equal((await padCall(dir, 'POST', path, { body: new Uint8Array(4) })).status, 200, 'the right token is admitted');
  } finally {
    await world.close();
  }
});

test('REQ-DRL-09 A process on the pad manager\'s port cannot feed a witness: 503 PADMGR_UNAVAILABLE, nothing recorded', async () => {
  const world = await World.create({ slices: 64 });
  const seen: Seen[] = [];
  const impostor = forger(seen); // 200, an ASSENT body naming alice and bob, and no X-Chitpad-Reply header
  try {
    // A frame that really is alice's, so that the witness gets as far as asking its pad manager about it.
    const hello = encodeMessage({ name: 'HELLO', meta: { n: 1 }, doc: new Uint8Array(0) });
    const sent = await world.padPort('alice').send('alice.w1.1', hello.type, false, hello.body);
    assert.ok(sent.ok);

    // w1's pad manager is killed without warning, and a script listens on its port.
    const port = (world.padmgrs.get('w1') as { port: number }).port;
    await world.killPadmgr('w1');
    assert.equal(endpointOf(world.padmgrDataDir('w1')).port, port, 'the endpoint file is left behind, as after a crash');
    await listen(impostor, port);

    const answered = await postFrame(world.witnessUrls.get('w1') as string, sent.frame);
    assert.ok(seen.length > 0, 'the witness did ask the impostor');
    assert.deepEqual(seen.filter((s) => s.bodyBytes > 0), [], 'and the impostor received no request that carried a body');
    assert.deepEqual([answered.status, answered.json?.error], [503, 'PADMGR_UNAVAILABLE']);
    assert.equal(readRecordFile(world, 'w1', 'alice:1'), null, 'and recorded nothing');
    const acts = join(world.witnessDataDir('w1'), 'records', 'act');
    assert.equal(existsSync(acts) ? readdirSync(acts).length : 0, 0, 'no record of any act');
  } finally {
    impostor.closeAllConnections();
    impostor.close();
    await world.close();
  }
});

test('REQ-DRL-09 (D-SLC-07) A process on a dead pad manager\'s port, behind a left-over endpoint.json, receives no request body from a witness or a client command', async () => {
  const world = await World.create({ slices: 64 });
  const seen: Seen[] = [];
  const impostor = forger(seen);
  try {
    // A frame that really is alice's, made while her pad manager was alive.
    const hello = encodeMessage({ name: 'HELLO', meta: { n: 1 }, doc: new Uint8Array(0) });
    const sent = await world.padPort('alice').send('alice.w1.1', hello.type, false, hello.body);
    assert.ok(sent.ok);
    const docPath = world.writeFile('drill.bin', makeDoc(300));

    // A pad manager is killed (its endpoint file stays behind, as after a crash) and one script takes its port.
    for (const party of ['w1', 'alice']) {
      const port = (world.padmgrs.get(party) as { port: number }).port;
      await world.killPadmgr(party);
      assert.equal(endpointOf(world.padmgrDataDir(party)).port, port, `${party}: the endpoint file is left behind`);
      seen.length = 0;
      await listen(impostor, port);
      if (party === 'w1') {
        const answered = await postFrame(world.witnessUrls.get('w1') as string, sent.frame);
        assert.equal(answered.status, 503, 'the witness refuses');
      } else {
        const r = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
        assert.notEqual(r.code, 0, `the client command fails: ${JSON.stringify(r.json)}`);
      }
      assert.ok(seen.length > 0, `${party}: the impostor was asked`);
      assert.deepEqual(seen.filter((s) => s.bodyBytes > 0), [], `${party}: and received no request that carried a body`);
      await new Promise<void>((done) => {
        impostor.closeAllConnections();
        impostor.close(() => done());
      });
    }
  } finally {
    impostor.closeAllConnections();
    impostor.close();
    await world.close();
  }
});

test('REQ-DRL-09 A web page cannot reach it either: the right call token with an Origin, a foreign Host or a cross-site fetch is 403 FORBIDDEN', async () => {
  const world = await World.create({ slices: 64 });
  try {
    const dir = world.padmgrDataDir('alice');
    const port = endpointOf(dir).port;
    const before = await listLinks(dir);
    const path = '/v1/links/alice.w1.1/send?type=16&sealed=0';
    const variants: [string, Record<string, string>][] = [
      ['Origin: http://evil.example', { Origin: 'http://evil.example' }],
      ['Origin: null', { Origin: 'null' }],
      ['Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
      ['Host: evil.example', { Host: `evil.example:${port}` }],
      ['Host: localhost', { Host: `localhost:${port}` }],
    ];
    for (const [what, extra] of variants) {
      const r = await padCall(dir, 'POST', path, { body: new Uint8Array(4), headers: extra });
      assert.deepEqual([r.status, r.json().error], [403, 'FORBIDDEN'], what);
      assert.equal(Object.keys(r.headers).some((h) => h.startsWith('access-control-')), false, `${what}: no CORS header`);
    }
    const preflight = await rawRequest(port, { method: 'OPTIONS', path, headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST', [CALL_HEADER]: endpointOf(dir).call } });
    assert.equal(preflight.status, 403, 'a preflight is refused');
    assert.deepEqual((await listLinks(dir)).map((l) => l.tx_next), before.map((l) => l.tx_next), 'no slice was spent');
  } finally {
    await world.close();
  }
});
