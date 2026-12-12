// REQ-LNK-15: the authenticated stale notice (D-SLC-06).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEngine,
  DIR_B,
  encodeFrame,
  encodeNoticeBody,
  fromHex,
  parseFrame,
  poly1305,
  SLICE_BYTES,
  TAG_BYTES,
  TYPE_LINK_STALE,
} from '../src/index.ts';
import type { LinkEngine, ReceiveResult } from '../src/index.ts';
import { MemoryStorage } from './memory-storage.ts';
import { body, LINK_ID, newLink, ok, randomBytes } from './support.ts';
import type { Link } from './support.ts';

const code = (r: { ok: boolean; code?: string }): string | undefined => (r.ok ? 'OK' : r.code);

/** The notice attached to a STALE_COUNTER result, or null. */
function noticeOf(r: ReceiveResult): Uint8Array | null {
  assert.equal(!r.ok && r.code, 'STALE_COUNTER');
  return r.ok === false && r.code === 'STALE_COUNTER' ? r.notice : null;
}

function mustNotice(r: ReceiveResult): Uint8Array {
  const n = noticeOf(r);
  assert.ok(n !== null, 'a notice is attached');
  return n;
}

/** A byte-for-byte copy of a's pad directory, with its own engine: the adversary's clone. */
function cloneOfA(link: Link): { storage: MemoryStorage; engine: LinkEngine } {
  const storage = link.sa.clonePad();
  return { storage, engine: createEngine(storage) };
}

function setTxNext(storage: MemoryStorage, next: number): void {
  const s = storage.peekState();
  s.tx.next = next;
  s.tx.erased_to = next;
  storage.setState(s);
}

test('REQ-LNK-15 a clone that jumps to the last slice is detected by the genuine holder', () => {
  const link = newLink({ slices: 8 });
  const clone = cloneOfA(link);
  setTxNext(clone.storage, 7);
  ok(link.b.receive(ok(clone.engine.send(0x10, false, body(5))).frame));
  const fresh = ok(link.a.send(0x10, false, body(5, 2))).frame;
  const notice = mustNotice(link.b.receive(fresh));
  const r = link.a.receive(notice);
  assert.equal(code(r), 'CLONE_DETECTED');
  assert.equal(link.sa.peekState().status, 'SUSPECT_CLONE');
  // The last slice of b's half is spent by nobody here: a has no slice left for an alarm.
  assert.equal(!r.ok && r.code === 'CLONE_DETECTED' && r.alarm, null);
});

test('REQ-LNK-15 a clone that jumps part of the way stops both sides', () => {
  const link = newLink({ slices: 64 });
  const clone = cloneOfA(link);
  setTxNext(clone.storage, 50);
  ok(link.b.receive(ok(clone.engine.send(0x10, false, body(5))).frame));
  const fresh = ok(link.a.send(0x10, false, body(5, 2))).frame;
  const notice = mustNotice(link.b.receive(fresh));
  const r = link.a.receive(notice);
  assert.equal(!r.ok && r.code, 'CLONE_DETECTED');
  const alarm = r.ok === false && r.code === 'CLONE_DETECTED' ? r.alarm : null;
  assert.ok(alarm !== null);
  const parsed = parseFrame(alarm);
  assert.ok(parsed.ok);
  assert.equal(parsed.header.counter, 51, "the alarm's counter equals the notice's rx_next");
  const sa = link.sa.peekState();
  assert.equal(sa.status, 'SUSPECT_CLONE');
  assert.equal(sa.tx.next, 52);
  assert.equal(sa.tx.erased_to, 52);
  for (let i = 1; i < 52; i++) assert.ok(link.sa.peekHalf('a2b').subarray(i * SLICE_BYTES, (i + 1) * SLICE_BYTES).every((b) => b === 0), `slice ${i} is zero`);
  // b stops too: it either flags the fork on the alarm's chain or takes it as a peer alarm.
  const rb = link.b.receive(alarm);
  assert.ok(!rb.ok && (rb.code === 'PEER_ALARM' || rb.code === 'CLONE_DETECTED'), code(rb));
  assert.equal(link.sb.peekState().status, 'SUSPECT_CLONE');
});

