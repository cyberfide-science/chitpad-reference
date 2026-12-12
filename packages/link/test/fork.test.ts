// REQ-LNK-09: fork check (clone detection).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, DIR_A, encodeFrame, isFork, parseFrame, TYPE_LINK_ALARM } from '../src/index.ts';
import type { FrameHeader, Last } from '../src/index.ts';
import { body, LINK_ID, newLink, ok } from './support.ts';
import type { Link } from './support.ts';

const code = (r: { ok: boolean; code?: string }): string | undefined => (r.ok ? 'OK' : r.code);

/** a sends `n` frames, all delivered to b. */
function advance(link: Link, n: number): void {
  for (let i = 0; i < n; i++) ok(link.b.receive(ok(link.a.send(0x10, false, body(8, i))).frame));
}

const TAG1 = '00'.repeat(16);
const TAG2 = '11'.repeat(16);
const last = (counter: number, tag: string): Last => ({ counter, tag });

test('REQ-LNK-09 the fork table is implemented exactly', () => {
  const rows: Array<[string, Last | null, Last | null, boolean]> = [
    ['none / none', null, null, false],
    ['none / present', null, last(4, TAG1), false],
    ['present / none', last(4, TAG1), null, true],
    ['present / prev counter greater', last(4, TAG1), last(6, TAG2), false],
    ['present / same counter same tag', last(4, TAG1), last(4, TAG1), false],
    ['present / same counter different tag', last(4, TAG1), last(4, TAG2), true],
    ['present / prev counter lower', last(4, TAG1), last(3, TAG1), true],
  ];
  for (const [name, rxLast, prev, fork] of rows) assert.equal(isFork(rxLast, prev), fork, name);
});

test('REQ-LNK-09 clone sends first, genuine sender is detected on its next accepted frame', () => {
  const link = newLink();
  advance(link, 5);
  const clone = link.sa.clonePad();
  const cl = createEngine(clone);
  const x = ok(cl.send(0x10, false, body(8, 100)));
  assert.equal(x.counter, 5);
  ok(link.b.receive(x.frame));

  const y = ok(link.a.send(0x10, false, body(8, 101)));
  assert.equal(y.counter, 5);
  assert.equal(code(link.b.receive(y.frame)), 'STALE_COUNTER');

  const z = ok(link.a.send(0x10, false, body(8, 102)));
  assert.equal(z.counter, 6);
  const r = link.b.receive(z.frame);
  assert.equal(code(r), 'CLONE_DETECTED');
  assert.ok(!r.ok && r.code === 'CLONE_DETECTED' && r.alarm !== null);
  assert.equal(link.sb.peekState().status, 'SUSPECT_CLONE');
  const alarm = parseFrame((r as { alarm: Uint8Array }).alarm);
  assert.ok(alarm.ok);
  assert.equal(alarm.header.type, TYPE_LINK_ALARM);
  assert.equal(alarm.header.sealed, false);
  assert.equal(alarm.header.bodyLen, 0);

  const got = link.a.receive((r as { alarm: Uint8Array }).alarm);
  assert.equal(code(got), 'PEER_ALARM');
  assert.equal(link.sa.peekState().status, 'SUSPECT_CLONE');
  assert.equal(link.sa.peekState().status_reason, 'PEER_ALARM');
});

test('REQ-LNK-09 genuine sender first, clone is detected on its second frame', () => {
  const link = newLink();
  advance(link, 5);
  const clone = createEngine(link.sa.clonePad());
  ok(link.b.receive(ok(link.a.send(0x10, false, body(8, 1))).frame)); // a at counter 5
  const c5 = ok(clone.send(0x10, false, body(8, 2)));
  assert.equal(c5.counter, 5);
  assert.equal(code(link.b.receive(c5.frame)), 'STALE_COUNTER');
  assert.equal(link.sb.peekState().status, 'ACTIVE');
  const c6 = ok(clone.send(0x10, false, body(8, 3)));
  assert.equal(c6.counter, 6);
  assert.equal(code(link.b.receive(c6.frame)), 'CLONE_DETECTED');
});

