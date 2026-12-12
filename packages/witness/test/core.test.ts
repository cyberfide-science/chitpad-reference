// Witness core, through handle() with the fake pad port. REQ-WIT-02, 03, 04, 05, 06, 07.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, decodeMessage, encodeMessage } from '@chitpad/link';
import { sameBytes } from '@chitpad/link';
import { decodeRecord, handle } from '../src/index.ts';
import type { AnyMessage } from '@chitpad/link';
import { Network, seededBytes } from './support.ts';

const WITNESSES = ['w1', 'w2', 'w3', 'w4', 'w5'];

function network(): Network {
  return new Network(['alice', 'bob', 'carol'], WITNESSES);
}

const assent = (actId: string, signer: string, counterparty: string, doc: Uint8Array): AnyMessage => ({
  name: 'ASSENT',
  meta: { act_id: actId, signer, counterparty },
  doc,
});

const attest = (actId: string, signer: string, n = 1): AnyMessage => ({ name: 'ATTEST_REQ', meta: { act_id: actId, signer, n }, doc: new Uint8Array(0) });

function answer(r: Awaited<ReturnType<Network['ask']>>): AnyMessage {
  assert.equal(r.ok, true, `expected an authenticated answer, got ${JSON.stringify(r)}`);
  return (r as { ok: true; message: AnyMessage }).message;
}

function rawBody(meta: string, declaredLen?: number, doc = new Uint8Array(0)): Uint8Array {
  const m = new TextEncoder().encode(meta);
  const out = new Uint8Array(4 + m.length + doc.length);
  new DataView(out.buffer).setUint32(0, declaredLen ?? m.length, false);
  out.set(m, 4);
  out.set(doc, 4 + m.length);
  return out;
}

const goodMeta = { act_id: 'alice:1', signer: 'alice', counterparty: 'bob' };

test('Health', async () => {
  const net = network();
  const response = await handle(new Request('http://127.0.0.1/health'), net.rig('w1').ports);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', witness: 'w1' });
});

test('Invalid body is rejected with an authenticated answer (10 examples)', async () => {
  const defects: [string, Uint8Array][] = [
    ['3 bytes long', new Uint8Array([1, 2, 3])],
    ['meta_len of 5,000', rawBody(' '.repeat(5000), 5000)],
    ['meta_len larger than the body', rawBody(JSON.stringify(goodMeta), 9999)],
    ['meta that is not JSON', rawBody('not json')],
    ['meta that is a JSON array', rawBody('["a"]')],
    ['meta of 4,096 bytes of nested "["', rawBody('['.repeat(4096))],
    ['meta missing "counterparty"', rawBody(JSON.stringify({ act_id: 'alice:1', signer: 'alice' }))],
    ['meta with an extra key "note"', rawBody(JSON.stringify({ ...goodMeta, note: 'x' }))],
    ['act_id "alice:" with no sequence', rawBody(JSON.stringify({ ...goodMeta, act_id: 'alice:' }))],
    ['signer "Alice" with an uppercase letter', rawBody(JSON.stringify({ ...goodMeta, signer: 'Alice' }))],
  ];
  for (const [defect, body] of defects) {
    const net = network();
    const r = answer(await net.askRaw('alice', 'w1', 0x20, body));
    assert.equal(r.name, 'REJECTED', defect);
    assert.equal((r.meta as { reason: string }).reason, 'BAD_BODY', defect);
    assert.equal(net.rig('w1').records.map.size, 0, `${defect}: nothing recorded`);
  }
});

test('Unknown type', async () => {
  const net = network();
  const r = answer(await net.askRaw('alice', 'w1', 0x55, new Uint8Array(0)));
  assert.equal(r.name, 'REJECTED');
  assert.equal((r.meta as { reason: string }).reason, 'UNKNOWN_TYPE');
});

test('A type only a witness sends is not handled', async () => {
  const net = network();
  const r = answer(await net.askRaw('alice', 'w1', 0x11, rawBody(JSON.stringify({ n: 1, witness: 'w1' }))));
  assert.equal((r.meta as { reason: string }).reason, 'UNKNOWN_TYPE');
});

test('HELLO is answered with HELLO_ACK echoing n and naming the witness', async () => {
  const net = network();
  const r = answer(await net.ask('alice', 'w2', { name: 'HELLO', meta: { n: 7 }, doc: new Uint8Array(0) }));
  assert.deepEqual(r, { name: 'HELLO_ACK', meta: { n: 7, witness: 'w2' }, doc: new Uint8Array(0) });
});