type History = { name: string; run: (link: Link) => { stale: Uint8Array } };
const histories: History[] = [
  {
    name: "b accepted a's latest frame and the same frame is delivered again",
    run: (link) => {
      const f = ok(link.a.send(0x10, false, body(5))).frame;
      ok(link.b.receive(f));
      return { stale: f };
    },
  },
  {
    name: 'a sent frames at counters 7 and 8, b accepted 8, then 7 arrives',
    run: (link) => {
      const frames: Uint8Array[] = [];
      for (let i = 0; i < 9; i++) frames.push(ok(link.a.send(0x10, false, body(5, i))).frame);
      ok(link.b.receive(frames[8] as Uint8Array));
      return { stale: frames[7] as Uint8Array };
    },
  },
  {
    name: 'a sent three frames, b accepted only the first, and the first is replayed',
    run: (link) => {
      const frames = [0, 1, 2].map((i) => ok(link.a.send(0x10, false, body(5, i))).frame);
      ok(link.b.receive(frames[0] as Uint8Array));
      return { stale: frames[0] as Uint8Array };
    },
  },
  {
    name: 'a crashed after S2 of a frame that was never sent, and an old frame is replayed',
    run: (link) => {
      const f = ok(link.a.send(0x10, false, body(5))).frame;
      ok(link.b.receive(f));
      link.sa.failAt('readSlices', 'before');
      assert.throws(() => link.a.send(0x10, false, body(5, 2)));
      link.a = createEngine(link.sa);
      return { stale: f };
    },
  },
];
for (const h of histories) {
  test(`REQ-LNK-15 a stale frame from an honest history raises no alarm: ${h.name}`, () => {
    const link = newLink({ slices: 32 });
    const { stale } = h.run(link);
    const notice = mustNotice(link.b.receive(stale));
    const r = link.a.receive(notice);
    assert.equal(!r.ok && r.code, 'STALE_NOTICE');
    assert.equal(link.sa.peekState().status, 'ACTIVE');
    assert.equal(link.sb.peekState().status, 'ACTIVE');
    assert.equal(link.sa.peekState().rx.after_notice, true);
  });
}

test('REQ-LNK-15 one notice per receive counter: 1,000 stale frames, one notice, one slice', () => {
  const link = newLink({ slices: 64 });
  const frames = Array.from({ length: 5 }, (_, i) => ok(link.a.send(0x10, false, body(5, i))).frame);
  ok(link.b.receive(frames[4] as Uint8Array));
  const txBefore = link.sb.peekState().tx.next;
  const first = mustNotice(link.b.receive(frames[0] as Uint8Array));
  const snapshot = JSON.stringify(link.sb.peekState());
  assert.equal(link.sb.peekState().tx.next, txBefore + 1);
  link.sb.log.length = 0;
  for (let i = 0; i < 1000; i++) {
    // Replays of real frames and fabricated frames with a bad tag, any counter below rx.next.
    const stale =
      i % 2 === 0
        ? (frames[i % 4] as Uint8Array)
        : encodeFrame(
            { sealed: false, type: 0x10, dir: 0, linkId: LINK_ID, counter: i % 5, prev: null, bodyLen: 3 },
            randomBytes(3, i),
            randomBytes(TAG_BYTES, i + 1),
          );
    assert.deepEqual(mustNotice(link.b.receive(stale)), first, `stale frame ${i}`);
  }
  assert.equal(link.sb.peekState().tx.next, txBefore + 1);
  assert.equal(JSON.stringify(link.sb.peekState()), snapshot);
  assert.equal(link.sb.log.filter((c) => c.op === 'writeState' || c.op === 'readSlices' || c.op === 'zeroSlices').length, 0);
});

test('REQ-LNK-15 a notice is rebuilt when rx.next has changed, and states the new value', () => {
  const link = newLink({ slices: 16 });
  const f0 = ok(link.a.send(0x10, false, body(5, 0))).frame;
  const f1 = ok(link.a.send(0x10, false, body(5, 1))).frame;
  ok(link.b.receive(f0));
  const n1 = mustNotice(link.b.receive(f0));
  ok(link.b.receive(f1));
  const n2 = mustNotice(link.b.receive(f0));
  assert.notDeepEqual(n1, n2);
  assert.equal(link.sb.peekState().tx.next, 2);
  const stored = link.sb.peekState().rx.notice;
  assert.equal(stored?.rx_next, 2);
  assert.deepEqual(fromHex(stored?.frame ?? ''), n2);
});

