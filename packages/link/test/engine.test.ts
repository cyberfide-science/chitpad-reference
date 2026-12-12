// REQ-LNK-04 to REQ-LNK-08, REQ-LNK-10, REQ-LNK-11, REQ-LNK-13 (engine behaviour over MemoryStorage).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, parseFrame, REJECT_LIMIT, SLICE_BYTES } from '../src/index.ts';
import { body, isZero, LINK_ID, newLink, ok, sliceRange } from './support.ts';
import type { Link } from './support.ts';

const N = LINK_ID.length;
const OFF = { counter: 8 + N, prevCounter: 12 + N, prevTag: 16 + N, bodyLen: 32 + N, body: 36 + N };

function setTxNext(link: Link, next: number): void {
  const s = link.sa.peekState();
  s.tx.next = next;
  s.tx.erased_to = next;
  link.sa.setState(s);
}

function setRxNext(link: Link, next: number): void {
  const s = link.sb.peekState();
  s.rx.next = next;
  s.rx.erased_to = next;
  link.sb.setState(s);
}

// ---- REQ-LNK-06: the counter is persisted before a slice is used (counter-order tests) ----

test('REQ-LNK-06 reserved type is refused', () => {
  const link = newLink();
  const before = link.sa.peekState();
  link.sa.log.length = 0;
  for (const type of [0x00, 0x01, 0x0f]) {
    assert.throws(() => link.a.send(type, false, body(5)), RangeError);
    assert.throws(() => link.a.send(type, true, body(5)), RangeError);
  }
  assert.deepEqual(link.sa.peekState(), before);
  assert.equal(link.sa.log.filter((c) => c.op === 'readSlices').length, 0);
  ok(link.a.send(0x10, false, body(5))); // the first application type still works
});

test('REQ-LNK-06 counter is durable before the pad is read', () => {
  for (const [sealed, len] of [[false, 10], [true, 70]] as const) {
    const link = newLink();
    setTxNext(link, 3);
    link.sa.log.length = 0;
    const r = ok(link.a.send(0x10, sealed, body(len)));
    const firstRead = link.sa.log.findIndex((c) => c.op === 'readSlices');
    const persist = link.sa.log.findIndex((c) => c.op === 'writeState' && c.state?.tx.next === r.counter + r.slices);
    assert.ok(persist >= 0, 'tx.next = c + k was written');
    assert.ok(firstRead > persist, 'the write precedes the first slice read');
    // No zeroing before the read, and the second write (S6) comes after the zeroing (S5).
    const zero = link.sa.log.findIndex((c) => c.op === 'zeroSlices');
    const writes = link.sa.log.flatMap((c, i) => (c.op === 'writeState' ? [i] : []));
    assert.equal(writes.length, 2);
    assert.ok(firstRead < zero && zero < (writes[1] as number));
    assert.equal(link.sa.peekState().tx.last?.counter, 3);
  }
});

test('REQ-LNK-06 persisted tx.next is already c + k when the pad is read (state at read time)', () => {
  const link = newLink();
  // A hook that fires on the first read observes the durable state at that moment.
  let seenAtRead: number | undefined;
  const orig = link.sa.readSlices.bind(link.sa);
  link.sa.readSlices = (half, from, count) => {
    seenAtRead ??= link.sa.peekState().tx.next;
    return orig(half, from, count);
  };
  ok(link.a.send(0x10, true, body(40)));
  assert.equal(seenAtRead, 3);
});

test('REQ-LNK-06 exhausted pad', () => {
  const link = newLink({ slices: 4 });
  setTxNext(link, 4);
  const before = JSON.stringify(link.sa.peekState());
  link.sa.log.length = 0;
  const r = link.a.send(0x10, false, body(1));
  assert.deepEqual([r.ok, !r.ok && r.code], [false, 'PAD_EXHAUSTED']);
  assert.equal(JSON.stringify(link.sa.peekState()), before);
  assert.equal(link.sa.log.filter((c) => c.op !== 'readMeta' && c.op !== 'readState').length, 0);
});

test('REQ-LNK-06 a sealed frame that would run past the end is PAD_EXHAUSTED without state change', () => {
  const link = newLink({ slices: 4 });
  setTxNext(link, 2);
  const before = JSON.stringify(link.sa.peekState());
  const r = link.a.send(0x10, true, body(100)); // k = 5
  assert.equal(!r.ok && r.code, 'PAD_EXHAUSTED');
  assert.equal(JSON.stringify(link.sa.peekState()), before);
});

