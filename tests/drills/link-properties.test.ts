// QA plan item 3 (slice-plan.md): a second, independently designed generator for the link layer's three invariants.
// Where REQ-LNK-12's own generator walks one sequence of send / receive / crash steps, this one models a lossy,
// reordering, duplicating network between two engines and crashes either party at a random storage call. Invariants:
//   I1  no slice index is covered by two frames that `send` returned, on either half;
//   I2  no frame is accepted twice, and an accepted body is exactly what was sent;
//   I3  no honest sequence ever produces SUSPECT_CLONE or LOCKED;
// plus: counters never move backwards, and the only refusals an honest peer meets are STALE_COUNTER and PAD_EXHAUSTED.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine, peekHeader } from '../../packages/link/src/index.ts';
import type { LinkEngine, ReceiveResult } from '../../packages/link/src/index.ts';
import type { FaultOp } from '../../packages/link/test/memory-storage.ts';
import { InjectedCrash } from '../../packages/link/test/memory-storage.ts';
import { newLink, randomBytes, rng } from '../../packages/link/test/support.ts';
import type { Link } from '../../packages/link/test/support.ts';

type Side = 'A' | 'B';
interface InFlight {
  from: Side;
  frame: Uint8Array;
  body: Uint8Array;
  type: number;
  counter: number;
  deliveries: number;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const FAULT_OPS: FaultOp[] = ['readState', 'writeState', 'readSlices', 'zeroSlices'];

function sequence(seed: number): { sent: number; accepted: number; crashes: number } {
  const rnd = rng(seed ^ 0x9e3779b9);
  const pick = (n: number): number => Math.floor(rnd() * n);
  const link: Link = newLink({ slices: 160, seed });
  const storage = { A: link.sa, B: link.sb };
  const engine: Record<Side, LinkEngine> = { A: link.a, B: link.b };
  const other = (s: Side): Side => (s === 'A' ? 'B' : 'A');
  const halfOf = (s: Side): 'a2b' | 'b2a' => (s === 'A' ? 'a2b' : 'b2a');

  const used = { A: new Set<number>(), B: new Set<number>() };
  const acceptedTimes = new Map<string, number>();
  const flying: InFlight[] = [];
  const lastTx = { A: 0, B: 0 };
  const lastRx = { A: 0, B: 0 };
  let sent = 0;
  let accepted = 0;
  let crashes = 0;

  /** A restart: a new engine over the same storage (its construction runs recovery, which may itself be hit by the armed fault). */
  const restart = (s: Side): void => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        engine[s] = createEngine(storage[s]);
        return;
      } catch (e) {
        if (!(e instanceof InjectedCrash)) throw e;
        crashes++;
      }
    }
    storage[s].clearFault();
    engine[s] = createEngine(storage[s]);
  };

  const checkState = (where: string): void => {
    for (const s of ['A', 'B'] as Side[]) {
      const st = storage[s].peekState();
      assert.equal(st.status, 'ACTIVE', `I3 (seed ${seed}, ${where}): ${s} left ACTIVE: ${st.status} ${String(st.status_reason)}`);
      assert.ok(st.tx.next >= lastTx[s], `seed ${seed}: ${s} tx.next moved backwards`);
      assert.ok(st.rx.next >= lastRx[s], `seed ${seed}: ${s} rx.next moved backwards`);
      lastTx[s] = st.tx.next;
      lastRx[s] = st.rx.next;
    }
  };

  const doSend = (from: Side): void => {
    const sealed = rnd() < 0.4;
    const body = randomBytes(sealed ? 1 + pick(100) : pick(60), seed * 1000 + sent);
    const type = 0x10 + pick(200);
    if (rnd() < 0.15) storage[from].failAt(pick(2) === 0 ? 'writeState' : FAULT_OPS[pick(FAULT_OPS.length)] as FaultOp, pick(2) === 0 ? 'before' : 'after', 1 + pick(2));
    try {
      const r = engine[from].send(type, sealed, body);
      storage[from].clearFault();
      if (!r.ok) {
        assert.equal(r.code, 'PAD_EXHAUSTED', `seed ${seed}: an honest send was refused with ${r.code}`);
        return;
      }
      for (let i = r.counter; i < r.counter + r.slices; i++) {
        assert.equal(used[from].has(i), false, `I1 (seed ${seed}): slice ${i} of ${halfOf(from)} keys two frames`);
        used[from].add(i);
      }
      sent++;
      flying.push({ from, frame: r.frame, body, type, counter: r.counter, deliveries: 0 });
    } catch (e) {
      if (!(e instanceof InjectedCrash)) throw e;
      crashes++;
      storage[from].clearFault();
      restart(from);
    }
  };

  const doDeliver = (item: InFlight): void => {
    const to = other(item.from);
    if (rnd() < 0.12) storage[to].failAt(FAULT_OPS[pick(FAULT_OPS.length)] as FaultOp, pick(2) === 0 ? 'before' : 'after', 1 + pick(2));
    item.deliveries++;
    try {
      const r = engine[to].receive(item.frame);
      storage[to].clearFault();
      if (r.ok) {
        const key = hex(item.frame);
        const times = (acceptedTimes.get(key) ?? 0) + 1;
        acceptedTimes.set(key, times);
        assert.equal(times, 1, `I2 (seed ${seed}): a frame was accepted ${times} times`);
        assert.deepEqual(r.body, item.body, `I2 (seed ${seed}): the accepted body differs from the one sent`);
        assert.equal(r.type, item.type);
        accepted++;
      } else {
        assert.equal(r.code, 'STALE_COUNTER', `seed ${seed}: an honest frame met ${r.code}`);
      }
    } catch (e) {
      if (!(e instanceof InjectedCrash)) throw e;
      crashes++;
      storage[to].clearFault();
      restart(to);
    }
  };

  for (let step = 0; step < 220; step++) {
    const roll = rnd();
    if (roll < 0.34) doSend(pick(2) === 0 ? 'A' : 'B');
    else if (roll < 0.76 && flying.length > 0) {
      // Reorder freely: any frame still in flight, oldest or newest or anywhere between.
      const at = pick(flying.length);
      const item = flying[at] as InFlight;
      doDeliver(item);
      if (rnd() < 0.7) flying.splice(at, 1);
    } else if (roll < 0.86 && flying.length > 0) {
      flying.splice(pick(flying.length), 1); // lost in the network
    } else if (roll < 0.93) {
      // Duplicate delivery of something already delivered (a replay).
      const again = flying.find((f) => f.deliveries > 0);
      if (again !== undefined) doDeliver(again);
    } else {
      restart(pick(2) === 0 ? 'A' : 'B'); // a restart with no crash
    }
    checkState(`step ${step}`);
  }
  return { sent, accepted, crashes };
}