test('REQ-LNK-09 lost frames do not raise an alarm', () => {
  const link = newLink();
  advance(link, 5);
  ok(link.a.send(0x10, false, body(8, 1)));
  ok(link.a.send(0x10, false, body(8, 2)));
  const f7 = ok(link.a.send(0x10, false, body(8, 3)));
  assert.equal(f7.counter, 7);
  const r = ok(link.b.receive(f7.frame));
  assert.equal(r.gap_slices, 2);
  assert.equal(link.sb.peekState().status, 'ACTIVE');
});

test('REQ-LNK-09 suspect link refuses all traffic', () => {
  const link = newLink();
  const s = link.sa.peekState();
  s.status = 'SUSPECT_CLONE';
  s.status_reason = 'test';
  link.sa.setState(s);
  const frame = ok(link.b.send(0x10, false, body(4))).frame;
  link.sa.log.length = 0;
  assert.equal(code(link.a.send(0x10, false, body(4))), 'LINK_NOT_ACTIVE');
  assert.equal(code(link.a.receive(frame)), 'LINK_NOT_ACTIVE');
  assert.equal(link.sa.log.filter((c) => c.op === 'readSlices').length, 0);
});

test('REQ-LNK-09 first frame on a half after the peer already accepted one', () => {
  const link = newLink();
  const clone = createEngine(link.sa.clonePad());
  ok(link.b.receive(ok(clone.send(0x10, false, body(8, 1))).frame)); // b: rx.last present, rx.next 1
  // a, whose state says it has sent nothing (tx.last null) but whose counter is past 1.
  const s = link.sa.peekState();
  s.tx.next = 2;
  s.tx.erased_to = 2;
  link.sa.setState(s);
  const f = ok(link.a.send(0x10, false, body(8, 2)));
  assert.equal(f.counter, 2);
  const parsed = parseFrame(f.frame);
  assert.ok(parsed.ok && parsed.header.prev === null);
  assert.equal(code(link.b.receive(f.frame)), 'CLONE_DETECTED');
});

test('REQ-LNK-09 a fork frame\'s body is not released and the evidence is persisted', () => {
  const link = newLink();
  advance(link, 2);
  const clone = createEngine(link.sa.clonePad());
  ok(link.b.receive(ok(clone.send(0x10, false, body(8, 1))).frame));
  const r = link.b.receive(ok(link.a.send(0x10, false, body(8, 2))).frame); // stale (counter 2)
  assert.equal(code(r), 'STALE_COUNTER');
  const r2 = link.b.receive(ok(link.a.send(0x10, false, body(8, 3))).frame);
  assert.equal(code(r2), 'CLONE_DETECTED');
  assert.equal('body' in r2, false);
  const st = link.sb.peekState();
  assert.equal(st.status, 'SUSPECT_CLONE');
  assert.ok(st.status_reason?.startsWith('FORK'));
  assert.equal(st.status_reason?.includes(st.rx.last?.tag ?? 'x'), true);
  assert.equal(code(link.b.send(0x10, false, body(1))), 'LINK_NOT_ACTIVE');
});

test('a hand-built LINK_ALARM frame with a wrong tag is BAD_TAG and changes nothing', () => {
  const link = newLink();
  const header: FrameHeader = {
    sealed: false,
    type: TYPE_LINK_ALARM,
    dir: DIR_A,
    linkId: LINK_ID,
    counter: link.sb.peekState().rx.next,
    prev: null,
    bodyLen: 0,
  };
  const alarmish = encodeFrame(header, new Uint8Array(0), new Uint8Array(16).fill(0xa5));
  assert.equal(code(link.b.receive(alarmish)), 'BAD_TAG');
  assert.equal(link.sb.peekState().status, 'ACTIVE');
});