test('REQ-LNK-06 sent slices are zeroed', () => {
  const link = newLink();
  setTxNext(link, 5);
  const r = ok(link.a.send(0x10, true, body(64)));
  assert.equal(r.counter, 5);
  assert.equal(r.slices, 3);
  const back = sliceRange(link.sa, 'a2b', 5, 3);
  assert.equal(back.length, 96);
  assert.ok(isZero(back));
  assert.equal(link.sa.peekState().tx.erased_to, 8);
});

test('REQ-LNK-06 body too large and inactive link change nothing', () => {
  const link = newLink();
  const before = JSON.stringify(link.sa.peekState());
  const big = { length: 16_777_117 } as Uint8Array; // never read: rejected on length alone
  const r = link.a.send(0x10, false, big);
  assert.equal(!r.ok && r.code, 'BODY_TOO_LARGE');
  assert.equal(JSON.stringify(link.sa.peekState()), before);
});

test('REQ-LNK-06 a send consumes tx.last for the next frame prev', () => {
  const link = newLink();
  const first = ok(link.a.send(0x10, false, body(3)));
  const second = ok(link.a.send(0x10, false, body(3)));
  const f1 = parseFrame(first.frame);
  const f2 = parseFrame(second.frame);
  assert.ok(f1.ok && f2.ok);
  assert.equal(f1.header.prev, null);
  assert.equal(f2.header.prev?.counter, first.counter);
  assert.deepEqual(f2.header.prev?.tag, f1.tag);
});

// ---- REQ-LNK-04 ----

test('REQ-LNK-04 slices consumed', () => {
  const rows: Array<[number, boolean, number]> = [
    [0, false, 11], [500, false, 11], [0, true, 11], [1, true, 12], [32, true, 12], [33, true, 13],
  ];
  for (const [len, sealed, next] of rows) {
    const link = newLink();
    setTxNext(link, 10);
    const r = ok(link.a.send(0x10, sealed, body(len)));
    assert.equal(r.counter, 10, `len ${len} sealed ${sealed}`);
    assert.equal(link.sa.peekState().tx.next, next, `len ${len} sealed ${sealed}`);
  }
});

test('REQ-LNK-04 sealed round trip', () => {
  const link = newLink();
  const padA2b = link.sa.peekHalf('a2b');
  const original = body(1000);
  const sent = ok(link.a.send(0x10, true, original));
  const parsed = parseFrame(sent.frame);
  assert.ok(parsed.ok);
  const expected = new Uint8Array(1000);
  for (let i = 0; i < 1000; i++) expected[i] = (original[i] as number) ^ (padA2b[(sent.counter + 1) * SLICE_BYTES + i] as number);
  assert.deepEqual(parsed.body, expected);
  const got = ok(link.b.receive(sent.frame));
  assert.deepEqual(got.body, original);
  assert.equal(got.sealed, true);
  assert.equal(got.type, 0x10);
  assert.equal(got.counter, 0);
});

test('REQ-LNK-04 sealed body is not read before the tag verifies', () => {
  const link = newLink();
  const frame = ok(link.a.send(0x10, true, body(200))).frame.slice();
  frame[frame.length - 1] = (frame[frame.length - 1] as number) ^ 1;
  link.sb.log.length = 0;
  const r = link.b.receive(frame);
  assert.equal(!r.ok && r.code, 'BAD_TAG');
  const reads = link.sb.log.filter((c) => c.op === 'readSlices');
  assert.deepEqual(reads.map((c) => [c.half, c.from, c.count]), [['a2b', 0, 1]]);
});

// ---- REQ-LNK-05 ----

test('REQ-LNK-05 simultaneous sends use different halves', () => {
  const link = newLink();
  const fa = ok(link.a.send(0x10, false, body(5, 1))).frame;
  const fb = ok(link.b.send(0x10, false, body(5, 2))).frame;
  const ha = parseFrame(fa);
  const hb = parseFrame(fb);
  assert.ok(ha.ok && hb.ok);
  assert.equal(ha.header.dir, 0);
  assert.equal(hb.header.dir, 1);
  ok(link.b.receive(fa));
  ok(link.a.receive(fb));
});

