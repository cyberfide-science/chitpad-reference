// REQ-LNK-02.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tagsEqual } from '../src/index.ts';
import { randomBytes } from './support.ts';

test('REQ-LNK-02 equal tags', () => {
  const t = randomBytes(16, 1);
  assert.equal(tagsEqual(t, t.slice()), true);
});

test('REQ-LNK-02 a single differing bit at any position is detected', () => {
  for (const [byte, bit] of [[0, 0], [7, 3], [15, 7]] as const) {
    const a = randomBytes(16, 2);
    const b = a.slice();
    b[byte] = (b[byte] as number) ^ (1 << bit);
    assert.equal(tagsEqual(a, b), false, `byte ${byte} bit ${bit}`);
  }
});

test('REQ-LNK-02 all 128 single-bit differences are detected', () => {
  const a = randomBytes(16, 3);
  let detected = 0;
  for (let i = 0; i < 128; i++) {
    const b = a.slice();
    b[i >> 3] = (b[i >> 3] as number) ^ (1 << (i & 7));
    if (!tagsEqual(a, b)) detected++;
  }
  assert.equal(detected, 128);
});

test('REQ-LNK-02 tags of the wrong length are refused', () => {
  assert.throws(() => tagsEqual(new Uint8Array(15), new Uint8Array(16)), RangeError);
});
