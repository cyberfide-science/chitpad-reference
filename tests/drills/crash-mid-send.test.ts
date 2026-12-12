// REQ-DRL-06: a frame is created, the sender dies before transmitting, the pad manager is killed without warning and
// restarted. The same property as REQ-LNK-12, with real processes.
import assert from 'node:assert/strict';
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { encodeMessage } from '@chitpad/link';
import { byOutcome, listLinks, makeDoc, WITNESSES, World } from '../support/harness.ts';

let world: World;

before(async () => {
  world = await World.create({ slices: 256 });
});
after(async () => {
  await world?.close();
});

function sliceOnDisk(padDir: string, half: string, index: number): Uint8Array {
  const fd = openSync(join(padDir, half), 'r');
  try {
    const out = new Uint8Array(32);
    readSync(fd, out, 0, 32, index * 32);
    return out;
  } finally {
    closeSync(fd);
  }
}

test('REQ-DRL-06 Frame created, sender dies before transmitting', async () => {
  // The drill asks alice's pad manager for an ASSENT frame to w1 at counter C and discards the frame.
  const assent = encodeMessage({ name: 'ASSENT', meta: { act_id: 'alice:77', signer: 'alice', counterparty: 'bob' }, doc: makeDoc(100) });
  const lost = await world.padPort('alice').send('alice.w1.1', assent.type, false, assent.body);
  assert.ok(lost.ok);
  const C = lost.counter;
  assert.equal(C, 0);

  // alice's pad manager is killed without warning and restarted.
  await world.killPadmgr('alice');
  await world.restartPadmgr('alice');

  // alice signs document D for bob.
  const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D.bin', makeDoc(2000))]);
  assert.equal(signed.code, 0, JSON.stringify(signed.json));

  // alice's frame to w1 used a counter greater than C, and w1 answers RECORDED.
  const aliceLink = await world.link('alice', 'alice.w1.1');
  assert.equal(aliceLink.tx_next, C + 2, 'the signing frame used counter C + 1; no slice was reused');
  assert.equal(byOutcome(signed.json.witnesses, 'w1').result, 'RECORDED');

  // w1 logs a gap event with slices 1.
  const gaps = (world.witnessProcs.get('w1')?.out ?? '')
    .split('\n')
    .filter((line) => line.startsWith('{"event":"gap"'))
    .map((line) => JSON.parse(line) as { event: string; link_id: string; slices: number });
  assert.deepEqual(gaps, [{ event: 'gap', link_id: 'alice.w1.1', slices: 1 }]);

  // Slice C of alice's send half is zero on disk.
  assert.deepEqual(sliceOnDisk(world.padDir('alice', 'w1', 'person'), 'a2b.pad', C), new Uint8Array(32));

  // No link is SUSPECT_CLONE, at any of the seven pad managers.
  for (const party of ['alice', 'bob', ...WITNESSES]) {
    for (const l of await listLinks(world.padmgrDataDir(party))) assert.equal(l.status, 'ACTIVE', `${party}: ${l.link_id}`);
  }
});
