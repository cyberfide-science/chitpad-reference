// REQ-DRL-01: a witness lies. The liar is tests/support/byzantine-witness.ts: w3, holding its real pads through a real
// pad manager. Every scenario runs against a fresh world of seven pad managers, five witnesses, alice and bob.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byOutcome, makeDoc, World } from '../support/harness.ts';
import type { WorldOptions } from '../support/harness.ts';

const D = makeDoc(2000);
const F = makeDoc(777, 3);

async function inWorld(options: WorldOptions, body: (world: World, docPath: string) => Promise<void>): Promise<void> {
  const world = await World.create({ slices: 256, ...options });
  try {
    await body(world, world.writeFile('D.bin', D));
  } finally {
    await world.close();
  }
}

test('REQ-DRL-01 Liar alters the document in its receipt: CONFIRMED with receipts 4, conflict_seen true, w3 RECORDED in a different group', async () => {
  await inWorld({ witnesses: { w3: { byz: 'alter' } } }, async (world, docPath) => {
    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));
    const act = signed.json.act_id as string;
    const r = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', act, '--doc', docPath]);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.result, 'CONFIRMED');
    assert.equal(r.json.receipts, 4);
    assert.equal(r.json.conflict_seen, true);
    assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, 'RECORDED');
    for (const w of ['w1', 'w2', 'w4', 'w5']) assert.equal(byOutcome(r.json.witnesses, w).outcome, 'RECORDED');

    // The altered answer is a different document, not an agreement: a dispute for D counts it as DIFFERENT.
    const d = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', act, '--doc', docPath]);
    assert.equal(byOutcome(d.json.witnesses, 'w3').outcome, 'DIFFERENT');
    assert.equal(d.json.match, 4);
  });
});

test('REQ-DRL-01 Liar denies in a dispute: UPHELD with match 4', async () => {
  await inWorld({ witnesses: { w3: { byz: 'deny' } } }, async (world, docPath) => {
    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));
    const r = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', signed.json.act_id as string, '--doc', docPath]);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.result, 'UPHELD');
    assert.equal(r.json.match, 4);
    assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, 'NO_RECORD');
  });
});

test('REQ-DRL-01 Liar invents an act: verify is PENDING with receipts 1 and the dispute is REFUTED with match 1', async () => {
  await inWorld({ witnesses: { w3: { byz: 'invent', act: 'alice:9', doc: F } } }, async (world) => {
    const fPath = world.writeFile('F.bin', F);
    const v = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', 'alice:9']);
    assert.equal(v.code, 1, JSON.stringify(v.json));
    assert.equal(v.json.result, 'PENDING');
    assert.equal(v.json.receipts, 1);

    const d = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', 'alice:9', '--doc', fPath]);
    assert.equal(d.code, 1, JSON.stringify(d.json));
    assert.equal(d.json.result, 'REFUTED');
    assert.equal(d.json.match, 1);
  });
});

test('REQ-DRL-01 Liar stays silent: signing reports recorded 4 and exit 0', async () => {
  await inWorld({ witnesses: { w3: { byz: 'silent' } } }, async (world, docPath) => {
    const started = Date.now();
    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));
    assert.equal(signed.json.recorded, 4);
    assert.equal(byOutcome(signed.json.witnesses, 'w3').result, 'UNREACHABLE');
    assert.ok(Date.now() - started < 30_000, 'one silent witness does not hold the command beyond its timeouts');
  });
});
