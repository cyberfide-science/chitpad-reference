// REQ-LNK-12: crash safety at every step boundary. Written before the engine (build step B1).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, parseFrame, slicesConsumed, SLICE_BYTES } from '../src/index.ts';
import type { Half, LinkEngine } from '../src/index.ts';
import { InjectedCrash } from './memory-storage.ts';
import type { FaultOp, FaultPhase, MemoryStorage } from './memory-storage.ts';
import { body, isZero, newLink, ok, rng } from './support.ts';
import type { Link } from './support.ts';

interface Boundary {
  name: string;
  op: FaultOp;
  phase: FaultPhase;
  nth: number;
}

const SEND_BOUNDARIES: Boundary[] = [
  { name: 'before S2', op: 'writeState', phase: 'before', nth: 1 },
  { name: 'after S2', op: 'writeState', phase: 'after', nth: 1 },
  { name: 'after S3', op: 'readSlices', phase: 'after', nth: 1 },
  { name: 'after S5', op: 'zeroSlices', phase: 'after', nth: 1 },
  { name: 'after S6', op: 'writeState', phase: 'after', nth: 2 },
];

const RECEIVE_BOUNDARIES: Boundary[] = [
  { name: 'after R4', op: 'readSlices', phase: 'after', nth: 1 },
  { name: 'after R7', op: 'writeState', phase: 'after', nth: 1 },
  { name: 'after R8', op: 'zeroSlices', phase: 'after', nth: 1 },
];

/** Slice indices of `half` that were read from storage since the log was last cleared. */
function slicesRead(storage: MemoryStorage, half: Half): Set<number> {
  const out = new Set<number>();
  for (const call of storage.log) {
    if (call.op === 'readSlices' && call.half === half) {
      for (let i = 0; i < (call.count ?? 0); i++) out.add((call.from ?? 0) + i);
    }
  }
  return out;
}

/** After a fresh engine's recovery every slice below next is zero (REQ-LNK-12 item 4). */
function assertBelowNextZero(storage: MemoryStorage, txHalf: Half, rxHalf: Half): void {
  const s = storage.peekState();
  assert.ok(isZero(storage.peekHalf(txHalf).subarray(0, s.tx.next * SLICE_BYTES)), 'tx slices below next are zero');
  assert.ok(isZero(storage.peekHalf(rxHalf).subarray(0, s.rx.next * SLICE_BYTES)), 'rx slices below next are zero');
}

for (const boundary of SEND_BOUNDARIES) {
  test(`REQ-LNK-12 crash during send never reuses a slice: ${boundary.name}`, () => {
    const link = newLink();
    // One normal frame first, so the crashed frame has a predecessor to chain to.
    ok(link.b.receive(ok(link.a.send(0x10, false, body(10))).frame));
    const c0 = link.sa.peekState().tx.next;
    const bodyLen = 70;
    const k = slicesConsumed(true, bodyLen);

    link.sa.log.length = 0;
    link.sa.failAt(boundary.op, boundary.phase, boundary.nth);
    assert.throws(() => link.a.send(0x10, true, body(bodyLen)), InjectedCrash);
    const readByCrashedAttempt = slicesRead(link.sa, 'a2b');
    const afterS2 = boundary.name !== 'before S2';
    assert.equal(link.sa.peekState().tx.next, afterS2 ? c0 + k : c0, 'tx.next reflects whether S2 completed');

    // Fresh engine over the same storage runs recovery.
    const fresh: LinkEngine = createEngine(link.sa);
    assertBelowNextZero(link.sa, 'a2b', 'b2a');

    const second = ok(fresh.send(0x10, false, body(5)));
    for (let i = 0; i < second.slices; i++) {
      assert.ok(!readByCrashedAttempt.has(second.counter + i), `slice ${second.counter + i} was already read by the crashed attempt`);
    }
    if (afterS2) assert.ok(second.counter >= c0 + k, 'next send is at or above the crashed frame\'s c + k');

    // The peer accepts the next frame; gap equals the wasted slices; no fork.
    const received = ok(link.b.receive(second.frame));
    assert.equal(received.gap_slices, second.counter - c0);
    assert.equal(link.sb.peekState().status, 'ACTIVE');
    assert.equal(link.sa.peekState().status, 'ACTIVE');
  });
}

