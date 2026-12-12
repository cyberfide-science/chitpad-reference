// REQ-WIT-09 "One retry after a lost reply" and "No retry after an authentication failure". The misbehaving witness
// is the scripted program of tests/support/byzantine-witness.ts, holding w3's real pads through a real pad manager.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { byOutcome, makeDoc, World } from '../support/harness.ts';
import type { ByzMode } from '../support/byzantine-witness.ts';

async function signWith(mode: ByzMode): Promise<{ world: World; before: number; after: number; json: Record<string, unknown>; code: number | null }> {
  const world = await World.create({ slices: 256, witnesses: { w3: { byz: mode } } });
  try {
    const before = (await world.link('alice', 'alice.w3.1')).tx_next as number;
    const doc = world.writeFile('D.bin', makeDoc(2000));
    const r = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', doc]);
    const after = (await world.link('alice', 'alice.w3.1')).tx_next as number;
    return { world, before, after, json: r.json, code: r.code };
  } catch (error) {
    await world.close();
    throw error;
  }
}

test('REQ-WIT-09 One retry after a lost reply: DUPLICATE, and alice\'s link with the witness advanced by 2', async () => {
  const r = await signWith('drop-first-reply');
  try {
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(byOutcome(r.json.witnesses, 'w3').result, 'DUPLICATE');
    assert.equal(r.after - r.before, 2);
    assert.equal(r.json.recorded, 5);
  } finally {
    await r.world.close();
  }
});

test('REQ-WIT-09 No retry after an authentication failure: UNREACHABLE, and the link advanced by 1', async () => {
  const r = await signWith('bad-tag');
  try {
    assert.equal(r.code, 0, JSON.stringify(r.json));
    const w3 = byOutcome(r.json.witnesses, 'w3');
    assert.equal(w3.result, 'UNREACHABLE');
    assert.equal(w3.hint, 'BAD_TAG');
    assert.equal(r.after - r.before, 1);
    assert.equal(r.json.recorded, 4);
  } finally {
    await r.world.close();
  }
});