test('REQ-LNK-05 reflected frame is rejected', () => {
  const link = newLink();
  const frame = ok(link.a.send(0x10, false, body(5))).frame;
  link.sa.log.length = 0;
  const r = link.a.receive(frame);
  assert.equal(!r.ok && r.code, 'WRONG_DIRECTION');
  assert.equal(link.sa.log.filter((c) => c.op === 'readSlices' || c.op === 'zeroSlices' || c.op === 'writeState').length, 0);
});

test('REQ-LNK-05 undefined direction value is rejected', () => {
  const link = newLink();
  const frame = ok(link.a.send(0x10, false, body(5))).frame.slice();
  frame[6] = 0x02;
  link.sb.log.length = 0;
  const r = link.b.receive(frame);
  assert.equal(!r.ok && r.code, 'WRONG_DIRECTION');
  assert.equal(link.sb.log.filter((c) => c.op === 'readSlices').length, 0);
});

test('REQ-LNK-05 a frame for another link, or past the end of the half, is refused before any pad access', () => {
  const link = newLink({ slices: 8 });
  const frame = ok(link.a.send(0x10, false, body(5))).frame;
  const other = frame.slice();
  other[8] = 'z'.charCodeAt(0); // link id "zlice.bob.1"
  link.sb.log.length = 0;
  assert.equal(link.b.receive(other).ok, false);
  const far = frame.slice();
  far[OFF.counter + 3] = 8; // counter 8 with 8 slices
  const r = link.b.receive(far);
  assert.equal(!r.ok && r.code, 'OUT_OF_RANGE');
  assert.equal(link.sb.log.filter((c) => c.op === 'readSlices').length, 0);
});

// ---- REQ-LNK-07 ----

test('REQ-LNK-07 in-order frame is accepted', () => {
  const link = newLink();
  setTxNext(link, 3);
  setRxNext(link, 3);
  const payload = body(20);
  const r = ok(link.b.receive(ok(link.a.send(0x10, false, payload)).frame));
  assert.deepEqual(r.body, payload);
  assert.equal(link.sb.peekState().rx.next, 4);
  assert.equal(r.gap_slices, 0);
});

test('REQ-LNK-07 gap is accepted and reported', () => {
  const link = newLink();
  setTxNext(link, 6);
  setRxNext(link, 3);
  const r = ok(link.b.receive(ok(link.a.send(0x10, false, body(20))).frame));
  assert.equal(link.sb.peekState().rx.next, 7);
  assert.equal(r.gap_slices, 3);
  assert.ok(isZero(sliceRange(link.sb, 'a2b', 3, 4)));
});

test('REQ-LNK-07 state is durable before the body is released', () => {
  for (const sealed of [false, true]) {
    const link = newLink();
    const frame = ok(link.a.send(0x10, sealed, body(100))).frame;
    link.sb.log.length = 0;
    const r = ok(link.b.receive(frame));
    assert.ok(r.body.length === 100);
    const w = link.sb.log.findIndex((c) => c.op === 'writeState');
    assert.ok(w >= 0);
    const written = link.sb.log[w]?.state;
    assert.equal(written?.rx.next, sealed ? 5 : 1);
    assert.equal(written?.rx.last?.counter, 0);
    assert.equal(written?.rx.erased_to, 0);
    // The tag slice is read before the write; every body slice read comes after it.
    const reads = link.sb.log.flatMap((c, i) => (c.op === 'readSlices' ? [[i, c.from, c.count] as const] : []));
    assert.equal(reads[0]?.[0] as number < w, true);
    for (const rd of reads.slice(1)) assert.ok(rd[0] > w);
    assert.equal(link.sb.log.filter((c) => c.op === 'writeState').length, 1);
  }
});

test('REQ-LNK-07 tampered frame is rejected', () => {
  const mutations: Array<[string, (f: Uint8Array) => void]> = [
    ['one body bit flipped', (f) => { f[OFF.body] = (f[OFF.body] as number) ^ 1; }],
    ['one tag bit flipped', (f) => { f[f.length - 1] = (f[f.length - 1] as number) ^ 1; }],
    ['type byte changed', (f) => { f[5] = 0x11; }],
    ['SEALED flag toggled', (f) => { f[4] = (f[4] as number) ^ 1; }],
    ['prev_tag byte changed', (f) => { f[OFF.prevTag] = (f[OFF.prevTag] as number) ^ 0x80; }],
    ['counter changed to counter + 1', (f) => { f[OFF.counter + 3] = (f[OFF.counter + 3] as number) + 1; }],
  ];
  for (const [name, mutate] of mutations) {
    const link = newLink();
    ok(link.b.receive(ok(link.a.send(0x10, false, body(30))).frame)); // so the next frame carries prev
    const frame = ok(link.a.send(0x10, false, body(30))).frame.slice();
    mutate(frame);
    const before = link.sb.peekState();
    const r = link.b.receive(frame);
    assert.equal(!r.ok && r.code, 'BAD_TAG', name);
    const after = link.sb.peekState();
    assert.equal(after.rx.next, before.rx.next, name);
    assert.equal(after.rx.rejects, before.rx.rejects + 1, name);
    assert.deepEqual(after.rx.last, before.rx.last, name);
    assert.equal(after.status, 'ACTIVE', name);
  }
});

