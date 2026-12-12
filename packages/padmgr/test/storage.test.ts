// REQ-PAD-02 and REQ-PAD-03: state durability, fail-closed state, erasure on disk, recovery.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEngine, freshLinkState, InvalidStateError, parseFrame, SLICE_BYTES } from '@chitpad/link';
import type { Half, LinkState, LinkStorage } from '@chitpad/link';
import { FileStorage, inspectPadDir, parseState, STATE_JSON, stateToJson } from '../src/index.ts';
import { bytesOf, makePad, memoryEngine, randomBytes, scratch, writeState } from './support.ts';
import type { TestPad } from './support.ts';

function open(dir: string, party: string): FileStorage {
  return new FileStorage(dir, inspectPadDir(dir, party, { requireState: false }));
}

const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) out[name] = readFileSync(join(dir, name)).toString('hex');
  return out;
}

test('REQ-PAD-02 state survives a kill between operations', () => {
  const pad = makePad(scratch());
  const first = createEngine(open(pad.dirA, 'alice'));
  for (let i = 0; i < 5; i++) assert.equal(first.send(16, false, bytesOf(`m${i}`)).ok, true);
  // "Killed": the engine and storage are dropped without any shutdown step.
  const storage = open(pad.dirA, 'alice');
  const again = createEngine(storage);
  assert.equal(storage.readState().tx.next, 5);
  const r = again.send(16, false, bytesOf('next'));
  assert.ok(r.ok && r.counter === 5);
});

test('REQ-PAD-02 writeState leaves no temporary file and a state that parses', () => {
  const pad = makePad(scratch());
  const storage = open(pad.dirA, 'alice');
  const state = freshLinkState();
  state.tx.next = 3;
  state.tx.erased_to = 3;
  state.tx.last = { counter: 2, tag: 'ab'.repeat(16) };
  storage.writeState(state);
  assert.equal(existsSync(join(pad.dirA, 'state.json.tmp')), false);
  assert.deepEqual(readdirSync(pad.dirA).filter((n) => /^state\.json\.tmp/.test(n)), []);
  assert.deepEqual(storage.readState(), state);
});

test('REQ-PAD-02 leftover temporary file of another process is ignored and deleted', () => {
  const pad = makePad(scratch());
  const real: LinkState = { ...freshLinkState(), tx: { next: 5, erased_to: 5, last: null } };
  const decoy: LinkState = { ...freshLinkState(), tx: { next: 99, erased_to: 99, last: null } };
  writeState(pad.dirA, real);
  writeFileSync(join(pad.dirA, 'state.json.tmp-4242'), stateToJson(decoy));
  const storage = open(pad.dirA, 'alice');
  assert.equal(storage.readState().tx.next, 5);
  assert.equal(existsSync(join(pad.dirA, 'state.json.tmp-4242')), false);
});

test('REQ-PAD-02 leftover temporary file is ignored and deleted', () => {
  const pad = makePad(scratch());
  const real: LinkState = { ...freshLinkState(), tx: { next: 5, erased_to: 5, last: null } };
  const decoy: LinkState = { ...freshLinkState(), tx: { next: 32, erased_to: 32, last: null } };
  writeState(pad.dirA, real);
  writeFileSync(join(pad.dirA, 'state.json.tmp'), stateToJson(decoy));
  const storage = open(pad.dirA, 'alice');
  assert.equal(storage.readState().tx.next, 5);
  assert.equal(existsSync(join(pad.dirA, 'state.json.tmp')), false);
});

const defects: Array<[string, (dir: string) => void]> = [
  ['deleted', (dir) => unlinkSync(join(dir, STATE_JSON))],
  ['truncated to half its length', (dir) => truncateSync(join(dir, STATE_JSON), Math.floor(statSync(join(dir, STATE_JSON)).size / 2))],
  [
    'valid JSON with tx.next = -1',
    (dir) => {
      const s = JSON.parse(readFileSync(join(dir, STATE_JSON), 'utf8')) as { tx: { next: number } };
      s.tx.next = -1;
      writeFileSync(join(dir, STATE_JSON), JSON.stringify(s));
    },
  ],
  [
    'valid JSON with tx.erased_to greater than tx.next',
    (dir) => {
      const s = JSON.parse(readFileSync(join(dir, STATE_JSON), 'utf8')) as { tx: { next: number; erased_to: number } };
      s.tx.erased_to = s.tx.next + 1;
      writeFileSync(join(dir, STATE_JSON), JSON.stringify(s));
    },
  ],
];

