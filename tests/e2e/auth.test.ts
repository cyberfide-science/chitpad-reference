// REQ-WIT-05 "Nobody asserted" and "A session cannot be reused", with real processes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { WITNESSES, World } from '../support/harness.ts';
import type { WitnessEntry } from '../support/harness.ts';

let world: World;

before(async () => {
  world = await World.create({ slices: 256 });
});
after(async () => {
  await world?.close();
});

async function bobTxNext(): Promise<number[]> {
  return await Promise.all(WITNESSES.map(async (w) => (await world.link('bob', world.linkId('bob', w))).tx_next as number));
}

test('REQ-WIT-05 Opening a session: opened 5, every row OPENED, and each witness holds an OPEN record for alice under bob\'s link', async () => {
  const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
  assert.equal(opened.code, 0, JSON.stringify(opened.json));
  const session = opened.json.session as string;
  assert.match(session, /^bob:[0-9]+$/);
  assert.equal(opened.json.opened, 5);
  assert.deepEqual((opened.json.witnesses as WitnessEntry[]).map((e) => e.result), Array(5).fill('OPENED'));
  for (const w of WITNESSES) {
    const file = join(world.witnessDataDir(w), 'records', 'session', encodeURIComponent(world.linkId('bob', w)), encodeURIComponent(session));
    assert.equal(readFileSync(file, 'utf8'), '{"state":"OPEN","prover":"alice"}', w);
  }
});

test('REQ-WIT-05 Nobody asserted: NOT_AUTHENTICATED, vouches 0, exit 1', async () => {
  const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
  const session = opened.json.session as string;
  const checked = await world.chitpad('bob', ['auth-check', '--session', session]);
  assert.equal(checked.code, 1, JSON.stringify(checked.json));
  assert.equal(checked.json.result, 'NOT_AUTHENTICATED');
  assert.equal(checked.json.vouches, 0);
});

test('REQ-WIT-05 A session cannot be reused: the second check is NOT_AUTHENTICATED and spends no pad', async () => {
  const session = (await world.chitpad('bob', ['auth-open', '--prover', 'alice'])).json.session as string;
  assert.equal((await world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', session])).code, 0);
  const first = await world.chitpad('bob', ['auth-check', '--session', session]);
  assert.equal(first.json.result, 'AUTHENTICATED');
  assert.equal(first.code, 0);

  const before = await bobTxNext();
  const second = await world.chitpad('bob', ['auth-check', '--session', session]);
  assert.equal(second.code, 1, JSON.stringify(second.json));
  assert.equal(second.json.result, 'NOT_AUTHENTICATED');
  assert.equal(second.json.reason, 'SESSION_NOT_OPEN');
  assert.equal(second.json.vouches, 0);
  assert.deepEqual(second.json.witnesses, []);
  assert.deepEqual(await bobTxNext(), before, 'no witness was contacted, so no slice was spent');
});

test('REQ-WIT-05 an unknown session is NOT_AUTHENTICATED without contacting any witness', async () => {
  const before = await bobTxNext();
  const r = await world.chitpad('bob', ['auth-check', '--session', 'bob:999']);
  assert.equal(r.code, 1);
  assert.equal(r.json.result, 'NOT_AUTHENTICATED');
  assert.equal(r.json.reason, 'SESSION_NOT_OPEN');
  assert.deepEqual(await bobTxNext(), before);
});