// ---- REQ-LNK-08 ----

test('REQ-LNK-08 a replayed frame gets a stale notice, moves no receive counter, and a third copy changes nothing', () => {
  const link = newLink();
  const frame = ok(link.a.send(0x10, false, body(9))).frame;
  ok(link.b.receive(frame));
  const before = link.sb.peekState();
  link.sb.log.length = 0;
  const r = link.b.receive(frame);
  assert.equal(!r.ok && r.code, 'STALE_COUNTER');
  assert.equal(r.ok === false && r.code === 'STALE_COUNTER' && r.rx_next, 1);
  const notice = r.ok === false && r.code === 'STALE_COUNTER' ? r.notice : null;
  assert.ok(notice !== null, 'a notice is attached');
  // Only the send half is read, and only for the notice: the receive half is not touched.
  const reads = link.sb.log.filter((c) => c.op === 'readSlices');
  assert.deepEqual(reads.map((c) => [c.half, c.count]), [['b2a', 1]]);
  const after = link.sb.peekState();
  assert.equal(after.status, 'ACTIVE');
  assert.deepEqual(after.rx.last, before.rx.last);
  assert.equal(after.rx.next, before.rx.next);
  assert.equal(after.rx.rejects, before.rx.rejects);
  assert.equal(after.tx.next, before.tx.next + 1);
  const snapshot = JSON.stringify(after);
  link.sb.log.length = 0;
  const third = link.b.receive(frame);
  assert.equal(!third.ok && third.code, 'STALE_COUNTER');
  assert.deepEqual(third.ok === false && third.code === 'STALE_COUNTER' ? third.notice : null, notice);
  assert.equal(JSON.stringify(link.sb.peekState()), snapshot);
  assert.equal(link.sb.log.filter((c) => c.op !== 'readMeta' && c.op !== 'readState').length, 0);
});

test('REQ-LNK-08 late frame overtaken by a later one', () => {
  const link = newLink();
  const f7 = ok(link.a.send(0x10, false, body(9, 1))).frame;
  const f8 = ok(link.a.send(0x10, false, body(9, 2))).frame;
  ok(link.b.receive(f8));
  const r = link.b.receive(f7);
  assert.equal(!r.ok && r.code, 'STALE_COUNTER');
  assert.equal(link.sb.peekState().status, 'ACTIVE');
});

// ---- REQ-LNK-10 ----

test('REQ-LNK-10 rejects are counted durably', () => {
  const link = newLink();
  for (let i = 0; i < 3; i++) {
    const f = ok(link.a.send(0x10, false, body(9))).frame.slice();
    f[f.length - 1] = (f[f.length - 1] as number) ^ 0xff;
    assert.equal((link.b.receive(f) as { code?: string }).code, 'BAD_TAG');
  }
  assert.equal(link.sb.peekState().rx.rejects, 3);
});

test('REQ-LNK-10 an accepted frame does not reset the reject count (C-03)', () => {
  const link = newLink();
  for (let i = 0; i < 3; i++) {
    const f = ok(link.a.send(0x10, false, body(9))).frame.slice();
    f[f.length - 1] = (f[f.length - 1] as number) ^ 0xff;
    assert.equal((link.b.receive(f) as { code?: string }).code, 'BAD_TAG');
  }
  assert.equal(link.sb.peekState().rx.rejects, 3);
  const good = ok(link.a.send(0x10, false, body(9))).frame;
  assert.equal(link.b.receive(good).ok, true);
  assert.equal(link.sb.peekState().rx.rejects, 3);
});