test('REQ-LNK-15 two notices in a row are refused before any pad access, and a normal frame lifts the refusal', () => {
  const link = newLink({ slices: 16 });
  const f0 = ok(link.a.send(0x10, false, body(5, 0))).frame;
  const f1 = ok(link.a.send(0x10, false, body(5, 1))).frame;
  ok(link.b.receive(f0));
  const n1 = mustNotice(link.b.receive(f0));
  ok(link.b.receive(f1));
  const n2 = mustNotice(link.b.receive(f0));
  assert.equal(code(link.a.receive(n1)), 'STALE_NOTICE');
  const before = JSON.stringify(link.sa.peekState());
  link.sa.log.length = 0;
  assert.equal(code(link.a.receive(n2)), 'NOTICE_REFUSED');
  assert.equal(JSON.stringify(link.sa.peekState()), before);
  assert.equal(link.sa.log.filter((c) => c.op !== 'readMeta' && c.op !== 'readState').length, 0);
  // An application frame from b is accepted and clears the flag.
  const app = ok(link.b.send(0x10, false, body(3))).frame;
  ok(link.a.receive(app));
  assert.equal(link.sa.peekState().rx.after_notice, false);
});

test('REQ-LNK-15 notices cannot be bounced between honest parties', () => {
  const link = newLink({ slices: 64 });
  const fa = ok(link.a.send(0x10, false, body(5, 1))).frame;
  const fb = ok(link.b.send(0x10, false, body(5, 2))).frame;
  ok(link.b.receive(fa));
  ok(link.a.receive(fb));
  const aStart = link.sa.peekState().tx.next;
  const bStart = link.sb.peekState().tx.next;
  for (let round = 0; round < 1000; round++) {
    const toB = link.b.receive(fa);
    const nb = noticeOf(toB);
    if (nb !== null) link.a.receive(nb);
    const toA = link.a.receive(fb);
    const na = noticeOf(toA);
    if (na !== null) link.b.receive(na);
  }
  assert.ok(link.sa.peekState().tx.next - aStart <= 4, `a built ${link.sa.peekState().tx.next - aStart} notices`);
  assert.ok(link.sb.peekState().tx.next - bStart <= 4, `b built ${link.sb.peekState().tx.next - bStart} notices`);
  assert.equal(link.sa.peekState().status, 'ACTIVE');
  assert.equal(link.sb.peekState().status, 'ACTIVE');
});

test('REQ-LNK-15 no slice left for a notice: STALE_COUNTER with no notice and the state unchanged', () => {
  const link = newLink({ slices: 4 });
  const f0 = ok(link.a.send(0x10, false, body(5))).frame;
  ok(link.b.receive(f0));
  for (let i = 0; i < 4; i++) ok(link.b.send(0x10, false, body(3, i)));
  assert.equal(code(link.b.send(0x10, false, body(3))), 'PAD_EXHAUSTED');
  const before = JSON.stringify(link.sb.peekState());
  const r = link.b.receive(f0);
  assert.equal(noticeOf(r), null);
  assert.equal(JSON.stringify(link.sb.peekState()), before);
});

/** A validly tagged frame of type LINK_STALE sent by b at `counter`, as only a holder of the pad can make one. */
function forgeNoticeFromB(link: Link, counter: number, noticeBody: Uint8Array, prev: { counter: number; tag: Uint8Array } | null = null): Uint8Array {
  const key = link.sb.peekHalf('b2a').slice(counter * SLICE_BYTES, (counter + 1) * SLICE_BYTES);
  const frame = encodeFrame(
    { sealed: false, type: TYPE_LINK_STALE, dir: DIR_B, linkId: LINK_ID, counter, prev, bodyLen: noticeBody.length },
    noticeBody,
  );
  frame.set(poly1305(key, frame.subarray(0, frame.length - TAG_BYTES)), frame.length - TAG_BYTES);
  return frame;
}

