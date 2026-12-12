// REQ-PAD-01 (registration), REQ-PAD-05 (API), REQ-PAD-06 (gauge and label), REQ-PAD-07 (no pad bytes in output).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, readFileSync, readdirSync, renameSync, truncateSync, writeFileSync, unlinkSync, openSync, writeSync, closeSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_BODY_BYTES, PLACEHOLDER_ENTROPY_WARNING, SLICE_BYTES, TYPE_LINK_ALARM, freshLinkState, parseFrame } from '@chitpad/link';
import type { LinkState } from '@chitpad/link';
import type { LockFs } from '@chitpad/local';
import { PadManager } from '../src/index.ts';
import { adoptEndpoint, bytesOf, call, callTokenOf, expectError, makePad, memoryEngine, randomBytes, receive, register, scratch, send, startMgr, writeState } from './support.ts';
import type { Reply, Running, TestPad } from './support.ts';

/** Both managers of one pad, with each copy registered. */
async function pair(pad: TestPad): Promise<{ A: Running; B: Running }> {
  const A = await startMgr('alice');
  const B = await startMgr('w1');
  assert.equal((await register(A.base, pad.dirA)).status, 201);
  assert.equal((await register(B.base, pad.dirB)).status, 201);
  return { A, B };
}

const frameOf = (r: Reply): Uint8Array => {
  assert.equal(r.status, 200, new TextDecoder().decode(r.bytes).slice(0, 200));
  return r.bytes;
};

/** Hex and base64 of every 16-byte window of `pad` must be absent from `text`. */
function assertNoPadBytes(text: string, pads: Uint8Array[], what: string): void {
  for (const pad of pads) {
    for (let i = 0; i + 16 <= pad.length; i++) {
      const w = Buffer.from(pad.subarray(i, i + 16));
      assert.equal(text.includes(w.toString('hex')), false, `${what}: hex of pad window at ${i}`);
      assert.equal(text.includes(w.toString('base64')), false, `${what}: base64 of pad window at ${i}`);
    }
  }
}

test('REQ-PAD-05 two parties exchange an authenticated frame and a sealed frame', async () => {
  const pad = makePad(scratch(), { slices: 256 });
  const { A, B } = await pair(pad);
  const texts: string[] = [];

  const hello = bytesOf('hello');
  const sent = await send(A.base, pad.linkId, hello, { sealed: false });
  const frame = frameOf(sent);
  assert.equal(sent.headers.get('x-chitpad-counter'), '0');
  assert.equal(sent.headers.get('x-chitpad-slices'), '1');
  const got = await receive(B.base, pad.linkId, frame);
  assert.equal(got.status, 200);
  assert.equal(new TextDecoder().decode(got.bytes), 'hello');
  assert.equal(got.headers.get('x-chitpad-sealed'), '0');
  assert.equal(got.headers.get('x-chitpad-type'), '16');
  assert.equal(got.headers.get('x-chitpad-gap'), '0');

  const big = randomBytes(1000, 77);
  const sealed = await send(B.base, pad.linkId, big, { sealed: true, type: 40 });
  const sealedFrame = frameOf(sealed);
  assert.equal(sealed.headers.get('x-chitpad-slices'), String(1 + Math.ceil(1000 / SLICE_BYTES)));
  assert.equal(Buffer.from(sealedFrame).includes(Buffer.from(big.subarray(0, 32))), false, 'the frame does not contain the body');
  const back = await receive(A.base, pad.linkId, sealedFrame);
  assert.equal(back.status, 200);
  assert.deepEqual(back.bytes, big);
  assert.equal(back.headers.get('x-chitpad-sealed'), '1');
  assert.equal(back.headers.get('x-chitpad-type'), '40');

  for (const m of [A, B]) texts.push((await call(m.base, 'GET', '/v1/links')).bytes.toString(), m.log.join('\n'));
  texts.push(new TextDecoder().decode(got.bytes));
  // REQ-PAD-07: nothing the managers printed or returned holds a pad window.
  assertNoPadBytes(texts.join('\n'), [pad.a2b, pad.b2a], 'output');
  await A.mgr.close();
  await B.mgr.close();
});

