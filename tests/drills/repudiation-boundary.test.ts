// REQ-DRL-14 (D-SLC-15, G3): the repudiation boundary of ledger C-10, end to end, with k = 3 receipts. Alice signs while w4 and
// w5 are not running, so exactly w1, w2 and w3 hold the act. A witness "turns" when its node is stopped and the scripted liar
// in mode `deny` is started on that witness's pad manager and port. w4 and w5 are started again and never saw the act, so
// they answer NO_RECORD honestly. Each scenario starts a fresh world (the Background is repeated in each).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byOutcome, makeDoc, World } from '../support/harness.ts';

const D = makeDoc(2000);

interface Staged {
  world: World;
  docPath: string;
  act: string;
}

async function staged(body: (s: Staged) => Promise<void>): Promise<void> {
  const world = await World.create({ slices: 256, witnesses: { w4: 'offline', w5: 'offline' } });
  try {
    const docPath = world.writeFile('D.bin', D);
    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));
    assert.equal(signed.json.recorded, 3);
    const act = signed.json.act_id as string;

    await world.startWitness('w4', { withPadmgr: true });
    await world.startWitness('w5', { withPadmgr: true });
    const verified = await verify(world, docPath, act);
    assert.equal(verified.code, 0, JSON.stringify(verified.json));
    assert.equal(verified.json.result, 'CONFIRMED');
    assert.equal(verified.json.receipts, 3);
    await body({ world, docPath, act });
  } finally {
    await world.close();
  }
}

function verify(world: World, docPath: string, act: string) {
  return world.chitpad('bob', ['verify', '--signer', 'alice', '--act', act, '--doc', docPath]);
}
function dispute(world: World, docPath: string, act: string) {
  return world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', act, '--doc', docPath]);
}
/** The witness turns: its node stops and the scripted liar answers every ATTEST_REQ with NO_RECORD on its pad manager and port. */
async function turn(world: World, w: string): Promise<void> {
  await world.stopWitness(w);
  await world.startWitness(w, { byz: 'deny' });
}

test('REQ-DRL-14 One corrupt issuer of three: verify is PENDING with receipts 2 (exit 1); the dispute is UPHELD with match 2, unreachable 0', async () => {
  await staged(async ({ world, docPath, act }) => {
    await turn(world, 'w3');
    const v = await verify(world, docPath, act);
    assert.equal(v.code, 1, JSON.stringify(v.json));
    assert.equal(v.json.result, 'PENDING');
    assert.equal(v.json.receipts, 2);
    assert.equal(byOutcome(v.json.witnesses, 'w3').outcome, 'NO_RECORD');

    const d = await dispute(world, docPath, act);
    assert.equal(d.code, 0, JSON.stringify(d.json));
    assert.equal(d.json.result, 'UPHELD');
    assert.equal(d.json.match, 2);
    assert.equal(d.json.unreachable, 0);
    for (const w of ['w3', 'w4', 'w5']) assert.equal(byOutcome(d.json.witnesses, w).outcome, 'NO_RECORD');
  });
});

test('REQ-DRL-14 One corrupt issuer and one issuer offline: the dispute is INCONCLUSIVE (match 1, unreachable 1), never REFUTED', async () => {
  await staged(async ({ world, docPath, act }) => {
    await turn(world, 'w3');
    await world.stopWitness('w1', true);
    const d = await dispute(world, docPath, act);
    assert.equal(d.code, 1, JSON.stringify(d.json));
    assert.equal(d.json.result, 'INCONCLUSIVE');
    assert.equal(d.json.match, 1);
    assert.equal(d.json.unreachable, 1);
  });
});

test('REQ-DRL-14 Two corrupt issuers of three, that is k - 1 (the stated limit): the dispute is REFUTED with match 1, unreachable 0', async () => {
  await staged(async ({ world, docPath, act }) => {
    await turn(world, 'w2');
    await turn(world, 'w3');
    const d = await dispute(world, docPath, act);
    assert.equal(d.code, 1, JSON.stringify(d.json));
    assert.equal(d.json.result, 'REFUTED');
    assert.equal(d.json.match, 1);
    assert.equal(d.json.unreachable, 0);
  });
});