test('QA plan 3: no slice keys two frames, no frame is accepted twice, no false SUSPECT_CLONE (400 sequences, crashes and reordering)', () => {
  let sent = 0;
  let accepted = 0;
  let crashes = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const r = sequence(seed);
    sent += r.sent;
    accepted += r.accepted;
    crashes += r.crashes;
  }
  // The generator must actually exercise what it claims to.
  assert.ok(sent > 10_000, `frames sent: ${sent}`);
  assert.ok(accepted > 5_000, `frames accepted: ${accepted}`);
  assert.ok(crashes > 1_000, `crashes injected: ${crashes}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// D-SLC-06, QA plan item 8: the notice-aware generator. Same network (loss, reordering, duplication, crashes at random
// storage calls), but every stale notice an engine hands back is itself a frame in flight, delivered or dropped like any
// other, and the adversary adds what it can without a key: replays of any frame ever sent, copies with a flipped tag bit
// at a counter the receiver has already passed, and "bounce" phases in which every notice is ferried to the other side at
// once. Invariants, on top of I1 to I3 (notices occupy slices too, so I1 covers them):
//   N1  no notice makes a false alarm: no CLONE_DETECTED and no SUSPECT_CLONE in any honest history;
//   N2  the bound of ledger C-15: at no time has a party built more than 2 * n + 2 notices, n being the non-notice
//       frames it has accepted;
//   N3  the only results a notice meets are STALE_NOTICE, NOTICE_REFUSED and (when the notice itself is stale) STALE_COUNTER.
// ---------------------------------------------------------------------------------------------------------------------

interface Item {
  from: Side;
  frame: Uint8Array;
  /** Null for a notice. */
  body: Uint8Array | null;
  type: number;
  counter: number;
  notice: boolean;
}

interface NoticeRun {
  sent: number;
  accepted: number;
  crashes: number;
  noticesBuilt: number;
  noticesAccepted: number;
  noticesRefused: number;
  staleAnswered: number;
}

function noticeSequence(seed: number): NoticeRun {
  const rnd = rng(seed ^ 0x51ed270b);
  const pick = (n: number): number => Math.floor(rnd() * n);
  const link: Link = newLink({ slices: 200, seed: seed + 5000 });
  const storage = { A: link.sa, B: link.sb };
  const engine: Record<Side, LinkEngine> = { A: link.a, B: link.b };
  const other = (s: Side): Side => (s === 'A' ? 'B' : 'A');

  const used = { A: new Set<number>(), B: new Set<number>() };
  const accepted = { A: 0, B: 0 }; // non-notice frames accepted, per receiving party
  const built = { A: new Set<string>(), B: new Set<string>() }; // distinct notices persisted by each party
  const acceptedTimes = new Map<string, number>();
  const flying: Item[] = [];
  const history: Item[] = []; // everything ever sent or built, for replays
  const known = new Set<string>(); // frames already registered, so that a re-issued notice is not registered twice
  const lastTx = { A: 0, B: 0 };
  const lastRx = { A: 0, B: 0 };
  const run: NoticeRun = { sent: 0, accepted: 0, crashes: 0, noticesBuilt: 0, noticesAccepted: 0, noticesRefused: 0, staleAnswered: 0 };

  const restart = (s: Side): void => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        engine[s] = createEngine(storage[s]);
        return;
      } catch (e) {
        if (!(e instanceof InjectedCrash)) throw e;
        run.crashes++;
      }
    }
    storage[s].clearFault();
    engine[s] = createEngine(storage[s]);
  };

  /** I1, N1, N2 and monotonic counters, checked from the persisted state after every step. */
  const check = (where: string): void => {
    for (const s of ['A', 'B'] as Side[]) {
      const st = storage[s].peekState();
      assert.equal(st.status, 'ACTIVE', `N1 (seed ${seed}, ${where}): ${s} left ACTIVE: ${st.status} ${String(st.status_reason)}`);
      assert.ok(st.tx.next >= lastTx[s], `seed ${seed}: ${s} tx.next moved backwards`);
      assert.ok(st.rx.next >= lastRx[s], `seed ${seed}: ${s} rx.next moved backwards`);
      lastTx[s] = st.tx.next;
      lastRx[s] = st.rx.next;
      if (st.rx.notice !== null && !built[s].has(st.rx.notice.frame)) {
        built[s].add(st.rx.notice.frame);
        run.noticesBuilt++;
        const h = peekHeader(Uint8Array.from(Buffer.from(st.rx.notice.frame, 'hex')));
        assert.ok(h.ok);
        if (h.ok) {
          assert.equal(used[s].has(h.header.counter), false, `I1 (seed ${seed}): the notice's slice ${h.header.counter} also keys another frame of ${s}`);
          used[s].add(h.header.counter);
        }
      }
      assert.ok(built[s].size <= 2 * accepted[s] + 2, `N2 (seed ${seed}, ${where}): ${s} built ${built[s].size} notices after accepting ${accepted[s]} frames`);
    }
  };

  const register = (item: Item): void => {
    const key = hex(item.frame);
    if (known.has(key)) return;
    known.add(key);
    flying.push(item);
    history.push(item);
  };

  const doSend = (from: Side): void => {
    const sealed = rnd() < 0.4;
    const body = randomBytes(sealed ? 1 + pick(100) : pick(60), seed * 1000 + run.sent);
    const type = 0x10 + pick(200);
    if (rnd() < 0.12) storage[from].failAt(pick(2) === 0 ? 'writeState' : (FAULT_OPS[pick(FAULT_OPS.length)] as FaultOp), pick(2) === 0 ? 'before' : 'after', 1 + pick(2));
    try {
      const r = engine[from].send(type, sealed, body);
      storage[from].clearFault();
      if (!r.ok) {
        assert.equal(r.code, 'PAD_EXHAUSTED', `seed ${seed}: an honest send was refused with ${r.code}`);
        return;
      }
      for (let i = r.counter; i < r.counter + r.slices; i++) {
        assert.equal(used[from].has(i), false, `I1 (seed ${seed}): slice ${i} keys two frames of ${from}`);
        used[from].add(i);
      }
      run.sent++;
      register({ from, frame: r.frame, body, type, counter: r.counter, notice: false });
    } catch (e) {
      if (!(e instanceof InjectedCrash)) throw e;
      run.crashes++;
      storage[from].clearFault();
      restart(from);
    }
  };

  /** Delivers `item` to the other party, with an optional crash, and applies every invariant to the outcome. */
  const deliver = (item: Item, fabricated = false): ReceiveResult | null => {
    const to = other(item.from);
    if (rnd() < 0.1) storage[to].failAt(FAULT_OPS[pick(FAULT_OPS.length)] as FaultOp, pick(2) === 0 ? 'before' : 'after', 1 + pick(2));
    const lastBefore = storage[to].peekState().rx.last?.tag ?? null;
    let result: ReceiveResult | null = null;
    try {
      result = engine[to].receive(item.frame);
      storage[to].clearFault();
    } catch (e) {
      if (!(e instanceof InjectedCrash)) throw e;
      run.crashes++;
      storage[to].clearFault();
      restart(to);
    }
    // Whatever happened, a frame is accepted exactly when the persisted last tag changed (a crash after R7 counts).
    const lastAfter = storage[to].peekState().rx.last?.tag ?? null;
    if (lastAfter !== lastBefore) {
      assert.equal(fabricated, false, `seed ${seed}: a fabricated frame was accepted`);
      if (!item.notice) {
        accepted[to]++;
        run.accepted++;
      }
    }
    if (result === null) return null;
    if (result.ok) {
      const key = hex(item.frame);
      const times = (acceptedTimes.get(key) ?? 0) + 1;
      acceptedTimes.set(key, times);
      assert.equal(times, 1, `I2 (seed ${seed}): a frame was accepted ${times} times`);
      assert.equal(item.notice, false, `seed ${seed}: a notice was accepted as an application frame`);
      assert.deepEqual(result.body, item.body, `I2 (seed ${seed}): the accepted body differs from the one sent`);
      return result;
    }
    if (item.notice) {
      assert.ok(['STALE_NOTICE', 'NOTICE_REFUSED', 'STALE_COUNTER'].includes(result.code), `N3 (seed ${seed}): a notice met ${result.code}`);
      if (result.code === 'STALE_NOTICE') run.noticesAccepted++;
      if (result.code === 'NOTICE_REFUSED') run.noticesRefused++;
    } else {
      assert.equal(result.code, 'STALE_COUNTER', `seed ${seed}: an honest frame met ${result.code}`);
    }
    if (result.code === 'STALE_COUNTER') {
      run.staleAnswered++;
      // The notice is a frame in flight like any other: it may be delivered, dropped, reordered or duplicated.
      if (result.notice !== null) {
        const h = peekHeader(result.notice);
        assert.ok(h.ok);
        if (h.ok) register({ from: to, frame: result.notice, body: null, type: h.header.type, counter: h.header.counter, notice: true });
      }
    }
    return result;
  };

  /** The adversary replays a frame it has seen, to the party it was meant for. */
  const replay = (): void => {
    if (history.length === 0) return;
    deliver(history[pick(history.length)] as Item);
  };

  /** The adversary flips a tag bit of a frame the receiver has already passed: stale, so it cannot be verified, and it must cost no more than a replay. */
  const fabricate = (): void => {
    const old = history.filter((h) => storage[other(h.from)].peekState().rx.next > h.counter);
    if (old.length === 0) return;
    const src = old[pick(old.length)] as Item;
    const frame = src.frame.slice();
    const at = frame.length - 1 - pick(16);
    frame[at] = (frame[at] as number) ^ (1 << pick(8));
    deliver({ ...src, frame, notice: false, body: null }, true);
  };

  /** Notices ferried to the other side the moment they are made, for a number of rounds: the attack the bound exists for. */
  const bounce = (): void => {
    const rounds = 2 + pick(8);
    for (let r = 0; r < rounds; r++) {
      const target = pick(2) === 0 ? 'A' : 'B';
      const stale = history.filter((h) => !h.notice && h.from === other(target) && storage[target].peekState().rx.next > h.counter);
      if (stale.length === 0) return;
      const before = flying.length;
      deliver(stale[pick(stale.length)] as Item);
      // Anything that was just made is delivered at once, then what that made, and so on.
      let at = before;
      for (let hops = 0; hops < 4 && at < flying.length; hops++) {
        const next = flying[at] as Item;
        at++;
        if (next.notice) deliver(next);
      }
      check(`bounce round ${r}`);
    }
  };

  for (let step = 0; step < 240; step++) {
    const roll = rnd();
    if (roll < 0.3) doSend(pick(2) === 0 ? 'A' : 'B');
    else if (roll < 0.55 && flying.length > 0) {
      const at = pick(flying.length);
      deliver(flying[at] as Item);
      if (rnd() < 0.7) flying.splice(at, 1);
    } else if (roll < 0.62 && flying.length > 0) flying.splice(pick(flying.length), 1); // lost in the network
    else if (roll < 0.74) replay();
    else if (roll < 0.8) fabricate();
    else if (roll < 0.88) bounce();
    else if (roll < 0.94) restart(pick(2) === 0 ? 'A' : 'B');
    else if (flying.length > 0) deliver(flying[pick(flying.length)] as Item); // duplicate delivery
    check(`step ${step}`);
  }
  return run;
}