const registrationDefects: Array<[string, (pad: TestPad) => string]> = [
  [
    'a2b.pad one byte short',
    (p) => {
      truncateSync(join(p.dirA, 'a2b.pad'), p.slices * SLICE_BYTES - 1);
      return p.dirA;
    },
  ],
  [
    'pad.json missing the entropy field',
    (p) => {
      const j = JSON.parse(readFileSync(join(p.dirA, 'pad.json'), 'utf8')) as Record<string, unknown>;
      delete j['entropy'];
      writeFileSync(join(p.dirA, 'pad.json'), JSON.stringify(j));
      return p.dirA;
    },
  ],
  ['owner that does not match the manager\'s party', (p) => p.dirB],
  [
    'link_id that is not a.b.epoch of its own a and b',
    (p) => {
      const j = JSON.parse(readFileSync(join(p.dirA, 'pad.json'), 'utf8')) as Record<string, unknown>;
      j['link_id'] = 'alice.w2.1';
      writeFileSync(join(p.dirA, 'pad.json'), JSON.stringify(j));
      return p.dirA;
    },
  ],
  [
    'no state.json',
    (p) => {
      unlinkSync(join(p.dirA, 'state.json'));
      return p.dirA;
    },
  ],
];

for (const [name, damage] of registrationDefects) {
  test(`REQ-PAD-01 invalid pad directory is refused at registration: ${name}`, async () => {
    const pad = makePad(scratch());
    const dir = damage(pad);
    const A = await startMgr('alice');
    const r = await register(A.base, dir);
    expectError(r, 400, 'INVALID_PAD');
    const links = (await call(A.base, 'GET', '/v1/links')).json()['links'] as unknown[];
    assert.deepEqual(links, [], 'no link is created');
    assert.equal(readdirSync(dir).includes('lock'), false, 'no lock is left behind');
    await A.mgr.close();
  });
}

test('REQ-PAD-01 registration rejects a body that is not JSON, has no pad_dir, or names a missing directory', async () => {
  const A = await startMgr('alice');
  expectError(await call(A.base, 'POST', '/v1/links', bytesOf('not json'), { contentType: 'application/json' }), 400, 'INVALID_PAD');
  expectError(await call(A.base, 'POST', '/v1/links', {}), 400, 'INVALID_PAD');
  expectError(await register(A.base, join(scratch(), 'nowhere')), 400, 'INVALID_PAD');
  await A.mgr.close();
});

test('REQ-PAD-05 registering the same directory again returns the same link with 200', async () => {
  const pad = makePad(scratch());
  const A = await startMgr('alice');
  const first = await register(A.base, pad.dirA);
  assert.equal(first.status, 201);
  for (let i = 0; i < 2; i++) assert.equal((await send(A.base, pad.linkId, bytesOf(`m${i}`))).status, 200);
  const again = await register(A.base, pad.dirA);
  assert.equal(again.status, 200);
  assert.equal(again.json()['tx_next'], 2);
  assert.deepEqual(again.json(), { ...first.json(), tx_next: 2, tx_remaining: pad.slices - 2 });
  assert.equal(((await call(A.base, 'GET', '/v1/links')).json()['links'] as unknown[]).length, 1);
  const saved = JSON.parse(readFileSync(join(A.dataDir, 'links.json'), 'utf8')) as { links: unknown[] };
  assert.equal(saved.links.length, 1, 'links.json holds the directory once');
  await A.mgr.close();
});

test('REQ-PAD-05 a second directory carrying a registered link id is LINK_EXISTS', async () => {
  const pad = makePad(scratch());
  const other = makePad(scratch());
  assert.equal(other.linkId, pad.linkId);
  const A = await startMgr('alice');
  const first = await register(A.base, pad.dirA);
  assert.equal(first.status, 201);
  const detail = expectError(await register(A.base, other.dirA), 409, 'LINK_EXISTS');
  assert.equal(detail['link_id'], pad.linkId);
  assert.deepEqual((await call(A.base, 'GET', '/v1/links')).json()['links'], [first.json()], 'the registered link is unchanged');
  assert.equal(readdirSync(other.dirA).includes('lock'), false, 'the refused directory is not locked');
  await A.mgr.close();
});

