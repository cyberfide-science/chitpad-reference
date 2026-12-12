// REQ-WIT-03 "Unauthenticated input costs the witness at most one slice" (D-SLC-06): 100 frames with invalid tags cost
// the witness nothing, and 100 replays of an old valid frame cost exactly one slice and all return the same notice.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { encodeMessage } from '@chitpad/link';
import { postFrame, World } from '../support/harness.ts';

let world: World;
const LINK = 'alice.w1.1';

before(async () => {
  world = await World.create({ slices: 512 });
});
after(async () => {
  await world?.close();
});

async function helloFrame(n: number): Promise<Uint8Array> {
  const hello = encodeMessage({ name: 'HELLO', meta: { n }, doc: new Uint8Array(0) });
  const sent = await world.padPort('alice').send(LINK, hello.type, false, hello.body);
  assert.ok(sent.ok, 'alice\'s pad manager produced the frame');
  return sent.frame;
}

test('REQ-WIT-03 Unauthenticated input costs the witness at most one slice: 100 bad tags cost nothing, 100 replays cost exactly one', async () => {
  const url = world.witnessUrls.get('w1') as string;
  const old = await helloFrame(1);
  const accepted = await postFrame(url, old);
  assert.equal(accepted.status, 200, 'the first, genuine frame is answered');
  const received = await world.padPort('alice').receive(LINK, accepted.body);
  assert.ok(received.ok, 'alice accepts the genuine reply');

  const next = await helloFrame(2); // created, not yet delivered
  const T = (await world.link('w1', LINK)).tx_next as number;
  assert.equal(typeof T, 'number');

  // First half: 100 frames with invalid tags, each an HTTP error with a JSON body, and not one slice spent.
  for (let i = 0; i < 100; i++) {
    const forged = next.slice();
    forged[forged.length - 1 - (i % 16)] = (forged[forged.length - 1 - (i % 16)] as number) ^ (1 << (i % 8));
    const r = await postFrame(url, forged);
    assert.notEqual(r.json, null, `forged frame ${i}: the answer is a JSON error`);
    assert.deepEqual([r.status, r.json?.error], [401, 'BAD_TAG'], `forged frame ${i}`);
  }
  const afterForged = await world.link('w1', LINK);
  assert.equal(afterForged.tx_next, T, 'the witness spent no slice on frames with invalid tags');
  assert.equal(afterForged.status, 'ACTIVE');

  // Second half: 100 replays of the old frame, every one a 200 carrying the same notice, and exactly one slice spent.
  const first = await postFrame(url, old);
  assert.equal(first.status, 200);
  assert.equal(first.json, null, 'the answer is a frame, not an error');
  for (let i = 1; i < 100; i++) {
    const r = await postFrame(url, old);
    assert.equal(r.status, 200, `replay ${i}`);
    assert.deepEqual(r.body, first.body, `replay ${i}: the same notice, byte for byte`);
  }
  const afterReplays = await world.link('w1', LINK);
  assert.equal(afterReplays.tx_next, T + 1, 'the 100 replays cost exactly one slice');
  assert.equal(afterReplays.status, 'ACTIVE');

  // The link is undamaged: the genuine frame that was held back is still accepted and answered.
  assert.equal((await postFrame(url, next)).status, 200);
});