test('Unenrolled link is refused', async () => {
  const net = new Network(['alice', 'bob', 'mallory'], WITNESSES);
  // The pad exists on both sides, but w1's enrollment table has been told nothing about it.
  const rig = net.rig('w1');
  rig.enrollment.links.delete('mallory.w1.1');
  const r = await net.askRaw('mallory', 'w1', 0x10, rawBody('{"n":1}'));
  assert.equal(r.ok, false);
  assert.equal((r as { status: number }).status, 404);
  assert.equal((r as { error?: string }).error, 'UNKNOWN_LINK');
});

test('Re-sending the same act is idempotent', async () => {
  const net = network();
  const doc = seededBytes(2000, 5);
  const first = answer(await net.ask('alice', 'w1', assent('alice:1', 'alice', 'bob', doc)));
  assert.equal(first.name, 'ASSENT_ACK');
  assert.equal((first.meta as { status: string }).status, 'RECORDED');
  const again = answer(await net.ask('alice', 'w1', assent('alice:1', 'alice', 'bob', doc)));
  const m = again.meta as { status: string; rx_seq: number };
  assert.equal(m.status, 'DUPLICATE');
  assert.equal(m.rx_seq, (first.meta as { rx_seq: number }).rx_seq);
  assert.equal([...net.rig('w1').records.map.keys()].filter((k) => k.startsWith('act/')).length, 1);
});

test('Same act id with a different document', async () => {
  const net = network();
  const d = seededBytes(2000, 5);
  const d2 = seededBytes(2000, 6);
  await net.ask('alice', 'w1', assent('alice:1', 'alice', 'bob', d));
  const r = answer(await net.ask('alice', 'w1', assent('alice:1', 'alice', 'bob', d2)));
  assert.equal((r.meta as { status: string }).status, 'CONFLICT');
  const stored = decodeRecord(net.rig('w1').records.map.get('act/alice:1') as Uint8Array);
  assert.ok(sameBytes(stored.doc, d));
  const attestation = answer(await net.ask('bob', 'w1', attest('alice:1', 'alice')));
  assert.equal((attestation.meta as { conflicts: number }).conflicts, 1);
  assert.ok(sameBytes(attestation.doc, d));
});

test('Assent that the witness must refuse (4 examples)', async () => {
  const cases: [string, AnyMessage, string][] = [
    ['signer "bob"', assent('alice:1', 'bob', 'bob', new Uint8Array(1)), 'NOT_SENDER'],
    ['act_id "bob:1"', assent('bob:1', 'alice', 'bob', new Uint8Array(1)), 'BAD_ACT_ID'],
    ['counterparty "alice"', assent('alice:1', 'alice', 'alice', new Uint8Array(1)), 'SELF_COUNTERPARTY'],
    ['counterparty "carol" (unknown)', assent('alice:1', 'alice', 'carol', new Uint8Array(1)), 'UNKNOWN_COUNTERPARTY'],
  ];
  for (const [defect, message, reason] of cases) {
    const net = network();
    // "carol" is unknown at this witness: take her out of w1's table (her pad stays, so only the table says so).
    net.rig('w1').enrollment.current.delete('carol');
    const r = answer(await net.ask('alice', 'w1', message));
    assert.equal(r.name, 'ASSENT_ACK', defect);
    const m = r.meta as { status: string; reason: string; rx_seq: number | null };
    assert.equal(m.status, 'REJECTED', defect);
    assert.equal(m.reason, reason, defect);
    assert.equal(m.rx_seq, null, defect);
    assert.equal(net.rig('w1').records.map.size, 0, `${defect}: nothing recorded`);
  }
});

test('A third party learns nothing, and neither does a party about an act that does not exist', async () => {
  const net = network();
  const doc = seededBytes(300, 9);
  await net.ask('alice', 'w1', assent('alice:1', 'alice', 'bob', doc));
  const third = answer(await net.ask('carol', 'w1', attest('alice:1', 'alice')));
  const none = answer(await net.ask('bob', 'w1', attest('alice:2', 'alice')));
  for (const r of [third, none]) {
    const m = r.meta as { status: string; rx_seq: number | null };
    assert.equal(m.status, 'NO_RECORD');
    assert.equal(m.rx_seq, null);
    assert.equal(r.doc.length, 0);
  }
  const signer = answer(await net.ask('alice', 'w1', attest('alice:1', 'alice')));
  const bob = answer(await net.ask('bob', 'w1', attest('alice:1', 'alice')));
  for (const r of [signer, bob]) {
    assert.equal((r.meta as { status: string }).status, 'RECORDED');
    assert.ok(sameBytes(r.doc, doc));
  }
});