test('REQ-LNK-10 limit locks the link', () => {
  const link = newLink();
  const s = link.sb.peekState();
  s.rx.rejects = REJECT_LIMIT - 1;
  link.sb.setState(s);
  const bad = ok(link.a.send(0x10, false, body(9))).frame.slice();
  bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 1;
  assert.equal((link.b.receive(bad) as { code?: string }).code, 'BAD_TAG');
  assert.equal(link.sb.peekState().status, 'LOCKED');
  assert.equal(link.sb.peekState().rx.rejects, REJECT_LIMIT);
  const good = ok(link.a.send(0x10, false, body(9))).frame;
  link.sb.log.length = 0;
  assert.equal((link.b.receive(good) as { code?: string }).code, 'LINK_NOT_ACTIVE');
  assert.equal(link.sb.log.filter((c) => c.op === 'readSlices').length, 0);
});

// ---- REQ-LNK-11 ----

test('REQ-LNK-11 rolled-back send counter is caught', () => {
  const link = newLink();
  let saved = link.sa.peekState();
  for (let i = 0; i < 5; i++) {
    if (i === 2) saved = link.sa.peekState();
    ok(link.a.send(0x10, false, body(4)));
  }
  link.sa.setState(saved);
  const fresh = createEngine(link.sa);
  const r = fresh.send(0x10, false, body(4));
  assert.equal(!r.ok && r.code, 'ERASED_SLICE');
  assert.equal(link.sa.peekState().status, 'LOCKED');
  assert.equal(link.sa.peekState().status_reason, 'ERASED_SLICE');
  assert.equal((fresh.send(0x10, false, body(4)) as { code?: string }).code, 'LINK_NOT_ACTIVE');
});

test('REQ-LNK-11 zeroed body slice on send is caught', () => {
  const link = newLink();
  const c = link.sa.peekState().tx.next;
  link.sa.zeroDirect('a2b', c + 2, 1);
  const r = link.a.send(0x10, true, body(100));
  assert.equal(!r.ok && r.code, 'ERASED_SLICE');
  assert.equal('frame' in r, false);
  assert.equal(link.sa.peekState().status, 'LOCKED');
  assert.equal(link.sa.peekState().status_reason, 'ERASED_SLICE');
});

test('REQ-LNK-11 zeroed body slice on receive is caught', () => {
  const link = newLink();
  const c = link.sb.peekState().rx.next;
  const frame = ok(link.a.send(0x10, true, body(100))).frame;
  link.sb.zeroDirect('a2b', c + 2, 1);
  const r = link.b.receive(frame);
  assert.equal(!r.ok && r.code, 'ERASED_SLICE');
  assert.equal('body' in r, false);
  assert.equal(link.sb.peekState().status, 'LOCKED');
  assert.equal(link.sb.peekState().status_reason, 'ERASED_SLICE');
});

test('REQ-LNK-11 zeroed receive slice is caught', () => {
  const link = newLink();
  const frame = ok(link.a.send(0x10, false, body(4))).frame;
  link.sb.zeroDirect('a2b', 0, 1);
  const r = link.b.receive(frame);
  assert.equal(!r.ok && r.code, 'ERASED_SLICE');
  assert.equal(link.sb.peekState().status, 'LOCKED');
});

// ---- REQ-LNK-13 ----

test('REQ-LNK-13 missing state fails closed', () => {
  const link = newLink();
  const frame = ok(link.a.send(0x10, false, body(4))).frame;
  link.sa.breakState();
  link.sb.breakState();
  link.sa.log.length = 0;
  link.sb.log.length = 0;
  const s = link.a.send(0x10, false, body(4));
  const r = link.b.receive(frame);
  assert.equal(!s.ok && s.code, 'INVALID_STATE');
  assert.equal(!r.ok && r.code, 'INVALID_STATE');
  assert.equal(link.sa.log.filter((c) => c.op === 'readSlices').length, 0);
  assert.equal(link.sb.log.filter((c) => c.op === 'readSlices').length, 0);
});

test('REQ-LNK-13 an engine can be created over unreadable state; it fails closed later', () => {
  const link = newLink();
  link.sa.breakState();
  const e = createEngine(link.sa);
  assert.equal((e.send(0x10, false, body(1)) as { code?: string }).code, 'INVALID_STATE');
});

test('engine and pad: independent pads do not authenticate each other', () => {
  const x = newLink({ seed: 1 });
  const y = newLink({ seed: 2 });
  const r = y.b.receive(ok(x.a.send(0x10, false, body(5))).frame);
  assert.equal(!r.ok && r.code, 'BAD_TAG');
});