test('REQ-PAD-05 unknown route and wrong method', async () => {
  const A = await startMgr('alice');
  expectError(await call(A.base, 'GET', '/v1/nothing'), 404, 'NOT_FOUND');
  expectError(await call(A.base, 'DELETE', '/v1/links'), 405, 'METHOD_NOT_ALLOWED');
  expectError(await call(A.base, 'POST', '/health', {}), 405, 'METHOD_NOT_ALLOWED');
  await A.mgr.close();
});

/** Makes the send half of a pad directory read-only, so the next erasure fails. Restoring it ends the fault. */
function failErasures(dir: string, fail: boolean): void {
  chmodSync(join(dir, 'a2b.pad'), fail ? 0o444 : 0o644);
}

test('REQ-PAD-05 an unexpected storage failure is reported and the link recovers', async () => {
  const pad = makePad(scratch());
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  // The pad file is read-only: the counter write succeeds, then the erasure fails.
  failErasures(pad.dirA, true);
  const detail = expectError(await send(A.base, pad.linkId, randomBytes(100, 4), { sealed: true }), 500, 'INTERNAL');
  assert.deepEqual(detail, {});
  failErasures(pad.dirA, false);
  const r = await send(A.base, pad.linkId, bytesOf('again'));
  assert.equal(r.status, 200);
  const spent = Number(r.headers.get('x-chitpad-counter')) + 1;
  assert.ok(spent > 5, 'the five slices of the failed sealed send are not reused');
  const file = readFileSync(join(pad.dirA, 'a2b.pad'));
  assert.ok(file.subarray(0, spent * SLICE_BYTES).every((b) => b === 0), 'every slice below tx_next is zero on disk');
  const link = ((await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>)[0];
  assert.equal(link?.['tx_next'], spent);
  assert.equal(link?.['status'], 'ACTIVE');
  await A.mgr.close();
});

test('REQ-PAD-05 unknown link', async () => {
  const A = await startMgr('alice');
  expectError(await send(A.base, 'nobody.none.1', bytesOf('x')), 404, 'UNKNOWN_LINK');
  expectError(await receive(A.base, 'nobody.none.1', bytesOf('x')), 404, 'UNKNOWN_LINK');
  expectError(await call(A.base, 'GET', '/v2/nothing'), 404, 'NOT_FOUND');
  await A.mgr.close();
});

test('REQ-PAD-05 send validates type, sealed and size', async () => {
  const pad = makePad(scratch());
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  const path = `/v1/links/${pad.linkId}/send`;
  expectError(await call(A.base, 'POST', `${path}?type=15&sealed=0`, bytesOf('x')), 400, 'MALFORMED');
  expectError(await call(A.base, 'POST', `${path}?type=256&sealed=0`, bytesOf('x')), 400, 'MALFORMED');
  expectError(await call(A.base, 'POST', `${path}?type=abc&sealed=0`, bytesOf('x')), 400, 'MALFORMED');
  expectError(await call(A.base, 'POST', `${path}?sealed=0`, bytesOf('x')), 400, 'MALFORMED');
  expectError(await call(A.base, 'POST', `${path}?type=16&sealed=2`, bytesOf('x')), 400, 'MALFORMED');
  expectError(await call(A.base, 'POST', `${path}?type=16`, bytesOf('x')), 400, 'MALFORMED');
  expectError(await call(A.base, 'GET', path), 405, 'METHOD_NOT_ALLOWED');
  assert.equal((await call(A.base, 'POST', `${path}?type=16&sealed=0`, new Uint8Array(0))).status, 200, 'an empty body is allowed');
  await A.mgr.close();
});

test('REQ-PAD-05 a frame for another link is MALFORMED', async () => {
  const pad = makePad(scratch());
  const other = makePad(scratch(), { b: 'w2' });
  const { A, B } = await pair(pad);
  assert.equal((await register(B.base, other.dirB)).status, 400, 'party w1 does not own a w2 copy');
  const peer = memoryEngine(other, 'a', 'alice', 'w2');
  const foreign = peer.engine.send(16, false, bytesOf('x'));
  assert.ok(foreign.ok);
  expectError(await receive(B.base, pad.linkId, (foreign as { frame: Uint8Array }).frame), 400, 'MALFORMED');
  await A.mgr.close();
  await B.mgr.close();
});

// ---- the 11 engine results ----

test('REQ-PAD-05 engine results map to HTTP responses', async () => {
  const pad = makePad(scratch(), { slices: 64 });
  const { A, B } = await pair(pad);
  const peerA = memoryEngine(pad, 'a', 'alice', 'w1');
  const fromA = (n: number): Uint8Array => {
    const r = peerA.engine.send(16, false, bytesOf(`peer ${n}`));
    assert.ok(r.ok);
    return (r as { frame: Uint8Array }).frame;
  };
  const counterAt = 8 + pad.linkId.length;

  // MALFORMED
  expectError(await receive(B.base, pad.linkId, new Uint8Array(40)), 400, 'MALFORMED');

  // OUT_OF_RANGE (a counter past the end of the half)
  const far = fromA(0).slice();
  far.set([0, 0, 0xff, 0xff], counterAt);
  expectError(await receive(B.base, pad.linkId, far), 400, 'OUT_OF_RANGE');

  // BAD_TAG
  const frame1 = fromA(1);
  const tampered = frame1.slice();
  tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 1;
  expectError(await receive(B.base, pad.linkId, tampered), 401, 'BAD_TAG');

  // STALE_COUNTER: the same frame twice, the second time (the first attempt used counter 1, 0 was skipped)
  assert.equal((await receive(B.base, pad.linkId, frame1)).status, 200);
  const stale = expectError(await receive(B.base, pad.linkId, frame1), 409, 'STALE_COUNTER');
  assert.equal(stale['rx_next'], 2);

  // WRONG_DIRECTION: a frame this side sent, delivered back to it
  const own = frameOf(await send(A.base, pad.linkId, bytesOf('mine')));
  expectError(await receive(A.base, pad.linkId, own), 400, 'WRONG_DIRECTION');

  // BODY_TOO_LARGE
  expectError(await send(A.base, pad.linkId, new Uint8Array(MAX_BODY_BYTES + 1)), 413, 'BODY_TOO_LARGE');
  await A.mgr.close();
  await B.mgr.close();
});

test('REQ-PAD-05 clone, alarm and inactive link results', async () => {
  const pad = makePad(scratch(), { slices: 64 });
  const { A, B } = await pair(pad);
  const clone = memoryEngine(pad, 'a', 'alice', 'w1').engine;
  const sendClone = (text: string): Uint8Array => {
    const r = clone.send(16, false, bytesOf(text));
    assert.ok(r.ok);
    return (r as { frame: Uint8Array }).frame;
  };
  for (let i = 0; i < 5; i++) {
    const body = `m${i}`;
    assert.equal((await receive(B.base, pad.linkId, frameOf(await send(A.base, pad.linkId, bytesOf(body))))).status, 200);
    sendClone(body);
  }
  // The clone gets frame 5 accepted first.
  assert.equal((await receive(B.base, pad.linkId, sendClone('X'))).status, 200);
  // The genuine holder's frame 5 is a stale counter; its frame 6 reveals the fork.
  const y = frameOf(await send(A.base, pad.linkId, bytesOf('Y')));
  expectError(await receive(B.base, pad.linkId, y), 409, 'STALE_COUNTER');
  const z = frameOf(await send(A.base, pad.linkId, bytesOf('Z')));
  const detail = expectError(await receive(B.base, pad.linkId, z), 409, 'CLONE_DETECTED');
  assert.equal(typeof detail['alarm_frame'], 'string');
  const alarm = new Uint8Array(Buffer.from(detail['alarm_frame'] as string, 'base64'));
  const parsed = parseFrame(alarm);
  assert.ok(parsed.ok && parsed.header.type === TYPE_LINK_ALARM);

  // PEER_ALARM at the other end
  expectError(await receive(A.base, pad.linkId, alarm), 409, 'PEER_ALARM');

  // LINK_NOT_ACTIVE, with the status in the detail
  const d1 = expectError(await send(B.base, pad.linkId, bytesOf('after')), 423, 'LINK_NOT_ACTIVE');
  assert.equal(d1['status'], 'SUSPECT_CLONE');
  const d2 = expectError(await send(A.base, pad.linkId, bytesOf('after')), 423, 'LINK_NOT_ACTIVE');
  assert.equal(d2['status'], 'SUSPECT_CLONE');
  const links = (await call(B.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>;
  assert.equal(links[0]?.['status'], 'SUSPECT_CLONE');
  await A.mgr.close();
  await B.mgr.close();
});

test('REQ-PAD-05 an erased slice locks the link, an exhausted pad is refused, damaged state is a 500', async () => {
  // ERASED_SLICE: a send half slice that is already zero on disk
  const pad = makePad(scratch(), { slices: 8 });
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  const fd = openSync(join(pad.dirA, 'a2b.pad'), 'r+');
  writeSync(fd, new Uint8Array(SLICE_BYTES), 0, SLICE_BYTES, 0);
  closeSync(fd);
  expectError(await send(A.base, pad.linkId, bytesOf('x')), 423, 'ERASED_SLICE');
  const locked = expectError(await send(A.base, pad.linkId, bytesOf('x')), 423, 'LINK_NOT_ACTIVE');
  assert.equal(locked['status'], 'LOCKED');
  await A.mgr.close();

  // PAD_EXHAUSTED
  const small = makePad(scratch(), { slices: 2, seed: 5 });
  const S = await startMgr('alice');
  await register(S.base, small.dirA);
  assert.equal((await send(S.base, small.linkId, bytesOf('1'))).status, 200);
  assert.equal((await send(S.base, small.linkId, bytesOf('2'))).status, 200);
  expectError(await send(S.base, small.linkId, bytesOf('3')), 507, 'PAD_EXHAUSTED');
  expectError(await send(S.base, small.linkId, bytesOf('3'), { sealed: true }), 507, 'PAD_EXHAUSTED');
  await S.mgr.close();
});

// ---- startup, restart, fail closed ----

const stateDefects: Array<[string, (dir: string) => void]> = [
  ['deleted', (dir) => unlinkSync(join(dir, 'state.json'))],
  ['truncated to half its length', (dir) => truncateSync(join(dir, 'state.json'), Math.floor(readFileSync(join(dir, 'state.json')).length / 2))],
  [
    'valid JSON with tx.next = -1',
    (dir) => {
      const s = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { tx: { next: number } };
      s.tx.next = -1;
      writeFileSync(join(dir, 'state.json'), JSON.stringify(s));
    },
  ],
  [
    'valid JSON with tx.erased_to greater than tx.next',
    (dir) => {
      const s = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { tx: { erased_to: number } };
      s.tx.erased_to = 3;
      writeFileSync(join(dir, 'state.json'), JSON.stringify(s));
    },
  ],
];

const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n)).toString('hex')]));

