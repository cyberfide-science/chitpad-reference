// REQ-DRL-03: one witness lying and one offline together, the session's stated success criterion.
// w5 is not running and w3 is the scripted liar that denies every ATTEST_REQ.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { byOutcome, makeDoc, World } from '../support/harness.ts';

let world: World;
let docPath: string;
let act = '';

before(async () => {
  world = await World.create({ slices: 256, witnesses: { w3: { byz: 'deny' }, w5: 'offline' } });
  docPath = world.writeFile('D.bin', makeDoc(2000));
});
after(async () => {
  await world?.close();
});

test('REQ-DRL-03 Signing, verification and dispute all succeed: signing exits 0', async () => {
  const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
  assert.equal(signed.code, 0, JSON.stringify(signed.json));
  assert.equal(signed.json.recorded, 4);
  act = signed.json.act_id as string;
});

test('REQ-DRL-03 verify with --doc D is CONFIRMED with receipts 3', async () => {
  const r = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', act, '--doc', docPath]);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.result, 'CONFIRMED');
  assert.equal(r.json.receipts, 3);
  assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, 'NO_RECORD');
  assert.equal(byOutcome(r.json.witnesses, 'w5').outcome, 'UNREACHABLE');
});

test('REQ-DRL-03 dispute with --doc D is UPHELD with match 3 and unreachable 1', async () => {
  const r = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', act, '--doc', docPath]);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.result, 'UPHELD');
  assert.equal(r.json.match, 3);
  assert.equal(r.json.unreachable, 1);
});
