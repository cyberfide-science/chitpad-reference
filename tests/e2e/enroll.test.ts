// REQ-WIT-04 "Mismatched pad copies fail enrollment": alice's copy of the pad with w2 has one byte of slice 0 of
// b2a.pad changed; the HELLO exchange is what proves both copies match.
import assert from 'node:assert/strict';
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { World } from '../support/harness.ts';
import type { WitnessEntry } from '../support/harness.ts';

let world: World;

before(async () => {
  world = await World.create({
    slices: 256,
    afterProvision: (w) => {
      const fd = openSync(join(w.padDir('alice', 'w2', 'person'), 'b2a.pad'), 'r+');
      try {
        const one = new Uint8Array(1);
        readSync(fd, one, 0, 1, 0);
        one[0] = (one[0] as number) ^ 0x01;
        writeSync(fd, one, 0, 1, 0);
      } finally {
        closeSync(fd);
      }
    },
  });
});
after(async () => {
  await world?.close();
});

test('REQ-WIT-04 Mismatched pad copies fail enrollment: w2 enrolled false, the others true, exit 1', async () => {
  const r = await world.chitpad('alice', ['enroll-confirm']);
  assert.equal(r.code, 1, JSON.stringify(r.json));
  const entries = r.json.witnesses as WitnessEntry[];
  assert.equal(entries.length, 5);
  assert.deepEqual(
    entries.map((e) => [e.id, e.enrolled]),
    [['w1', true], ['w2', false], ['w3', true], ['w4', true], ['w5', true]],
  );
});

test('the person whose pads match is unaffected: bob enrolls with all five', async () => {
  const r = await world.chitpad('bob', ['enroll-confirm']);
  assert.equal(r.code, 0, JSON.stringify(r.json));
});
