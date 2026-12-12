// REQ-DRL-15 (D-SLC-19, lane A, CANON-0003): an assertion made before the session was opened is refused, and what it costs
// in liveness when witnesses refuse to open. The liars are tests/support/byzantine-witness.ts in mode open-refuse; everything
// else is the real processes. Each scenario starts a fresh world.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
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

/** Bob's next session id: his seq.json `session` value plus one (REQ-DRL-15). */
function nextSession(world: World): string {
  const path = join(world.clientDir('bob'), 'seq.json');
  const taken = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { session: number }).session : 0;
  return `bob:${taken + 1}`;
}

const assertFor = (world: World, session: string) => world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', session]);
const checkOf = (world: World, session: string) => world.chitpad('bob', ['auth-check', '--session', session]);

test('REQ-DRL-15 An assertion made before the session is opened is refused', async () => {
  await inWorld({}, async (world) => {
    const session = nextSession(world);
    const early = await assertFor(world, session);
    assert.equal(early.code, 1, JSON.stringify(early.json));
    assert.equal(early.json.recorded, 0);
    for (const w of WITNESSES) {
      const row = byOutcome(early.json.witnesses, w);
      assert.deepEqual([row.result, row.reason], ['REJECTED', 'NOT_OPEN'], w);
    }

    const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
    assert.equal(opened.code, 0, JSON.stringify(opened.json));
    assert.equal(opened.json.session, session);
    assert.equal(opened.json.opened, 5);

    const premature = await checkOf(world, session);
    assert.equal(premature.code, 1, JSON.stringify(premature.json));
    assert.equal(premature.json.result, 'NOT_AUTHENTICATED');
    assert.equal(premature.json.vouches, 0);

    const asserted = await assertFor(world, session);
    assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 5);

    const checked = await checkOf(world, session);
    assert.equal(checked.code, 0, JSON.stringify(checked.json));
    assert.equal(checked.json.result, 'AUTHENTICATED');
    assert.equal(checked.json.vouches, 5);
  });
});

test('REQ-DRL-15 Two witnesses that refuse to open do not stop authentication', async () => {
  await inWorld({ witnesses: { w1: { byz: 'open-refuse' }, w2: { byz: 'open-refuse' } } }, async (world) => {
    const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
    assert.equal(opened.code, 0, JSON.stringify(opened.json));
    assert.equal(opened.json.opened, 3);
    for (const w of ['w1', 'w2']) {
      const row = byOutcome(opened.json.witnesses, w);
      assert.deepEqual([row.result, row.reason], ['REJECTED', 'SESSION_EXISTS'], w);
    }
    const session = opened.json.session as string;

    const asserted = await assertFor(world, session);
    assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 3);
    for (const w of ['w1', 'w2']) {
      const row = byOutcome(asserted.json.witnesses, w);
      assert.deepEqual([row.result, row.reason], ['REJECTED', 'NOT_OPEN'], w);
    }

    const checked = await checkOf(world, session);
    assert.equal(checked.code, 0, JSON.stringify(checked.json));
    assert.equal(checked.json.result, 'AUTHENTICATED');
    assert.equal(checked.json.vouches, 3);
  });
});

test('REQ-DRL-15 Three witnesses that refuse to open block authentication', async () => {
  await inWorld({ witnesses: { w1: { byz: 'open-refuse' }, w2: { byz: 'open-refuse' }, w3: { byz: 'open-refuse' } } }, async (world) => {
    const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
    assert.equal(opened.code, 1, JSON.stringify(opened.json));
    assert.equal(opened.json.opened, 2);
    const session = opened.json.session as string;

    const asserted = await assertFor(world, session);
    assert.equal(asserted.code, 1, JSON.stringify(asserted.json));
    assert.equal(asserted.json.recorded, 2);

    const checked = await checkOf(world, session);
    assert.equal(checked.code, 1, JSON.stringify(checked.json));
    assert.equal(checked.json.result, 'NOT_AUTHENTICATED');
    assert.equal(checked.json.vouches, 2);
  });
});
