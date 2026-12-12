// REQ-DRL-11 to REQ-DRL-13 (D-SLC-15, G2): authentication with lying, colluding and offline witnesses. The liars are
// tests/support/byzantine-witness.ts in its authentication modes (vouch-invent, vouch-deny, vouch-stale); everything else is
// the real processes. In every scenario bob's session comes from `chitpad auth-open --prover alice`, run by bob.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { byOutcome, WITNESSES, World } from '../support/harness.ts';
import type { WorldOptions } from '../support/harness.ts';

async function inWorld(options: WorldOptions, body: (world: World) => Promise<void>): Promise<void> {
  const world = await World.create({ slices: 256, ...options });
  try {
    await body(world);
  } finally {
    await world.close();
  }
}

async function openSession(world: World): Promise<string> {
  const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
  assert.equal(opened.code, 0, JSON.stringify(opened.json));
  return opened.json.session as string;
}

async function bobTxNext(world: World): Promise<number[]> {
  return await Promise.all(WITNESSES.map(async (w) => (await world.link('bob', world.linkId('bob', w))).tx_next as number));
}

const ASSERTED = 'ASSERTED';
const NONE = 'NO_ASSERTION';

// ---- REQ-DRL-11 ----

test('REQ-DRL-11 Liar vouches for a session never asserted: NOT_AUTHENTICATED, vouches 1, w3 ASSERTED, the other four NO_ASSERTION', async () => {
  await inWorld({ witnesses: { w3: { byz: 'vouch-invent' } } }, async (world) => {
    const session = await openSession(world);
    const r = await world.chitpad('bob', ['auth-check', '--session', session]);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.json.result, 'NOT_AUTHENTICATED');
    assert.equal(r.json.vouches, 1);
    assert.equal(r.json.session, session);
    assert.deepEqual(r.json.suspect_clone, []);
    assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, ASSERTED);
    for (const w of ['w1', 'w2', 'w4', 'w5']) assert.equal(byOutcome(r.json.witnesses, w).outcome, NONE);
  });
});

test('REQ-DRL-11 Liar denies an assertion: assert recorded 5 and exit 0; check AUTHENTICATED with vouches 4, w3 NO_ASSERTION', async () => {
  await inWorld({ witnesses: { w3: { byz: 'vouch-deny' } } }, async (world) => {
    const session = await openSession(world);
    const asserted = await world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', session]);
    assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 5);
    for (const w of WITNESSES) assert.equal(byOutcome(asserted.json.witnesses, w).result, 'RECORDED');

    const r = await world.chitpad('bob', ['auth-check', '--session', session]);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.result, 'AUTHENTICATED');
    assert.equal(r.json.vouches, 4);
    assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, NONE);
  });
});

// The last two scenarios of REQ-DRL-11 share one world: the second starts at the state the first ends in.
describe('REQ-DRL-11 stale vouch, then the closed session', () => {
  let world: World;
  let s1 = '';
  let noted: number[] = [];

  before(async () => {
    world = await World.create({ slices: 256, witnesses: { w3: { byz: 'vouch-stale' } } });
  });
  after(async () => {
    await world?.close();
  });

  test('REQ-DRL-11 A vouch for another session does not count: NOT_AUTHENTICATED, vouches 0, w3 UNREACHABLE with hint BAD_ECHO', async () => {
    // S1: asserted by alice, checked by bob: AUTHENTICATED (w3's stale answer names S1, which is the session asked).
    s1 = await openSession(world);
    const asserted = await world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', s1]);
    assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 5);
    const first = await world.chitpad('bob', ['auth-check', '--session', s1]);
    assert.equal(first.code, 0, JSON.stringify(first.json));
    assert.equal(first.json.result, 'AUTHENTICATED');

    // S2: never asserted. w3 still vouches, but for S1.
    const s2 = await openSession(world);
    assert.notEqual(s2, s1);
    const r = await world.chitpad('bob', ['auth-check', '--session', s2]);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.json.result, 'NOT_AUTHENTICATED');
    assert.equal(r.json.vouches, 0);
    const w3 = byOutcome(r.json.witnesses, 'w3');
    assert.equal(w3.outcome, 'UNREACHABLE');
    assert.equal(w3.hint, 'BAD_ECHO');
    for (const w of ['w1', 'w2', 'w4', 'w5']) assert.equal(byOutcome(r.json.witnesses, w).outcome, NONE);
    noted = await bobTxNext(world);
  });

  test('REQ-DRL-11 A closed session is not asked about again: SESSION_NOT_OPEN, no witness contacted, no slice spent', async () => {
    assert.ok(s1 !== '' && noted.length === WITNESSES.length, 'the previous scenario ran');
    const again = await world.chitpad('bob', ['auth-check', '--session', s1]);
    assert.equal(again.code, 1, JSON.stringify(again.json));
    assert.equal(again.json.result, 'NOT_AUTHENTICATED');
    assert.equal(again.json.reason, 'SESSION_NOT_OPEN');
    assert.equal(again.json.vouches, 0);
    assert.deepEqual(again.json.witnesses, []);
    assert.deepEqual(again.json.suspect_clone, []);
    assert.deepEqual(await bobTxNext(world), noted, 'no link of bob has a higher send counter than noted');
  });
});