for (const [name, damage] of defects) {
  test(`REQ-PAD-02 unusable state fails closed: ${name}`, () => {
    const pad = makePad(scratch());
    damage(pad.dirA);
    const before = snapshot(pad.dirA);
    const storage = open(pad.dirA, 'alice');
    assert.throws(() => storage.readState(), InvalidStateError);
    const engine = createEngine(storage);
    const r = engine.send(16, false, bytesOf('hello'));
    assert.deepEqual(r, { ok: false, code: 'INVALID_STATE' });
    const fromPeer = memoryEngine(pad, 'b', 'alice', 'w1').engine.send(16, false, bytesOf('hi'));
    assert.ok(fromPeer.ok);
    const rx = engine.receive((fromPeer as { frame: Uint8Array }).frame);
    assert.equal(!rx.ok && rx.code, 'INVALID_STATE');
    assert.deepEqual(snapshot(pad.dirA), before, 'pad files are byte-identical');
    assert.equal(existsSync(join(pad.dirA, STATE_JSON)) === (name !== 'deleted'), true, 'no state file was created or replaced');
  });
}

test('REQ-PAD-02 readState rejects every malformed field', () => {
  const slices = 8;
  const good = JSON.parse(stateToJson(freshLinkState())) as Record<string, unknown>;
  interface Raw {
    format: unknown;
    status: unknown;
    status_reason: unknown;
    tx: Record<string, unknown>;
    rx: Record<string, unknown>;
  }
  const mutate = (f: (s: Raw) => void): unknown => {
    const s = structuredClone(good) as unknown as Raw;
    f(s);
    return s;
  };
  const bad: unknown[] = [
    null,
    [],
    mutate((s) => (s.format = 'chitpad-state/2')),
    mutate((s) => (s.status = 'ACTIVEX')),
    mutate((s) => (s.status_reason = 4)),
    mutate((s) => (s.tx.next = 1.5)),
    mutate((s) => (s.tx.next = slices + 1)),
    mutate((s) => (s.rx.next = -1)),
    mutate((s) => (s.rx.rejects = -1)),
    mutate((s) => (s.rx.erased_to = 1)),
    mutate((s) => (s.tx.last = { counter: 1, tag: 'zz' })),
    mutate((s) => (s.rx.last = { counter: -1, tag: '00'.repeat(16) })),
    mutate((s) => Reflect.deleteProperty(s, 'tx')),
  ];
  for (const b of bad) assert.throws(() => parseState(b, slices), InvalidStateError, JSON.stringify(b));
  assert.deepEqual(parseState(good, slices), freshLinkState());
});

test('REQ-PAD-03 used slices are zero on disk after a sealed send', () => {
  const pad = makePad(scratch());
  const engine = createEngine(open(pad.dirA, 'alice'));
  const r = engine.send(16, true, randomBytes(100, 9));
  assert.ok(r.ok && r.slices === 5);
  const file = readFileSync(join(pad.dirA, 'a2b.pad'));
  assert.equal(file.length, pad.slices * SLICE_BYTES);
  assert.ok(isZero(file.subarray(0, 160)), 'bytes 0 to 159 are zero');
  assert.equal(isZero(file.subarray(160, 192)), false, 'the next slice is untouched');
  assert.deepEqual(new Uint8Array(file.subarray(160)), pad.a2b.subarray(160));
  assert.equal(statSync(join(pad.dirB, 'a2b.pad')).size, file.length);
});

test('REQ-PAD-03 a receive zeroes the slices it used on the receive half', () => {
  const pad = makePad(scratch());
  const peer = memoryEngine(pad, 'a');
  const sent = peer.engine.send(16, true, randomBytes(70, 3));
  assert.ok(sent.ok);
  const engine = createEngine(open(pad.dirB, 'w1'));
  const got = engine.receive((sent as { frame: Uint8Array }).frame);
  assert.ok(got.ok);
  const file = readFileSync(join(pad.dirB, 'a2b.pad'));
  assert.ok(isZero(file.subarray(0, (1 + 3) * SLICE_BYTES)));
});