test('REQ-LNK-12 storage failure without a restart is recovered before the next send', () => {
  const link = newLink();
  link.sa.failAt('zeroSlices', 'before');
  assert.throws(() => link.a.send(0x10, true, body(70)), InjectedCrash);
  ok(link.a.send(0x10, true, body(70, 8))); // the same engine carries on
  assertBelowNextZero(link.sa, 'a2b', 'b2a');
});

test('REQ-LNK-12 storage failure without a restart is recovered before the next receive', () => {
  const link = newLink();
  const f1 = ok(link.a.send(0x10, true, body(70))).frame;
  const f2 = ok(link.a.send(0x10, true, body(70, 8))).frame;
  link.sb.failAt('zeroSlices', 'before');
  assert.throws(() => link.b.receive(f1), InjectedCrash);
  ok(link.b.receive(f2)); // the same engine carries on
  assertBelowNextZero(link.sb, 'b2a', 'a2b');
});

for (const boundary of RECEIVE_BOUNDARIES) {
  for (const sealed of [false, true]) {
    test(`REQ-LNK-12 crash during receive never re-accepts a frame: ${boundary.name}, sealed=${sealed}`, () => {
      const link = newLink();
      const original = body(100);
      const frame = ok(link.a.send(0x10, sealed, original)).frame;

      link.sb.failAt(boundary.op, boundary.phase, boundary.nth);
      let accepted = 0;
      assert.throws(() => link.b.receive(frame), InjectedCrash);

      const fresh = createEngine(link.sb);
      assertBelowNextZero(link.sb, 'b2a', 'a2b');
      const again = fresh.receive(frame);
      if (again.ok) {
        accepted += 1;
        assert.deepEqual(again.body, original);
      }
      if (boundary.name === 'after R4') {
        assert.equal(accepted, 1, 'nothing was persisted, so the frame is accepted once');
      } else {
        assert.equal(accepted, 0, 'R7 was durable, so the frame is stale');
        assert.equal(again.ok === false && again.code, 'STALE_COUNTER');
        assert.equal(link.sb.peekState().rx.next, slicesConsumed(sealed, original.length));
      }
      assert.equal(link.sb.peekState().status, 'ACTIVE');
    });
  }
}

test('REQ-LNK-12 recovery zeroes a crash window and persists erased_to', () => {
  const link = newLink();
  link.sa.failAt('zeroSlices', 'before', 1);
  assert.throws(() => link.a.send(0x10, true, body(64)), InjectedCrash);
  const spent = link.sa.peekState().tx;
  assert.ok(spent.next > spent.erased_to, 'a window is open');
  assert.ok(!isZero(link.sa.peekHalf('a2b').subarray(0, spent.next * SLICE_BYTES)));
  createEngine(link.sa);
  const s = link.sa.peekState();
  assert.equal(s.tx.erased_to, s.tx.next);
  assert.equal(s.rx.erased_to, s.rx.next);
  assertBelowNextZero(link.sa, 'a2b', 'b2a');
});

test('REQ-LNK-12 recovery never lowers a counter', () => {
  const link = newLink();
  ok(link.a.send(0x10, true, body(100)));
  const before = link.sa.peekState();
  createEngine(link.sa);
  const after = link.sa.peekState();
  assert.equal(after.tx.next, before.tx.next);
  assert.equal(after.rx.next, before.rx.next);
});