// ---- REQ-DRL-12 ----

test('REQ-DRL-12 Two colluding witnesses cannot authenticate: NOT_AUTHENTICATED, vouches 2', async () => {
  await inWorld({ witnesses: { w2: { byz: 'vouch-invent' }, w3: { byz: 'vouch-invent' } } }, async (world) => {
    const session = await openSession(world);
    const r = await world.chitpad('bob', ['auth-check', '--session', session]);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.json.result, 'NOT_AUTHENTICATED');
    assert.equal(r.json.vouches, 2);
    assert.equal(byOutcome(r.json.witnesses, 'w2').outcome, ASSERTED);
    assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, ASSERTED);
  });
});

test('REQ-DRL-12 Three colluding witnesses can authenticate (the stated limit): AUTHENTICATED, vouches 3', async () => {
  await inWorld({ witnesses: { w1: { byz: 'vouch-invent' }, w2: { byz: 'vouch-invent' }, w3: { byz: 'vouch-invent' } } }, async (world) => {
    const session = await openSession(world);
    const r = await world.chitpad('bob', ['auth-check', '--session', session]);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.result, 'AUTHENTICATED');
    assert.equal(r.json.vouches, 3);
  });
});

test('REQ-DRL-12 Three witnesses that deny block authentication (the limit on liveness): assert recorded 5, check NOT_AUTHENTICATED with vouches 2', async () => {
  await inWorld({ witnesses: { w1: { byz: 'vouch-deny' }, w2: { byz: 'vouch-deny' }, w3: { byz: 'vouch-deny' } } }, async (world) => {
    const session = await openSession(world);
    const asserted = await world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', session]);
    assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 5);
    const r = await world.chitpad('bob', ['auth-check', '--session', session]);
    assert.equal(r.code, 1, JSON.stringify(r.json));
    assert.equal(r.json.result, 'NOT_AUTHENTICATED');
    assert.equal(r.json.vouches, 2);
  });
});

// ---- REQ-DRL-13 ----

test('REQ-DRL-13 Authentication with one witness lying and one offline: assert recorded 4 (w5 UNREACHABLE), check AUTHENTICATED with vouches 3', async () => {
  await inWorld({ witnesses: { w3: { byz: 'vouch-deny' }, w5: 'offline' } }, async (world) => {
    // auth-open exits 0 under the same faults (ledger C-12, D-SLC-19): four witnesses open the session, w5 is down.
    const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
    assert.equal(opened.code, 0, JSON.stringify(opened.json));
    assert.equal(opened.json.opened, 4);
    assert.equal(byOutcome(opened.json.witnesses, 'w5').result, 'UNREACHABLE');
    const session = opened.json.session as string;
    const asserted = await world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', session]);
    assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 4);
    assert.equal(byOutcome(asserted.json.witnesses, 'w5').result, 'UNREACHABLE');

    const r = await world.chitpad('bob', ['auth-check', '--session', session]);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(r.json.result, 'AUTHENTICATED');
    assert.equal(r.json.vouches, 3);
    assert.equal(byOutcome(r.json.witnesses, 'w3').outcome, NONE);
    assert.equal(byOutcome(r.json.witnesses, 'w5').outcome, 'UNREACHABLE');
  });
});