test('REQ-LNK-15 a stale notice with a wrong body length is consumed and rejected', () => {
  const link = newLink({ slices: 8 });
  const forged = forgeNoticeFromB(link, 0, new Uint8Array(23).fill(1));
  const r = link.a.receive(forged);
  assert.equal(!r.ok && r.code, 'MALFORMED');
  const s = link.sa.peekState();
  assert.equal(s.rx.next, 1);
  assert.equal(s.status, 'ACTIVE');
  assert.equal(s.rx.after_notice, true);
  // The skipped slice is zero.
  assert.ok(link.sa.peekHalf('b2a').subarray(0, SLICE_BYTES).every((b) => b === 0));
});

test('REQ-LNK-15 a notice when this side has sent nothing is a fork', () => {
  const link = newLink({ slices: 8 });
  const forged = forgeNoticeFromB(link, 0, encodeNoticeBody(3, { counter: 2, tag: '11'.repeat(16) }));
  const r = link.a.receive(forged);
  assert.equal(!r.ok && r.code, 'CLONE_DETECTED');
  assert.equal(link.sa.peekState().status, 'SUSPECT_CLONE');
  // The alarm's counter is the larger of tx.next (0) and the notice's rx_next (3).
  const alarm = r.ok === false && r.code === 'CLONE_DETECTED' ? r.alarm : null;
  assert.ok(alarm !== null);
  const parsed = parseFrame(alarm);
  assert.ok(parsed.ok);
  assert.equal(parsed.header.counter, 3);
});

test('REQ-LNK-15 a notice whose rx_next is at or below tx.last.counter is never a fork, whatever its last says', () => {
  const link = newLink({ slices: 8 });
  const f0 = ok(link.a.send(0x10, false, body(5, 0))).frame;
  ok(link.a.send(0x10, false, body(5, 1)));
  ok(link.b.receive(f0));
  const forged = forgeNoticeFromB(link, 0, encodeNoticeBody(1, { counter: 0, tag: '22'.repeat(16) }));
  assert.equal(code(link.a.receive(forged)), 'STALE_NOTICE');
  assert.equal(link.sa.peekState().status, 'ACTIVE');
});

test('REQ-LNK-15 a sealed LINK_STALE frame is consumed and rejected, not read as a notice', () => {
  const link = newLink({ slices: 8 });
  const key = link.sb.peekHalf('b2a').slice(0, SLICE_BYTES);
  const frame = encodeFrame(
    { sealed: true, type: TYPE_LINK_STALE, dir: DIR_B, linkId: LINK_ID, counter: 0, prev: null, bodyLen: 24 },
    new Uint8Array(24).fill(7),
  );
  frame.set(poly1305(key, frame.subarray(0, frame.length - TAG_BYTES)), frame.length - TAG_BYTES);
  const r = link.a.receive(frame);
  assert.equal(!r.ok && r.code, 'MALFORMED');
  assert.equal(link.sa.peekState().rx.next, 2);
  assert.equal(link.sa.peekState().status, 'ACTIVE');
});

test('REQ-LNK-15 a notice crash inside its send steps never reuses a slice and is rebuilt afterwards', () => {
  for (const [op, phase] of [
    ['writeState', 'before'],
    ['readSlices', 'before'],
    ['zeroSlices', 'before'],
    ['writeState', 'after'],
  ] as const) {
    const link = newLink({ slices: 16 });
    const f0 = ok(link.a.send(0x10, false, body(5))).frame;
    ok(link.b.receive(f0));
    link.sb.failAt(op, phase, op === 'writeState' && phase === 'after' ? 2 : 1);
    assert.throws(() => link.b.receive(f0), `${op} ${phase}`);
    link.b = createEngine(link.sb);
    const n = mustNotice(link.b.receive(f0));
    const parsed = parseFrame(n);
    assert.ok(parsed.ok);
    // A crash before S2 leaves no trace (counter 0 again). After S2 the attempt's slice is spent and never reused,
    // unless S6 had completed, in which case the stored notice itself is sent again.
    const expectedMin = op === 'writeState' ? 0 : 1;
    assert.ok(parsed.header.counter >= expectedMin, `${op} ${phase}`);
    assert.equal(link.sb.peekState().status, 'ACTIVE');
    assert.equal(code(link.a.receive(n)), 'STALE_NOTICE');
  }
});