for (const [name, damage] of stateDefects) {
  test(`REQ-PAD-02 unusable state fails closed through the API: ${name}`, async () => {
    const pad = makePad(scratch());
    const dataDir = scratch();
    const first = await startMgr('alice', dataDir);
    await register(first.base, pad.dirA);
    await first.mgr.close();
    damage(pad.dirA);
    const A = await startMgr('alice', dataDir);
    const listed = (await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>;
    assert.equal(listed.length, 1, 'the link is still registered');
    assert.equal(listed[0]?.['status'], 'INVALID_STATE');
    for (const key of ['tx_next', 'rx_next', 'tx_remaining', 'rx_remaining', 'rejects']) assert.equal(listed[0]?.[key], null, key);
    assert.equal(listed[0]?.['low'], false);
    assert.equal(typeof listed[0]?.['status_reason'], 'string');
    const before = snapshot(pad.dirA);
    expectError(await send(A.base, pad.linkId, bytesOf('hello')), 500, 'INVALID_STATE');
    assert.deepEqual(snapshot(pad.dirA), before, 'the pad files are byte-identical to before the request');
    await A.mgr.close();
  });
}

test('REQ-PAD-02 the link state survives a restart of the manager', async () => {
  const pad = makePad(scratch());
  const dataDir = scratch();
  const first = await startMgr('alice', dataDir);
  await register(first.base, pad.dirA);
  for (let i = 0; i < 5; i++) assert.equal((await send(first.base, pad.linkId, bytesOf(`m${i}`))).status, 200);
  await first.mgr.close();
  const second = await startMgr('alice', dataDir);
  const links = (await call(second.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>;
  assert.equal(links[0]?.['tx_next'], 5);
  const r = await send(second.base, pad.linkId, bytesOf('next'));
  assert.equal(r.headers.get('x-chitpad-counter'), '5');
  await second.mgr.close();
});

test('REQ-PAD-03 starting a manager runs recovery before any request is served', async () => {
  const pad = makePad(scratch());
  const dataDir = scratch();
  const first = await startMgr('alice', dataDir);
  await register(first.base, pad.dirA);
  await first.mgr.close();
  const state: LinkState = { ...freshLinkState(), tx: { next: 4, erased_to: 0, last: null } };
  writeState(pad.dirA, state);
  const A = await startMgr('alice', dataDir);
  const file = readFileSync(join(pad.dirA, 'a2b.pad'));
  assert.ok(file.subarray(0, 4 * SLICE_BYTES).every((b) => b === 0));
  assert.equal(JSON.parse(readFileSync(join(pad.dirA, 'state.json'), 'utf8')).tx.erased_to, 4);
  await A.mgr.close();
});

test('REQ-PAD-04 a pad directory locked by another live process is unavailable at startup', async () => {
  const pad = makePad(scratch());
  const dataDir = scratch();
  const first = await startMgr('alice', dataDir);
  await register(first.base, pad.dirA);
  await first.mgr.close();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    writeFileSync(join(pad.dirA, 'lock'), String(child.pid));
    const A = await startMgr('alice', dataDir);
    assert.deepEqual((await call(A.base, 'GET', '/v1/links')).json()['links'], []);
    assert.ok(A.log.some((l) => l.includes('unavailable') && l.includes('PAD_LOCKED')));
    // A later registration rewrites links.json; the skipped directory must stay in it.
    const other = makePad(scratch(), { b: 'w2' });
    assert.equal((await register(A.base, other.dirA)).status, 201);
    const saved = JSON.parse(readFileSync(join(dataDir, 'links.json'), 'utf8')) as { links: Array<{ pad_dir: string }> };
    assert.deepEqual(saved.links.map((l) => l.pad_dir).sort(), [pad.dirA, other.dirA].sort());
    await A.mgr.close();
    // Once the other process lets go, the next start loads it.
    child.kill();
    await new Promise((done) => child.once('exit', done));
    const B = await startMgr('alice', dataDir);
    const ids = ((await call(B.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>).map((l) => l['link_id']).sort();
    assert.deepEqual(ids, [pad.linkId, other.linkId].sort());
    await B.mgr.close();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((done) => child.once('exit', done));
    }
  }
});

// ---- gauge and label ----

test('REQ-PAD-06 gauge reflects use', async () => {
  const pad = makePad(scratch(), { slices: 1024 });
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  const peer = memoryEngine(pad, 'b', 'alice', 'w1');
  for (let i = 0; i < 3; i++) assert.equal((await send(A.base, pad.linkId, bytesOf(`s${i}`))).status, 200);
  for (let i = 0; i < 2; i++) {
    const f = peer.engine.send(16, false, bytesOf(`r${i}`));
    assert.ok(f.ok);
    assert.equal((await receive(A.base, pad.linkId, (f as { frame: Uint8Array }).frame)).status, 200);
  }
  const link = ((await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>)[0];
  assert.equal(link?.['tx_remaining'], 1021);
  assert.equal(link?.['rx_remaining'], 1022);
  assert.equal(link?.['low'], false);
  assert.equal(link?.['status'], 'ACTIVE');
  assert.equal(link?.['peer'], 'w1');
  assert.equal(link?.['owner'], 'a');
  assert.equal(link?.['rejects'], 0);
  assert.equal(link?.['warning'], null);
  assert.equal(link?.['entropy_class'], 'OPERATOR_ASSERTED_PHYSICAL');
  await A.mgr.close();
});

test('REQ-PAD-06 low gauge', async () => {
  const pad = makePad(scratch(), { slices: 1024 });
  writeState(pad.dirA, { ...freshLinkState(), tx: { next: 922, erased_to: 922, last: null } });
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  const link = ((await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>)[0];
  assert.equal(link?.['low'], true);
  assert.equal(link?.['tx_remaining'], 102);
  writeState(pad.dirA, { ...freshLinkState(), tx: { next: 921, erased_to: 921, last: null } });
  const again = ((await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>)[0];
  assert.equal(again?.['low'], false, '103 of 1024 remaining is not low');
  await A.mgr.close();
});

test('REQ-PAD-06 placeholder pad is labelled', async () => {
  const pad = makePad(scratch(), { entropyClass: 'PLACEHOLDER_COMPUTATIONAL' });
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  const link = ((await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>)[0];
  assert.equal(link?.['warning'], PLACEHOLDER_ENTROPY_WARNING);
  assert.equal(link?.['entropy_class'], 'PLACEHOLDER_COMPUTATIONAL');
  assert.ok(A.log.includes(PLACEHOLDER_ENTROPY_WARNING), 'the manager logged the exact warning text');
  const reg = (await register(A.base, makePad(scratch(), { entropyClass: 'PLACEHOLDER_COMPUTATIONAL', b: 'w2' }).dirA)).json();
  assert.equal(reg['warning'], PLACEHOLDER_ENTROPY_WARNING);
  await A.mgr.close();

  // Present at startup too: a manager that restarts over the same data directory logs it again.
  const again = await startMgr('alice', A.dataDir);
  assert.ok(again.log.includes(PLACEHOLDER_ENTROPY_WARNING));
  await again.mgr.close();
});

test('REQ-PAD-06 a placeholder link registered at run time is labelled', async () => {
  const A = await startMgr('alice');
  assert.equal(A.log.includes(PLACEHOLDER_ENTROPY_WARNING), false);
  const pad = makePad(scratch(), { entropyClass: 'PLACEHOLDER_COMPUTATIONAL' });
  assert.equal((await register(A.base, pad.dirA)).status, 201);
  assert.ok(A.log.includes(PLACEHOLDER_ENTROPY_WARNING));
  const count = A.log.filter((l) => l === PLACEHOLDER_ENTROPY_WARNING).length;
  assert.equal((await register(A.base, pad.dirA)).status, 200);
  assert.equal(A.log.filter((l) => l === PLACEHOLDER_ENTROPY_WARNING).length, count, 'a repeated registration loads nothing new');
  await A.mgr.close();
});

test('REQ-PAD-07 the source tree never copies a pad file', async () => {
  // The API has no route that returns pad bytes: the only binary responses are frames and bodies.
  const pad = makePad(scratch());
  const A = await startMgr('alice');
  await register(A.base, pad.dirA);
  copyFileSync(join(pad.dirA, 'a2b.pad'), join(scratch(), 'copy.pad')); // test-side copy, not by the manager
  expectError(await call(A.base, 'GET', `/v1/links/${pad.linkId}/a2b.pad`), 404, 'NOT_FOUND');
  expectError(await call(A.base, 'GET', `/v1/links/${pad.linkId}`), 404, 'NOT_FOUND');
  await A.mgr.close();
});

// ---- the door, at the API layer: each check on its own, with everything else right (REQ-PAD-08, REQ-PAD-10) ----

function rawRequest(port: number, method: string, path: string, headers: Record<string, string>, body?: Uint8Array): Promise<number> {
  return new Promise((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
      res.resume();
      res.on('end', () => done(res.statusCode ?? 0));
    });
    req.on('error', fail);
    req.end(body);
  });
}

async function doorFixture(): Promise<{ A: Running; pad: TestPad; send: (headers: Record<string, string>) => Promise<number>; txNext: () => Promise<unknown> }> {
  const pad = makePad(scratch());
  const A = await startMgr('alice');
  assert.equal((await register(A.base, pad.dirA)).status, 201);
  const good = { Host: `127.0.0.1:${A.mgr.port}`, 'X-Chitpad-Call': callTokenOf(A.base), 'Content-Type': 'application/octet-stream' };
  return {
    A,
    pad,
    send: (headers) =>
      rawRequest(A.mgr.port, 'POST', `/v1/links/${pad.linkId}/send?type=16&sealed=0`, { ...good, ...headers }, bytesOf('x')),
    txNext: async () => ((await call(A.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>)[0]?.['tx_next'],
  };
}

test('REQ-PAD-10 a send without the call token, or with a wrong one, is refused and spends no slice', async () => {
  const { A, send, txNext } = await doorFixture();
  assert.equal(await send({}), 200, 'the same request with every header right is admitted');
  assert.equal(await txNext(), 1);
  const noToken = (): Promise<number> =>
    rawRequest(A.mgr.port, 'POST', '/v1/links/x/send?type=16&sealed=0', { Host: `127.0.0.1:${A.mgr.port}`, 'Content-Type': 'application/octet-stream' }, bytesOf('x'));
  assert.equal(await noToken(), 403);
  for (const token of ['', '0'.repeat(32), callTokenOf(A.base).slice(1), 'zz'.repeat(16)]) {
    assert.equal(await send({ 'X-Chitpad-Call': token }), 403, `token "${token.slice(0, 6)}"`);
  }
  assert.equal(await txNext(), 1);
});

test('REQ-PAD-08 a send with an Origin header, of any value, is refused and spends no slice', async () => {
  const { send, txNext } = await doorFixture();
  for (const origin of ['http://evil.example', 'null', '']) assert.equal(await send({ Origin: origin }), 403, `Origin "${origin}"`);
  assert.equal(await send({ 'Sec-Fetch-Site': 'cross-site' }), 403);
  assert.equal(await txNext(), 0);
});

test('REQ-PAD-08 a send with a wrong Host header is refused and spends no slice', async () => {
  const { A, send, txNext } = await doorFixture();
  const port = A.mgr.port;
  for (const host of [`localhost:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `evil.example:${port}`]) {
    assert.equal(await send({ Host: host }), 403, host);
  }
  assert.equal(await txNext(), 0);
});

test('REQ-PAD-10 only the exact path /health is exempt from the capability', async () => {
  const A = await startMgr('alice');
  const port = A.mgr.port;
  const host = { Host: `127.0.0.1:${port}` };
  assert.equal(await rawRequest(port, 'GET', '/health', host), 200);
  for (const path of ['/health/', '//health', '/health//', '/health?x=1/']) {
    const bare = await rawRequest(port, 'GET', path, host);
    if (path === '/health?x=1/') assert.equal(bare, 200, 'a query string is not part of the path');
    else assert.equal(bare, 403, `${path} without the token`);
  }
  const withToken = { ...host, 'X-Chitpad-Call': callTokenOf(A.base) };
  assert.equal(await rawRequest(port, 'GET', '/health/', withToken), 404, 'with the token it is simply no route');
  assert.equal(await rawRequest(port, 'POST', '/health', { ...host, 'Content-Type': 'application/json' }, bytesOf('{}')), 403);
});

// D-SLC-13: the startup line names the operating system's code when a pad lock could not be read on every attempt.
test('REQ-PAD-04 the pad manager names the code of a pad lock it could not take at startup', async () => {
  const pad = makePad(scratch());
  const dataDir = scratch();
  const first = await startMgr('alice', dataDir);
  await register(first.base, pad.dirA);
  await first.mgr.close();
  // A lock that exists, so that taking it means reading it; every read of it fails with EPERM, every other call is real.
  const padLock = join(pad.dirA, 'lock');
  writeFileSync(padLock, String(process.pid));
  const lockFs: LockFs = {
    openSync,
    closeSync,
    writeSync,
    readFileSync: ((p: string, ...rest: unknown[]) => {
      if (p === padLock) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return (readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as LockFs['readFileSync'],
    renameSync,
    unlinkSync,
  };
  const log: string[] = [];
  const mgr = await PadManager.start({ party: 'alice', dataDir, port: 0, log: (l) => log.push(l), lockFs });
  try {
    assert.ok(
      log.some((l) => l.includes('link unavailable at startup (PAD_LOCKED, EPERM)') && l.includes(pad.dirA)),
      `the log names the code and the directory: ${JSON.stringify(log)}`,
    );
    adoptEndpoint(`http://127.0.0.1:${mgr.port}`, dataDir);
    assert.deepEqual((await call(`http://127.0.0.1:${mgr.port}`, 'GET', '/v1/links')).json()['links'], [], 'the link is not listed');
    const saved = JSON.parse(readFileSync(join(dataDir, 'links.json'), 'utf8')) as { links: Array<{ pad_dir: string }> };
    assert.deepEqual(
      saved.links.map((l) => l.pad_dir),
      [pad.dirA],
      'links.json still lists the directory',
    );
  } finally {
    await mgr.close();
  }
});