const none = new Uint8Array(0);
const openMsg = (session: string, prover: string): AnyMessage => ({ name: 'AUTH_OPEN', meta: { session, prover }, doc: none });
const assertMsg = (session: string, prover: string, verifier: string, n = 1): AnyMessage => ({
  name: 'AUTH_ASSERT',
  meta: { session, prover, verifier, n },
  doc: none,
});
const vouchMsg = (session: string, prover: string, n = 1): AnyMessage => ({ name: 'VOUCH_REQ', meta: { session, prover, n }, doc: none });
const statusOf = (m: AnyMessage): string => (m.meta as { status: string }).status;
const reasonOf = (m: AnyMessage): string | null => (m.meta as { reason: string | null }).reason;

/** Sends on a chosen link epoch, which `Network.ask` does not (it always uses epoch 1). */
async function askOnEpoch(net: Network, person: string, witness: string, epoch: number, message: AnyMessage): Promise<AnyMessage> {
  const id = net.linkId(person, witness, epoch);
  const { type, body } = encodeMessage(message);
  const sent = await net.pad(person).send(id, type, false, body);
  assert.ok(sent.ok);
  const response = await net.post(witness, (sent as { frame: Uint8Array }).frame);
  assert.equal(response.status, 200);
  const received = await net.pad(person).receive(id, new Uint8Array(await response.arrayBuffer()));
  assert.ok(received.ok);
  const decoded = decodeMessage((received as { type: number }).type, (received as { body: Uint8Array }).body);
  assert.ok(decoded.ok);
  return (decoded as { message: AnyMessage }).message;
}

const open = async (net: Network, session = 'bob:7', prover = 'alice', witness = 'w1'): Promise<AnyMessage> =>
  answer(await net.ask('bob', witness, openMsg(session, prover)));

test('An assertion is not a signature', async () => {
  const net = network();
  await open(net);
  const ack = answer(await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob')));
  assert.equal(statusOf(ack), 'RECORDED');
  const r = answer(await net.ask('bob', 'w1', attest('alice:7', 'alice')));
  assert.equal(statusOf(r), 'NO_RECORD');
});

test('Only the named verifier gets the vouch', async () => {
  const net = network();
  await open(net);
  await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob'));
  // Another enrolled person has no record under their own link, and a different prover names nothing.
  assert.equal(statusOf(answer(await net.ask('carol', 'w1', vouchMsg('bob:7', 'alice')))), 'NO_ASSERTION');
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'carol')))), 'NO_ASSERTION');
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice')))), 'ASSERTED');
});

test('AUTH_ASSERT refusals', async () => {
  const net = network();
  await open(net, 'bob:1');
  const reasonFor = async (m: AnyMessage) => reasonOf(answer(await net.ask('alice', 'w1', m)));
  assert.equal(await reasonFor(assertMsg('bob:1', 'bob', 'bob')), 'NOT_SENDER');
  assert.equal(await reasonFor(assertMsg('carol:1', 'alice', 'bob')), 'BAD_SESSION');
  assert.equal(await reasonFor(assertMsg('dave:1', 'alice', 'dave')), 'UNKNOWN_VERIFIER');
  assert.equal(await reasonFor(assertMsg('bob:1', 'alice', 'bob')), null);
});

test('Opening a session writes one OPEN record under the verifier link', async () => {
  const net = network();
  const ack = await open(net);
  assert.deepEqual(ack, { name: 'OPEN_ACK', meta: { session: 'bob:7', prover: 'alice', witness: 'w1', status: 'OPENED', reason: null }, doc: none });
  const stored = net.rig('w1').records.map.get('session/bob.w1.1/bob:7');
  assert.equal(new TextDecoder().decode(stored), '{"state":"OPEN","prover":"alice"}');
});

