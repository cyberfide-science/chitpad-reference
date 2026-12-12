// REQ-DRL-16 (D-SLC-19, lane A, CANON-0005): answers kept back from an earlier run do not count. The liars are
// tests/support/byzantine-witness.ts in mode replay-first: honest, but every answer after the first of its type repeats the
// first answer's meta with its old n. Everything else is the real processes. Each scenario starts a fresh world.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { byOutcome, makeDoc, World } from '../support/harness.ts';

const D = makeDoc(2000);
const LIARS = ['w1', 'w2', 'w3', 'w4'];

async function inWorld(body: (world: World, docPath: string, act: string) => Promise<void>): Promise<void> {
  const world = await World.create({ slices: 256, witnesses: { w1: { byz: 'replay-first' }, w2: { byz: 'replay-first' }, w3: { byz: 'replay-first' }, w4: { byz: 'replay-first' } } });
  try {
    // Background: alice's next act id is A, and bob asks about it before alice signs.
    const path = join(world.clientDir('alice'), 'seq.json');
    const taken = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { act: number }).act : 0;
    const act = `alice:${taken + 1}`;
    const docPath = world.writeFile('D.bin', D);
    const before = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', act]);
    assert.equal(before.code, 1, JSON.stringify(before.json));
    assert.equal(before.json.result, 'PENDING');
    assert.equal(before.json.receipts, 0);
    for (const w of [...LIARS, 'w5']) assert.equal(byOutcome(before.json.witnesses, w).outcome, 'NO_RECORD', w);
    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));
    assert.equal(signed.json.act_id, act);
    assert.equal(signed.json.recorded, 5);
    await body(world, docPath, act);
  } finally {
    await world.close();
  }
}

test('REQ-DRL-16 A kept-back answer does not count in a dispute', async () => {
  await inWorld(async (world, docPath, act) => {
    const r = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', act, '--doc', docPath]);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.json.result, 'INCONCLUSIVE');
    assert.equal(r.json.match, 1);
    assert.equal(r.json.unreachable, 4);
    for (const w of LIARS) {
      const row = byOutcome(r.json.witnesses, w);
      assert.deepEqual([row.outcome, row.hint], ['UNREACHABLE', 'BAD_ECHO'], w);
    }
    assert.equal(byOutcome(r.json.witnesses, 'w5').outcome, 'MATCH');
  });
});

test('REQ-DRL-16 A kept-back answer does not count in a verify', async () => {
  await inWorld(async (world, docPath, act) => {
    const r = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', act, '--doc', docPath]);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.json.result, 'PENDING');
    assert.equal(r.json.receipts, 1);
    for (const w of LIARS) {
      const row = byOutcome(r.json.witnesses, w);
      assert.deepEqual([row.outcome, row.hint], ['UNREACHABLE', 'BAD_ECHO'], w);
    }
  });
});
