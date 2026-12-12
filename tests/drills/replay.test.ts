// REQ-DRL-05 as amended by D-SLC-06: a message is replayed, to a witness and from a witness to a person, through real
// pad managers. The first replay is answered with an authenticated stale notice and costs one slice; a further replay
// costs nothing (REQ-LNK-15, ledger C-15).
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { encodeMessage } from '@chitpad/link';
import { makeDoc, padCall, postFrame, readRecordFile, World } from '../support/harness.ts';

let world: World;
const D = makeDoc(2000);

before(async () => {
  world = await World.create({ slices: 256 });
});
after(async () => {
  await world?.close();
});

test('REQ-DRL-05 Replay of a request to a witness: a stale notice costing one slice, one record, receive counter and rejects unchanged, link ACTIVE; a third copy costs nothing', async () => {
  const url = world.witnessUrls.get('w1') as string;
  const assent = encodeMessage({ name: 'ASSENT', meta: { act_id: 'alice:1', signer: 'alice', counterparty: 'bob' }, doc: D });
  const sent = await world.padPort('alice').send('alice.w1.1', assent.type, false, assent.body);
  assert.ok(sent.ok);
  const first = await postFrame(url, sent.frame);
  assert.equal(first.status, 200, 'w1 accepts the frame the first time');
  assert.ok((await world.padPort('alice').receive('alice.w1.1', first.body)).ok);

  const before = await world.link('w1', 'alice.w1.1');
  const replay = await postFrame(url, sent.frame);
  assert.equal(replay.status, 200, 'the replay is answered with a stale notice');
  assert.equal(replay.json, null, 'a frame, not an error');

  const after = await world.link('w1', 'alice.w1.1');
  assert.deepEqual(
    [after.rx_next, after.rejects, after.status],
    [before.rx_next, before.rejects, 'ACTIVE'],
    'receive counter, reject count and status are what they were',
  );
  assert.equal((after.tx_next as number) - (before.tx_next as number), 1, 'exactly one slice of the send half was spent, on the notice');
  assert.deepEqual(readdirSync(join(world.witnessDataDir('w1'), 'records', 'act')), [encodeURIComponent('alice:1')], 'exactly one record');
  assert.notEqual(readRecordFile(world, 'w1', 'alice:1'), null);

  // The notice is a link frame from w1 and alice's pad manager accepts it as a harmless one: STALE_NOTICE, link ACTIVE.
  const judged = await world.padPort('alice').receive('alice.w1.1', replay.body);
  assert.equal(judged.ok, false);
  assert.deepEqual([(judged as { status: number }).status, (judged as { code: string }).code], [409, 'STALE_NOTICE']);
  assert.equal((await world.link('alice', 'alice.w1.1')).status, 'ACTIVE');

  // A third copy: the same notice, byte for byte, and no further slice.
  const third = await postFrame(url, sent.frame);
  assert.equal(third.status, 200);
  assert.deepEqual(third.body, replay.body, 'the same notice, byte for byte');
  assert.equal((await world.link('w1', 'alice.w1.1')).tx_next, after.tx_next, 'no further slice was spent');
});

test('REQ-DRL-05 Replay of a witness\'s answer to a person: 409 STALE_COUNTER with a notice frame at bob\'s pad manager, link ACTIVE', async () => {
  const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D.bin', D)]);
  assert.equal(signed.code, 0, JSON.stringify(signed.json));
  const act = signed.json.act_id as string;

  const url = world.witnessUrls.get('w1') as string;
  const req = encodeMessage({ name: 'ATTEST_REQ', meta: { act_id: act, signer: 'alice', n: 1 }, doc: new Uint8Array(0) });
  const sent = await world.padPort('bob').send('bob.w1.1', req.type, false, req.body);
  assert.ok(sent.ok);
  const answer = await postFrame(url, sent.frame);
  assert.equal(answer.status, 200);
  const accepted = await world.padPort('bob').receive('bob.w1.1', answer.body);
  assert.ok(accepted.ok, 'bob\'s pad manager accepts the ATTESTATION the first time');

  const before = await world.link('bob', 'bob.w1.1');
  const raw = await padCall(world.padmgrDataDir('bob'), 'POST', '/v1/links/bob.w1.1/receive', { body: answer.body });
  assert.equal(raw.status, 409);
  const body = raw.json() as { error: string; detail: { notice_frame?: unknown } };
  assert.equal(body.error, 'STALE_COUNTER');
  assert.equal(typeof body.detail.notice_frame, 'string', 'with a notice frame');
  const after = await world.link('bob', 'bob.w1.1');
  assert.equal(after.status, 'ACTIVE');
  assert.equal(after.rx_next, before.rx_next, 'the receive counter did not move');
  assert.equal((after.tx_next as number) - (before.tx_next as number), 1, 'bob spent one slice, on the notice');
});
