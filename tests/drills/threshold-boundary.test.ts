// REQ-DRL-07: the threshold boundary. Two colluding witnesses (w2 and w3, the scripted liar in `invent` mode) can
// frame a signer in a dispute (UPHELD, match 2) and cannot forge a confirmation (PENDING, receipts 2).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { makeDoc, World } from '../support/harness.ts';

const F = makeDoc(500, 5);
let world: World;
let fPath: string;

before(async () => {
  world = await World.create({
    slices: 256,
    witnesses: { w2: { byz: 'invent', act: 'alice:9', doc: F }, w3: { byz: 'invent', act: 'alice:9', doc: F } },
  });
  fPath = world.writeFile('F.bin', F);
});
after(async () => {
  await world?.close();
});

test('REQ-DRL-07 Two colluding witnesses cannot forge a confirmation: verify is PENDING with receipts 2', async () => {
  const r = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', 'alice:9']);
  assert.equal(r.code, 1, JSON.stringify(r.json));
  assert.equal(r.json.result, 'PENDING');
  assert.equal(r.json.receipts, 2);
});

test('REQ-DRL-07 Two colluding witnesses can frame a signer in a dispute: UPHELD with match 2 (the stated limit, ledger C-09)', async () => {
  const r = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', 'alice:9', '--doc', fPath]);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.result, 'UPHELD');
  assert.equal(r.json.match, 2);
});
