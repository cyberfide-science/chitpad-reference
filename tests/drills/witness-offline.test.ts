// REQ-DRL-02 (one witness offline throughout) and REQ-WIT-09 "One witness down does not block the rest".
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { byOutcome, makeDoc, World } from '../support/harness.ts';

let world: World;
let docPath: string;
const D = makeDoc(2000);

before(async () => {
  world = await World.create({ slices: 256, witnesses: { w5: 'offline' } });
  docPath = world.writeFile('D.bin', D);
});
after(async () => {
  await world?.close();
});

test('REQ-DRL-02 and REQ-WIT-09: w5 is not running; signing reports recorded 4 within 15 seconds, w5 UNREACHABLE, exit 0', async () => {
  const started = Date.now();
  const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
  assert.equal(signed.code, 0, JSON.stringify(signed.json));
  assert.equal(signed.json.recorded, 4);
  assert.equal(byOutcome(signed.json.witnesses, 'w5').result, 'UNREACHABLE');
  for (const w of ['w1', 'w2', 'w3', 'w4']) assert.equal(byOutcome(signed.json.witnesses, w).result, 'RECORDED');

  const act = signed.json.act_id as string;
  const verified = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', act]);
  assert.equal(verified.code, 0, JSON.stringify(verified.json));
  assert.equal(verified.json.result, 'CONFIRMED');
  assert.equal(verified.json.receipts, 4);
  assert.equal(byOutcome(verified.json.witnesses, 'w5').outcome, 'UNREACHABLE');

  const disputed = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', act, '--doc', docPath]);
  assert.equal(disputed.code, 0, JSON.stringify(disputed.json));
  assert.equal(disputed.json.result, 'UPHELD');
  assert.equal(disputed.json.match, 4);
  assert.equal(disputed.json.unreachable, 1);
});