test('REQ-LNK-12 random operation sequences with random crashes', () => {
  const OPS: FaultOp[] = ['writeState', 'readSlices', 'zeroSlices'];
  const PHASES: FaultPhase[] = ['before', 'after'];
  let noticesSeen = 0;
  let noticesDelivered = 0;
  for (let seq = 0; seq < 1000; seq++) {
    const rand = rng(seq + 5000);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
    const link: Link = newLink({ slices: 64, seed: seq + 1 });
    const store = { a: link.sa, b: link.sb };
    const engine: Record<'a' | 'b', LinkEngine> = { a: link.a, b: link.b };
    const inflight: Record<'a' | 'b', Uint8Array[]> = { a: [], b: [] };
    const covered: Record<'a' | 'b', Set<number>> = { a: new Set(), b: new Set() };
    const sentBodies = new Map<string, Uint8Array>();
    const accepted = new Set<string>();
    // Stale notices (REQ-LNK-15): each one built is delivered to the other side or dropped. `built` holds the
    // counters of the notices each half has returned; `taken` counts the non-notice frames it accepted.
    const built: Record<'a' | 'b', Set<number>> = { a: new Set(), b: new Set() };
    const taken: Record<'a' | 'b', number> = { a: 0, b: 0 };

    for (let step = 0; step < 40; step++) {
      const who = pick(['a', 'b'] as const);
      const peer = who === 'a' ? 'b' : 'a';
      const action = pick(['send', 'send', 'deliver', 'deliver', 'deliver', 'drop', 'dupe'] as const);
      const crash = (action === 'send' || action === 'deliver') && rand() < 0.25;
      if (crash) store[who].failAt(pick(OPS), pick(PHASES), 1 + Math.floor(rand() * 2));
      try {
        if (action === 'send') {
          const len = Math.floor(rand() * 100);
          const sealed = rand() < 0.5;
          const payload = body(len, seq * 100 + step);
          const r = engine[who].send(0x10, sealed, payload);
          if (r.ok) {
            const parsed = parseFrame(r.frame);
            assert.ok(parsed.ok);
            const k = slicesConsumed(parsed.header.sealed, parsed.header.bodyLen);
            for (let i = 0; i < k; i++) {
              const idx: number = parsed.header.counter + i;
              assert.ok(!covered[who].has(idx), `seq ${seq} step ${step}: slice ${idx} covered by two frames`);
              covered[who].add(idx);
            }
            sentBodies.set(`${who}:${parsed.header.counter}`, payload);
            inflight[who].push(r.frame);
          } else {
            assert.equal(r.code, 'PAD_EXHAUSTED', `seq ${seq} step ${step}`);
          }
        } else if (action === 'deliver') {
          const queue = inflight[peer];
          if (queue.length > 0) {
            const idx = Math.floor(rand() * queue.length);
            const frame = queue[idx] as Uint8Array;
            if (rand() < 0.7) queue.splice(idx, 1);
            const r = engine[who].receive(frame);
            if (r.ok) {
              const key = `${peer}:${r.counter}`;
              assert.ok(!accepted.has(key), `seq ${seq} step ${step}: frame ${key} accepted twice`);
              accepted.add(key);
              taken[who] += 1;
              assert.deepEqual(r.body, sentBodies.get(key));
            } else {
              assert.ok(['STALE_COUNTER', 'STALE_NOTICE', 'NOTICE_REFUSED'].includes(r.code), `seq ${seq} step ${step}: ${r.code}`);
              if (r.code === 'STALE_COUNTER' && r.notice !== null) {
                const parsed = parseFrame(r.notice);
                assert.ok(parsed.ok);
                if (!built[who].has(parsed.header.counter)) {
                  // A notice is one slice, and no slice may be covered by two frames (ledger C-04).
                  assert.ok(!covered[who].has(parsed.header.counter), `seq ${seq} step ${step}: notice slice covered twice`);
                  covered[who].add(parsed.header.counter);
                  built[who].add(parsed.header.counter);
                  noticesSeen += 1;
                }
                // Deliver the notice to the other side or drop it.
                if (rand() < 0.6) {
                  inflight[who].push(r.notice);
                  noticesDelivered += 1;
                }
              }
            }
          }
        } else if (action === 'drop') {
          const queue = inflight[who];
          if (queue.length > 0) queue.splice(Math.floor(rand() * queue.length), 1);
        } else {
          const queue = inflight[who];
          if (queue.length > 0) queue.push(queue[Math.floor(rand() * queue.length)] as Uint8Array);
        }
      } catch (e) {
        if (!(e instanceof InjectedCrash)) throw e;
        engine[who] = createEngine(store[who]);
      } finally {
        store.a.clearFault();
        store.b.clearFault();
      }
      for (const side of ['a', 'b'] as const) {
        assert.ok(built[side].size <= 2 * taken[side] + 2, `seq ${seq} step ${step}: ${side} built ${built[side].size} notices after accepting ${taken[side]} frames`);
      }
      assert.equal(store.a.peekState().status, 'ACTIVE', `seq ${seq} step ${step}: a left ACTIVE`);
      assert.equal(store.b.peekState().status, 'ACTIVE', `seq ${seq} step ${step}: b left ACTIVE`);
    }
    // A final restart of both sides leaves every spent slice zero.
    createEngine(store.a);
    createEngine(store.b);
    assertBelowNextZero(store.a, 'a2b', 'b2a');
    assertBelowNextZero(store.b, 'b2a', 'a2b');
  }
  // The generator really does produce notices, and queues some of them for delivery.
  assert.ok(noticesSeen > 200, `notices built: ${noticesSeen}`);
  assert.ok(noticesDelivered > 100, `notices queued: ${noticesDelivered}`);
});