test('REQ-LNK-15, ledger C-15: notices delivered, dropped, replayed and bounced never raise a false alarm and never exceed 2n + 2 per party (1,000 sequences)', () => {
  const total: NoticeRun = { sent: 0, accepted: 0, crashes: 0, noticesBuilt: 0, noticesAccepted: 0, noticesRefused: 0, staleAnswered: 0 };
  for (let seed = 1; seed <= 1000; seed++) {
    const r = noticeSequence(seed);
    for (const key of Object.keys(total) as (keyof NoticeRun)[]) total[key] += r[key];
  }
  // The generator must actually exercise what it claims to: notices built, accepted and refused, and crashes among them.
  assert.ok(total.sent > 15_000, `frames sent: ${total.sent}`);
  assert.ok(total.accepted > 8_000, `application frames accepted: ${total.accepted}`);
  assert.ok(total.noticesBuilt > 5_000, `notices built: ${total.noticesBuilt}`);
  assert.ok(total.noticesAccepted > 1_000, `notices accepted: ${total.noticesAccepted}`);
  assert.ok(total.noticesRefused > 50, `second notices in a row refused: ${total.noticesRefused}`);
  assert.ok(total.crashes > 1_000, `crashes injected: ${total.crashes}`);
});

test('REQ-LNK-15 Notices cannot be bounced between honest parties: after 1,000 rounds of replays and ferried notices neither side has built more than 4', () => {
  const link: Link = newLink({ slices: 64, seed: 77 });
  const sent = link.a.send(0x10, false, randomBytes(8, 1));
  const back = link.b.send(0x10, false, randomBytes(8, 2));
  assert.ok(sent.ok && back.ok);
  if (!sent.ok || !back.ok) return;
  assert.ok(link.b.receive(sent.frame).ok);
  assert.ok(link.a.receive(back.frame).ok);
  const builtOf = (s: Side): number => (s === 'A' ? link.sa : link.sb).peekState().tx.next - 1; // one application frame sent each
  for (let round = 0; round < 1000; round++) {
    // An old frame is replayed to each side, and every notice produced is delivered to the other side.
    const rounds: [Uint8Array, LinkEngine, LinkEngine][] = [[sent.frame, link.b, link.a], [back.frame, link.a, link.b]];
    for (const [frame, to, from] of rounds) {
      const r = to.receive(frame);
      assert.equal(r.ok, false);
      if (!r.ok && r.code === 'STALE_COUNTER' && r.notice !== null) {
        const answer = from.receive(r.notice);
        assert.equal(answer.ok, false);
        if (!answer.ok) assert.ok(['STALE_NOTICE', 'NOTICE_REFUSED', 'STALE_COUNTER'].includes(answer.code), `a notice met ${answer.code}`);
      }
    }
  }
  assert.ok(builtOf('A') <= 4, `A built ${builtOf('A')} notices`);
  assert.ok(builtOf('B') <= 4, `B built ${builtOf('B')} notices`);
  assert.equal(link.sa.peekState().status, 'ACTIVE');
  assert.equal(link.sb.peekState().status, 'ACTIVE');
});
