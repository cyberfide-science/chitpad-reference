// REQ-DRL-08: a clone jumps the counter. Before the authenticated stale notice (REQ-LNK-15) this showed a blind spot; it now
// shows the alarm, in both scenarios. The clone is the adversary's copy, so the drill edits that copy's state.json directly.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeMessage } from '@chitpad/link';
import { byOutcome, cloneLink, linkOf, makeDoc, postFrame, World } from '../support/harness.ts';
import type { Clone } from '../support/harness.ts';

const LINK = 'alice.w1.1';
const SLICES = 256;

/** The clone sends w1 a HELLO, which w1 answers (spending a slice) and the clone's pad manager accepts. */
async function cloneHello(clone: Clone, w1Url: string): Promise<void> {
  const hello = encodeMessage({ name: 'HELLO', meta: { n: 1 }, doc: new Uint8Array(0) });
  const sent = await clone.port.send(LINK, hello.type, false, hello.body);
  assert.ok(sent.ok, 'the clone\'s pad manager produced the frame');
  const answered = await postFrame(w1Url, sent.frame);
  assert.equal(answered.status, 200, 'w1 answers the clone\'s HELLO');
  assert.ok((await clone.port.receive(LINK, answered.body)).ok, 'the clone accepts the answer');
}

test('REQ-DRL-08 A clone at the last slice is detected by the genuine holder', async () => {
  const world = await World.create({ slices: SLICES });
  try {
    const w1Url = world.witnessUrls.get('w1') as string;
    // The clone's state is edited so that its next counter is the last slice of the half.
    const clone = await cloneLink(world, 'alice', world.padDir('alice', 'w1', 'person'), 'jump-last', (state) => {
      state.tx.next = SLICES - 1;
    });
    await cloneHello(clone, w1Url);
    assert.equal((await world.link('w1', LINK)).rx_next, SLICES, 'w1 accepted the frame at the last slice');
    const w1Before = (await world.link('w1', LINK)).tx_next as number;

    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D.bin', makeDoc(2000))]);

    assert.deepEqual(signed.json.suspect_clone, [LINK], 'alice\'s output lists the link under suspect_clone');
    assert.equal(byOutcome(signed.json.witnesses, 'w1').result, 'UNREACHABLE');
    assert.equal(byOutcome(signed.json.witnesses, 'w1').link_status, 'SUSPECT_CLONE');
    assert.equal((await world.link('alice', LINK)).status, 'SUSPECT_CLONE', 'alice\'s pad manager reports SUSPECT_CLONE');
    assert.equal(((await world.link('w1', LINK)).tx_next as number) - w1Before, 1, 'w1 spent exactly one more slice of its send half, on the notice');
    assert.equal(signed.json.recorded, 4);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));
  } finally {
    await world.close();
  }
});

test('REQ-DRL-08 A clone that jumps part of the way stops both sides', async () => {
  const world = await World.create({ slices: SLICES });
  try {
    const w1Url = world.witnessUrls.get('w1') as string;
    const alice = (await world.link('alice', LINK)).tx_next as number;
    const clone = await cloneLink(world, 'alice', world.padDir('alice', 'w1', 'person'), 'jump-100', (state) => {
      state.tx.next = alice + 100;
    });
    await cloneHello(clone, w1Url);
    assert.equal((await world.link('w1', LINK)).rx_next, alice + 101, 'w1 accepted the frame 100 slices ahead');

    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D.bin', makeDoc(2000))]);
    assert.deepEqual(signed.json.suspect_clone, [LINK]);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));

    assert.equal((await world.link('alice', LINK)).status, 'SUSPECT_CLONE');
    assert.equal((await world.link('w1', LINK)).status, 'SUSPECT_CLONE', 'the alarm reached w1, which stopped as well');

    // Every later request on that link, from alice or from the clone, is refused with 423 LINK_NOT_ACTIVE.
    const aliceAgain = await world.padPort('alice').send(LINK, 0x10, false, new Uint8Array(4));
    assert.equal(aliceAgain.ok, false);
    assert.deepEqual([(aliceAgain as { status: number }).status, (aliceAgain as { code: string }).code], [423, 'LINK_NOT_ACTIVE']);
    const hello = encodeMessage({ name: 'HELLO', meta: { n: 2 }, doc: new Uint8Array(0) });
    const fromClone = await clone.port.send(LINK, hello.type, false, hello.body);
    assert.ok(fromClone.ok, 'the clone\'s own pad manager has no reason to stop');
    const refused = await postFrame(w1Url, fromClone.frame);
    assert.deepEqual([refused.status, refused.json?.error], [423, 'LINK_NOT_ACTIVE']);
    assert.equal((await linkOf(clone.dataDir, LINK)).status, 'ACTIVE', 'the clone itself still looks active to itself');
  } finally {
    await world.close();
  }
});
