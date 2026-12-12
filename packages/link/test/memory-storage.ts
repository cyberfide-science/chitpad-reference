// In-memory storage port with fault injection, for tests (build step B1). Same contract as REQ-LNK-13.
import { SLICE_BYTES } from '../src/constants.ts';
import { InvalidStateError } from '../src/storage.ts';
import type { LinkStorage } from '../src/storage.ts';
import { freshLinkState } from '../src/types.ts';
import type { Half, LinkState, PadMeta } from '../src/types.ts';

export type FaultOp = 'readMeta' | 'readState' | 'writeState' | 'readSlices' | 'zeroSlices';
/** `before`: the call fails without taking effect. `after`: it takes effect, then the call fails. */
export type FaultPhase = 'before' | 'after';

/** Thrown by an armed fault: the simulated crash. */
export class InjectedCrash extends Error {
  readonly op: FaultOp;
  readonly phase: FaultPhase;
  constructor(op: FaultOp, phase: FaultPhase) {
    super(`injected crash ${phase} ${op}`);
    this.name = 'InjectedCrash';
    this.op = op;
    this.phase = phase;
  }
}

/** One storage call, in order. `state` is a copy of what a writeState wrote. */
export interface CallRecord {
  op: FaultOp;
  half?: Half;
  from?: number;
  count?: number;
  state?: LinkState;
}

export interface MemoryStorageInit {
  meta: PadMeta;
  a2b: Uint8Array;
  b2a: Uint8Array;
  state?: LinkState;
}

const copyState = (s: LinkState): LinkState => structuredClone(s);

export class MemoryStorage implements LinkStorage {
  /** Every call made through the port, in order. Tests may clear it with `log.length = 0`. */
  readonly log: CallRecord[] = [];
  private readonly meta: PadMeta;
  private readonly halves: Record<Half, Uint8Array>;
  private state: LinkState | null;
  private fault: { op: FaultOp; phase: FaultPhase; nth: number; seen: number } | null = null;

  constructor(init: MemoryStorageInit) {
    this.meta = { ...init.meta };
    this.halves = { a2b: init.a2b.slice(), b2a: init.b2a.slice() };
    this.state = copyState(init.state ?? freshLinkState());
  }

  // ---- the port ----

  readMeta(): PadMeta {
    return this.run({ op: 'readMeta' }, () => ({ ...this.meta }));
  }

  readState(): LinkState {
    return this.run({ op: 'readState' }, () => {
      if (this.state === null) throw new InvalidStateError();
      return copyState(this.state);
    });
  }

  writeState(state: LinkState): void {
    this.run({ op: 'writeState', state: copyState(state) }, () => {
      this.state = copyState(state);
    });
  }

  readSlices(half: Half, from: number, count: number): Uint8Array {
    return this.run({ op: 'readSlices', half, from, count }, () => this.halves[half].slice(from * SLICE_BYTES, (from + count) * SLICE_BYTES));
  }

  zeroSlices(half: Half, from: number, count: number): void {
    this.run({ op: 'zeroSlices', half, from, count }, () => {
      this.halves[half].fill(0, from * SLICE_BYTES, (from + count) * SLICE_BYTES);
    });
  }

  // ---- fault injection ----

  /** Arms one fault: the `nth` call (1-based, counted from now) of `op` fails at `phase`. It fires once. */
  failAt(op: FaultOp, phase: FaultPhase, nth = 1): void {
    this.fault = { op, phase, nth, seen: 0 };
  }

  clearFault(): void {
    this.fault = null;
  }

  // ---- test backdoors (not part of the port; they are not logged) ----

  peekState(): LinkState {
    if (this.state === null) throw new InvalidStateError();
    return copyState(this.state);
  }

  setState(state: LinkState): void {
    this.state = copyState(state);
  }

  /** Makes readState throw INVALID_STATE from now on. */
  breakState(): void {
    this.state = null;
  }

  /** A copy of a whole half. */
  peekHalf(half: Half): Uint8Array {
    return this.halves[half].slice();
  }

  zeroDirect(half: Half, from: number, count: number): void {
    this.halves[half].fill(0, from * SLICE_BYTES, (from + count) * SLICE_BYTES);
  }

  /** A byte-for-byte copy of this pad directory: halves, state and metadata. Logs and faults are not copied. */
  clonePad(): MemoryStorage {
    const init: MemoryStorageInit = { meta: this.meta, a2b: this.halves.a2b, b2a: this.halves.b2a };
    if (this.state !== null) init.state = this.state;
    const copy = new MemoryStorage(init);
    if (this.state === null) copy.state = null;
    return copy;
  }

  private run<T>(record: CallRecord, effect: () => T): T {
    this.log.push(record);
    const armed = this.fault !== null && this.fault.op === record.op;
    if (armed && this.fault) {
      this.fault.seen += 1;
      if (this.fault.seen === this.fault.nth && this.fault.phase === 'before') {
        this.fault = null;
        throw new InjectedCrash(record.op, 'before');
      }
    }
    const result = effect();
    if (armed && this.fault && this.fault.seen === this.fault.nth && this.fault.phase === 'after') {
      this.fault = null;
      throw new InjectedCrash(record.op, 'after');
    }
    return result;
  }
}