test('An assertion before the session is opened is refused', async () => {
  const net = network();
  const ack = answer(await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob')));
  assert.equal(statusOf(ack), 'REJECTED');
  assert.equal(reasonOf(ack), 'NOT_OPEN');
  assert.equal(net.rig('w1').records.map.size, 0, 'nothing is written');
  // The refusal also blocks a vouch afterwards: opening later finds no assertion.
  await open(net);
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice')))), 'NO_ASSERTION');
});

test('A vouch is never given for a session that is only open', async () => {
  const net = network();
  await open(net);
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice')))), 'NO_ASSERTION');
});

test('Opening twice is answered the same', async () => {
  const net = network();
  await open(net);
  const before = new Map(net.rig('w1').records.map);
  assert.equal(statusOf(await open(net)), 'OPENED');
  assert.deepEqual(net.rig('w1').records.map, before, 'nothing is written');
  const other = await open(net, 'bob:7', 'carol');
  assert.equal(statusOf(other), 'REJECTED');
  assert.equal(reasonOf(other), 'SESSION_EXISTS');
  // An asserted session is no longer open for a retry of the opening either.
  await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob'));
  assert.equal(reasonOf(await open(net)), 'SESSION_EXISTS');
});

test('Opening is refused for another verifier\'s session or an unknown prover', async () => {
  const net = network();
  const wrongOwner = await open(net, 'carol:7');
  assert.equal(reasonOf(wrongOwner), 'BAD_SESSION');
  const unknown = await open(net, 'bob:7', 'mallory');
  assert.equal(reasonOf(unknown), 'UNKNOWN_PROVER');
  assert.equal(net.rig('w1').records.map.size, 0, 'nothing is written');
});

test('A vouch is given for one run only', async () => {
  const net = network();
  await open(net);
  await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob'));
  const first = answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice', 40)));
  assert.equal(statusOf(first), 'ASSERTED');
  assert.equal((first.meta as { n: number }).n, 40);
  const second = answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice', 41)));
  assert.equal(statusOf(second), 'NO_ASSERTION');
  assert.equal((second.meta as { n: number }).n, 41);
  assert.equal(
    new TextDecoder().decode(net.rig('w1').records.map.get('session/bob.w1.1/bob:7')),
    '{"state":"VOUCHED","prover":"alice","prover_link":"alice.w1.1","n":40}',
  );
});

test('The run\'s own retry still gets the vouch', async () => {
  const net = network();
  await open(net);
  await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob'));
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice', 40)))), 'ASSERTED');
  const again = answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice', 40)));
  assert.equal(statusOf(again), 'ASSERTED');
  assert.equal((again.meta as { n: number }).n, 40);
});

test('An assertion does not survive the prover\'s re-enrollment', async () => {
  const net = network();
  await open(net);
  await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob'));
  net.link('alice', 'w1', 2);
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice')))), 'NO_ASSERTION');
});

test('A re-enrolled verifier does not meet an old session', async () => {
  const net = network();
  await open(net);
  await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob'));
  assert.equal(statusOf(answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice', 3)))), 'ASSERTED');
  net.link('bob', 'w1', 2);
  const reopened = await askOnEpoch(net, 'bob', 'w1', 2, openMsg('bob:7', 'alice'));
  assert.equal(statusOf(reopened), 'OPENED');
});

test('AUTH_ASSERT is answered over the prover link only once recorded, and a second prover link is refused', async () => {
  const net = network();
  await open(net);
  assert.equal(statusOf(answer(await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob', 5)))), 'RECORDED');
  assert.equal(statusOf(answer(await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob', 6)))), 'RECORDED', 'a second run by the prover');
  net.link('alice', 'w1', 2);
  const refused = await askOnEpoch(net, 'alice', 'w1', 2, assertMsg('bob:7', 'alice', 'bob', 7));
  assert.equal(reasonOf(refused), 'NOT_OPEN');
});

test('Every answer that has n carries the request\'s n', async () => {
  const net = network();
  await open(net);
  assert.equal((answer(await net.ask('alice', 'w1', assertMsg('bob:7', 'alice', 'bob', 11))).meta as { n: number }).n, 11);
  assert.equal((answer(await net.ask('bob', 'w1', vouchMsg('bob:7', 'alice', 12))).meta as { n: number }).n, 12);
  await net.ask('alice', 'w1', assent('alice:1', 'alice', 'bob', seededBytes(10, 1)));
  assert.equal((answer(await net.ask('bob', 'w1', attest('alice:1', 'alice', 13))).meta as { n: number }).n, 13);
  assert.equal((answer(await net.ask('carol', 'w1', attest('alice:1', 'alice', 14))).meta as { n: number }).n, 14, 'NO_RECORD too');
});

test('A frame the witness cannot authenticate costs no pad and is an HTTP error', async () => {
  const net = network();
  const sent = await net.pad('alice').send('alice.w1.1', 0x10, false, rawBody('{"n":1}'));
  assert.ok(sent.ok);
  const frame = (sent as { frame: Uint8Array }).frame.slice();
  frame[frame.length - 1] = (frame[frame.length - 1] ?? 0) ^ 1;
  const before = net.pad('w1').tx('alice.w1.1');
  const response = await net.post('w1', frame);
  assert.equal(response.status, 401);
  assert.equal(((await response.json()) as { error: string }).error, 'BAD_TAG');
  assert.equal(net.pad('w1').tx('alice.w1.1'), before);
});

test('A replayed frame is answered with a stale notice that costs one slice; a further replay costs nothing (REQ-LNK-15)', async () => {
  const net = network();
  const sent = await net.pad('alice').send('alice.w1.1', 0x10, false, rawBody('{"n":1}'));
  const frame = (sent as { frame: Uint8Array }).frame;
  assert.equal((await net.post('w1', frame)).status, 200);
  const before = net.pad('w1').tx('alice.w1.1');
  const rxBefore = net.pad('w1').rx('alice.w1.1');
  const again = await net.post('w1', frame);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get('content-type'), 'application/octet-stream');
  const notice = new Uint8Array(await again.arrayBuffer());
  assert.equal(net.pad('w1').tx('alice.w1.1'), before + 1, 'the notice costs one slice');
  assert.equal(net.pad('w1').rx('alice.w1.1'), rxBefore, 'a replay moves no receive counter');
  for (let i = 0; i < 5; i++) {
    const third = await net.post('w1', frame);
    assert.equal(third.status, 200);
    assert.deepEqual(new Uint8Array(await third.arrayBuffer()), notice, 'the same notice, byte for byte');
  }
  assert.equal(net.pad('w1').tx('alice.w1.1'), before + 1, 'further replays cost nothing');
});

test('A request body over MAX_AUTH_BYTES + 16 is 413', async () => {
  const net = network();
  const big = new Uint8Array(16_777_216 + 17);
  const response = await net.post('w1', big);
  assert.equal(response.status, 413);
  const declared = await handle(
    new Request('http://127.0.0.1/v1/frames', { method: 'POST', body: new Uint8Array(4), headers: { 'content-length': '99999999' } }),
    net.rig('w1').ports,
  );
  assert.equal(declared.status, 413);
});

test('A gap is logged as one JSON line', async () => {
  const net = network();
  // Alice's pad hands out a frame she never delivers, so the witness sees counter 1 first.
  await net.pad('alice').send('alice.w1.1', 0x10, false, rawBody('{"n":1}'));
  const r = answer(await net.ask('alice', 'w1', { name: 'HELLO', meta: { n: 2 }, doc: new Uint8Array(0) }));
  assert.equal(r.name, 'HELLO_ACK');
  assert.deepEqual(net.rig('w1').logs.map((l) => JSON.parse(l)), [{ event: 'gap', link_id: 'alice.w1.1', slices: 1 }]);
});

test('A clone frame at an already used counter is answered with the stale notice, which alice consumes without a fork', async () => {
  const net = network();
  const clone = net.pad('alice').storages.get('alice.w1.1')?.clonePad();
  assert.ok(clone);
  await net.ask('alice', 'w1', { name: 'HELLO', meta: { n: 1 }, doc: new Uint8Array(0) });
  // The clone sends from the same counter: a stale counter, which is refused without an alarm.
  const cloneEngine = createEngine(clone);
  const first = cloneEngine.send(0x10, false, rawBody('{"n":9}'));
  assert.ok(first.ok);
  const stale = await net.post('w1', first.frame);
  assert.equal(stale.status, 200);
  const notice = new Uint8Array(await stale.arrayBuffer());
  // The notice states what the witness really accepted: alice's own last frame. Nothing is forked.
  const consumed = await net.pad('alice').receive('alice.w1.1', notice);
  assert.equal(consumed.ok, false);
  assert.equal(consumed.ok === false && consumed.code, 'STALE_NOTICE');
});

test('Pad manager refusals map to witness responses (14 examples)', async () => {
  const alarm = new Uint8Array([7, 7, 7]);
  const toBase64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
  const refusals: [string, 'receive' | 'send', { status: number; code: string; detail: unknown }, number, string | null][] = [
    ['409 CLONE_DETECTED with an alarm frame', 'receive', { status: 409, code: 'CLONE_DETECTED', detail: { alarm_frame: toBase64(alarm) } }, 200, null],
    ['409 CLONE_DETECTED without an alarm frame', 'receive', { status: 409, code: 'CLONE_DETECTED', detail: { alarm_frame: null } }, 423, 'LINK_NOT_ACTIVE'],
    ['409 PEER_ALARM', 'receive', { status: 409, code: 'PEER_ALARM', detail: {} }, 423, 'LINK_NOT_ACTIVE'],
    ['423 ERASED_SLICE', 'receive', { status: 423, code: 'ERASED_SLICE', detail: {} }, 423, 'LINK_NOT_ACTIVE'],
    ['423 LINK_NOT_ACTIVE', 'receive', { status: 423, code: 'LINK_NOT_ACTIVE', detail: {} }, 423, 'LINK_NOT_ACTIVE'],
    ['404 UNKNOWN_LINK', 'receive', { status: 404, code: 'UNKNOWN_LINK', detail: {} }, 503, 'PADMGR_UNAVAILABLE'],
    ['500 INVALID_STATE', 'receive', { status: 500, code: 'INVALID_STATE', detail: {} }, 503, 'PADMGR_UNAVAILABLE'],
    ['500 INTERNAL', 'receive', { status: 500, code: 'INTERNAL', detail: {} }, 503, 'PADMGR_UNAVAILABLE'],
    ['no connection', 'receive', { status: 0, code: 'PADMGR_UNAVAILABLE', detail: {} }, 503, 'PADMGR_UNAVAILABLE'],
    ['409 STALE_COUNTER with a notice frame', 'receive', { status: 409, code: 'STALE_COUNTER', detail: { rx_next: 3, notice_frame: toBase64(alarm) } }, 200, null],
    ['409 STALE_COUNTER without a notice frame', 'receive', { status: 409, code: 'STALE_COUNTER', detail: { rx_next: 3, notice_frame: null } }, 409, 'STALE_COUNTER'],
    ['409 STALE_NOTICE', 'receive', { status: 409, code: 'STALE_NOTICE', detail: { rx_next: 3 } }, 409, 'STALE_NOTICE'],
    ['409 NOTICE_REFUSED', 'receive', { status: 409, code: 'NOTICE_REFUSED', detail: {} }, 409, 'NOTICE_REFUSED'],
    // The witness's own 507 (D-SLC-15, G4): the pad manager refuses the reply's send for lack of slices (REQ-WIT-03 step 6).
    ['507 PAD_EXHAUSTED', 'send', { status: 507, code: 'PAD_EXHAUSTED', detail: {} }, 507, 'PAD_EXHAUSTED'],
  ];
  for (const [name, call, failure, status, code] of refusals) {
    const net = network();
    const sent = await net.pad('alice').send('alice.w1.1', 0x10, false, new Uint8Array(4));
    assert.ok(sent.ok);
    const base = net.rig('w1').ports;
    const refused = async () => ({ ok: false as const, ...failure });
    // A `receive` row refuses the witness's receive call; a `send` row lets the receive succeed and refuses the send of the answer.
    const ports =
      call === 'receive'
        ? { ...base, pad: { send: base.pad.send.bind(base.pad), receive: refused } }
        : { ...base, pad: { send: refused, receive: base.pad.receive.bind(base.pad) } };
    const response = await handle(new Request('http://127.0.0.1/v1/frames', { method: 'POST', body: sent.frame }), ports);
    assert.equal(response.status, status, name);
    if (code === null) assert.deepEqual(new Uint8Array(await response.arrayBuffer()), alarm, name);
    else assert.equal(((await response.json()) as { error: string }).error, code, name);
  }
});

test('Routes: NOT_FOUND and METHOD_NOT_ALLOWED', async () => {
  const net = network();
  const ports = net.rig('w1').ports;
  const get = await handle(new Request('http://127.0.0.1/v1/frames'), ports);
  assert.deepEqual([get.status, ((await get.json()) as { error: string }).error], [405, 'METHOD_NOT_ALLOWED']);
  const other = await handle(new Request('http://127.0.0.1/elsewhere'), ports);
  assert.deepEqual([other.status, ((await other.json()) as { error: string }).error], [404, 'NOT_FOUND']);
});