test('REQ-PAD-03 recovery zeroes slices left by a crash', () => {
  const pad = makePad(scratch());
  // Party alice owns copy a, so its receive half is b2a.
  const state: LinkState = { ...freshLinkState(), rx: { ...freshLinkState().rx, next: 10, erased_to: 6 } };
  writeState(pad.dirA, state);
  const before = readFileSync(join(pad.dirA, 'b2a.pad'));
  assert.equal(isZero(before.subarray(6 * SLICE_BYTES, 10 * SLICE_BYTES)), false, 'precondition: slices 6 to 9 are non-zero');
  const storage = open(pad.dirA, 'alice');
  createEngine(storage);
  const after = readFileSync(join(pad.dirA, 'b2a.pad'));
  assert.ok(isZero(after.subarray(6 * SLICE_BYTES, 10 * SLICE_BYTES)));
  assert.equal(storage.readState().rx.erased_to, 10);
  assert.deepEqual(new Uint8Array(after.subarray(10 * SLICE_BYTES)), pad.b2a.subarray(10 * SLICE_BYTES), 'later slices are untouched');
  assert.equal(after.length, before.length);
});

/** Wraps a storage and throws at the nth call of one operation, after it took effect or before it did. */
function crashing(inner: LinkStorage, op: 'writeState' | 'zeroSlices', nth: number, phase: 'before' | 'after'): LinkStorage {
  let seen = 0;
  const wrap = <A extends unknown[], R>(name: typeof op, fn: (...args: A) => R) => (...args: A): R => {
    if (name !== op) return fn(...args);
    seen += 1;
    if (seen === nth && phase === 'before') throw new Error('simulated crash');
    const result = fn(...args);
    if (seen === nth && phase === 'after') throw new Error('simulated crash');
    return result;
  };
  return {
    readMeta: () => inner.readMeta(),
    readState: () => inner.readState(),
    readSlices: (h: Half, f: number, c: number) => inner.readSlices(h, f, c),
    writeState: wrap('writeState', (s: LinkState) => inner.writeState(s)),
    zeroSlices: wrap('zeroSlices', (h: Half, f: number, c: number) => inner.zeroSlices(h, f, c)),
  };
}

test('REQ-PAD-02/03 a crash after the counter write never reuses a slice, and recovery erases what was spent', () => {
  for (const [op, nth, phase] of [
    ['writeState', 1, 'after'], // after S2
    ['zeroSlices', 1, 'before'], // after S4, before the erasure
    ['zeroSlices', 1, 'after'], // after S5
    ['writeState', 2, 'before'], // before the final state write (S6)
  ] as const) {
    const pad: TestPad = makePad(scratch());
    const storage = open(pad.dirA, 'alice');
    const engine = createEngine(crashing(storage, op, nth, phase));
    assert.throws(() => engine.send(16, false, bytesOf('first')), /simulated crash/);
    // Restart over the same files.
    const restarted = open(pad.dirA, 'alice');
    const again = createEngine(restarted);
    const spent = restarted.readState().tx.next;
    assert.equal(spent >= 1, true, `${op} ${nth} ${phase}: the counter was durable`);
    assert.ok(isZero(readFileSync(join(pad.dirA, 'a2b.pad')).subarray(0, spent * SLICE_BYTES)), `${op} ${nth} ${phase}: spent slices are zero`);
    const r = again.send(16, false, bytesOf('second'));
    assert.ok(r.ok && r.counter >= spent, `${op} ${nth} ${phase}: next send is at or above the crashed counter + 1`);
    const parsed = parseFrame((r as { frame: Uint8Array }).frame);
    assert.ok(parsed.ok && parsed.header.counter >= 1);
  }
});

test('REQ-PAD-02 a crash between the temporary write and the rename leaves the old state in force', () => {
  const pad = makePad(scratch());
  const storage = open(pad.dirA, 'alice');
  const engine = createEngine(storage);
  assert.ok(engine.send(16, false, bytesOf('one')).ok);
  // A half-finished writeState: the temporary file exists, the rename never happened.
  const decoy = freshLinkState();
  decoy.tx.next = 40;
  decoy.tx.erased_to = 40;
  writeFileSync(join(pad.dirA, 'state.json.tmp'), stateToJson(decoy).slice(0, 30));
  const restarted = open(pad.dirA, 'alice');
  assert.equal(restarted.readState().tx.next, 1);
  assert.equal(existsSync(join(pad.dirA, 'state.json.tmp')), false);
});
