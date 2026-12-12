// REQ-LNK-03.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEngine,
  encodeFrame,
  ENTROPY_CLASS_UNKNOWN_WARNING,
  MAX_AUTH_BYTES,
  MAX_BODY_BYTES,
  parseFrame,
  peekHeader,
  PLACEHOLDER_ENTROPY_WARNING,
  REJECT_LIMIT,
  SLICE_BYTES,
} from '../src/index.ts';
import { MemoryStorage } from './memory-storage.ts';
import type { FrameHeader } from '../src/index.ts';
import { body, LINK_ID, metaFor, newLink, ok, randomBytes, randomPad } from './support.ts';

const N = LINK_ID.length;

test('REQ-LNK-03 encode then parse round trip', () => {
  const payload = body(100);
  const header: FrameHeader = {
    sealed: true,
    type: 0xa5,
    dir: 1,
    linkId: 'alice.w1.9999',
    counter: 0x01020304,
    prev: { counter: 0x01020300, tag: randomBytes(16, 5) },
    bodyLen: 100,
  };
  const tag = randomBytes(16, 6);
  const frame = encodeFrame(header, payload, tag);
  assert.equal(frame.length, 36 + header.linkId.length + 100 + 16);
  assert.deepEqual([...frame.subarray(0, 4)], [0x43, 0x48, 0x50, 0x31]);
  assert.equal(frame[4], 0b11);
  assert.deepEqual([...frame.subarray(8 + header.linkId.length, 12 + header.linkId.length)], [1, 2, 3, 4]); // big-endian
  const parsed = parseFrame(frame);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.header, header);
  assert.deepEqual(parsed.body, payload);
  assert.deepEqual(parsed.tag, tag);
  const peeked = peekHeader(frame);
  assert.ok(peeked.ok);
  assert.deepEqual(peeked.header, header);
});

test('REQ-LNK-03 a header without prev round-trips with HAS_PREV clear', () => {
  const header: FrameHeader = { sealed: false, type: 0x01, dir: 0, linkId: 'a.b.1', counter: 0, prev: null, bodyLen: 0 };
  const frame = encodeFrame(header, new Uint8Array(0));
  assert.equal(frame[4], 0);
  const parsed = parseFrame(frame);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.header, header);
});

test('REQ-LNK-03 malformed frame is rejected before any pad access', () => {
  const link = newLink();
  ok(link.b.receive(ok(link.a.send(0x10, false, body(10))).frame)); // so the next frame carries prev
  const valid = ok(link.a.send(0x10, false, body(100))).frame;
  const mutations: Array<[string, (f: Uint8Array) => Uint8Array]> = [
    ['first magic byte changed', (f) => { f[0] = 0x44; return f; }],
    ['flag bit 2 set', (f) => { f[4] = (f[4] as number) | 4; return f; }],
    ['link_id_len set to 0', (f) => { f[7] = 0; return f; }],
    ['link_id_len set to 65', (f) => { f[7] = 65; return f; }],
    ['link_id containing an uppercase letter', (f) => { f[8] = 0x41; return f; }],
    ['body_len one more than the bytes present', (f) => { f[32 + N + 3] = (f[32 + N + 3] as number) + 1; return f; }],
    ['one extra byte appended after the tag', (f) => { const g = new Uint8Array(f.length + 1); g.set(f); return g; }],
    ['truncated to 20 bytes', (f) => f.slice(0, 20)],
    ['HAS_PREV clear with non-zero prev_tag', (f) => { f[4] = 0; f[16 + N] = 1; return f; }],
    ['HAS_PREV set with prev_counter equal to counter', (f) => { f.copyWithin(12 + N, 8 + N, 12 + N); return f; }],
  ];
  for (const [name, mutate] of mutations) {
    const frame = mutate(valid.slice());
    const before = JSON.stringify(link.sb.peekState());
    link.sb.log.length = 0;
    const r = link.b.receive(frame);
    assert.equal(!r.ok && r.code, 'MALFORMED', name);
    assert.equal(link.sb.log.filter((c) => c.op === 'readSlices' || c.op === 'zeroSlices' || c.op === 'writeState').length, 0, name);
    assert.equal(JSON.stringify(link.sb.peekState()), before, name);
  }
});

test('REQ-LNK-03 body_len over the maximum is malformed; the empty and the short frame too', () => {
  const frame = ok(newLink().a.send(0x10, false, body(3))).frame.slice();
  new DataView(frame.buffer).setUint32(32 + N, MAX_BODY_BYTES + 1, false);
  assert.equal(parseFrame(frame).ok, false);
  assert.equal(parseFrame(new Uint8Array(0)).ok, false);
  assert.equal(parseFrame(new Uint8Array(7)).ok, false);
});

test('REQ-LNK-03 the encoder refuses what the parser would call malformed', () => {
  const base: FrameHeader = { sealed: false, type: 0x10, dir: 0, linkId: 'a.b.1', counter: 3, prev: null, bodyLen: 0 };
  assert.throws(() => encodeFrame({ ...base, linkId: '' }, new Uint8Array(0)), RangeError);
  assert.throws(() => encodeFrame({ ...base, linkId: 'A.b.1' }, new Uint8Array(0)), RangeError);
  assert.throws(() => encodeFrame({ ...base, linkId: 'a'.repeat(65) }, new Uint8Array(0)), RangeError);
  assert.throws(() => encodeFrame({ ...base, prev: { counter: 3, tag: new Uint8Array(16) } }, new Uint8Array(0)), RangeError);
  assert.throws(() => encodeFrame({ ...base, bodyLen: 2 }, new Uint8Array(0)), RangeError);
});

test('constants: derived limits and the placeholder warning text', () => {
  assert.equal(MAX_AUTH_BYTES, 2 ** 24);
  assert.equal(MAX_BODY_BYTES, MAX_AUTH_BYTES - (36 + 64));
  assert.equal(REJECT_LIMIT, 2 ** 20);
  assert.equal(SLICE_BYTES, 32);
  assert.equal(
    PLACEHOLDER_ENTROPY_WARNING,
    'PLACEHOLDER ENTROPY: this pad was generated by the operating system random generator, a short seed stretched by computation. It is not a one-time pad. No bound in the assumptions ledger holds for it. Demo use only.',
  );
  assert.ok(!PLACEHOLDER_ENTROPY_WARNING.endsWith('\n'));
  assert.equal(
    ENTROPY_CLASS_UNKNOWN_WARNING,
    'ENTROPY CLASS UNKNOWN: the pad manager did not report whether the pads used by this command are placeholder pads. Treat them as placeholder pads: no bound in the assumptions ledger is established for them.',
  );
  assert.ok(!ENTROPY_CLASS_UNKNOWN_WARNING.endsWith('\n'));
});

test('a frame is accepted by an engine built from the same pad only (smoke over MemoryStorage + createEngine)', () => {
  const pad = randomPad(8, 3);
  const sa = new MemoryStorage({ meta: metaFor('a', 8), a2b: pad.a2b, b2a: pad.b2a });
  const sb = new MemoryStorage({ meta: metaFor('b', 8), a2b: pad.a2b, b2a: pad.b2a });
  const r = ok(createEngine(sb).receive(ok(createEngine(sa).send(0x10, false, body(4))).frame));
  assert.equal(r.counter, 0);
});
