// The link engine (L-05): send (REQ-LNK-06), receive (REQ-LNK-07), recovery (REQ-LNK-12).
//
// Synchronous, over a synchronous storage port (REQ-LNK-13). State is re-read from storage at the start
// of every operation: the engine holds none, so a fresh engine over the same storage is a restart.
// Slice bytes never appear in a result or an error; in-memory copies are zero-filled before return.
import {
  DIR_A,
  DIR_B,
  MAX_BODY_BYTES,
  REJECT_LIMIT,
  SLICE_BYTES,
  TAG_BYTES,
  TYPE_LINK_ALARM,
  TYPE_LINK_STALE,
} from './constants.ts';
import { encodeFrame, parseFrame, slicesConsumed } from './frame.ts';
import type { FrameHeader } from './frame.ts';
import { fromHex, toHex } from './hex.ts';
import { decodeNoticeBody, encodeNoticeBody } from './notice.ts';
import { poly1305 } from './poly1305.ts';
import { InvalidStateError } from './storage.ts';
import type { LinkStorage } from './storage.ts';
import { tagsEqual } from './tags-equal.ts';
import type { Half, Last, LinkState, PadMeta } from './types.ts';
import { xorBytes } from './xor.ts';

export type SendFailCode = 'LINK_NOT_ACTIVE' | 'BODY_TOO_LARGE' | 'PAD_EXHAUSTED' | 'ERASED_SLICE' | 'INVALID_STATE';

export type SendResult =
  | { ok: true; frame: Uint8Array; counter: number; slices: number }
  | { ok: false; code: SendFailCode };

export type ReceiveResult =
  | { ok: true; body: Uint8Array; type: number; counter: number; sealed: boolean; gap_slices: number }
  | { ok: false; code: 'MALFORMED'; detail: string }
  /** `notice` is the LINK_STALE frame for the caller to deliver to the sender, or null when there is none (REQ-LNK-15). */
  | { ok: false; code: 'STALE_COUNTER'; rx_next: number; notice: Uint8Array | null }
  /** A valid stale notice from the peer, consumed without a fork. `rx_next` is the peer's receive counter it states. */
  | { ok: false; code: 'STALE_NOTICE'; rx_next: number }
  /** `alarm` is the LINK_ALARM frame for the caller to deliver, or null when the send half has no slice left. */
  | { ok: false; code: 'CLONE_DETECTED'; alarm: Uint8Array | null }
  | {
      ok: false;
      code:
        | 'WRONG_DIRECTION'
        | 'OUT_OF_RANGE'
        | 'LINK_NOT_ACTIVE'
        | 'BAD_TAG'
        | 'PEER_ALARM'
        | 'NOTICE_REFUSED'
        | 'ERASED_SLICE'
        | 'INVALID_STATE';
    };

export interface LinkEngine {
  /** `type` is one byte: 0x00 to 0x0f link layer, 0x10 to 0xff application. */
  send(type: number, sealed: boolean, body: Uint8Array): SendResult;
  receive(frame: Uint8Array): ReceiveResult;
}

/** Highest link-layer type byte; application types start above it. */
const MAX_LINK_TYPE = 0x0f;

function allZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) acc |= bytes[i] as number;
  return acc === 0;
}

/** The fork table of REQ-LNK-09. `rxLast` is the receiver's last accepted frame, `prev` the frame's claim. */
export function isFork(rxLast: Last | null, prev: Last | null): boolean {
  if (rxLast === null) return false;
  if (prev === null) return true;
  if (prev.counter > rxLast.counter) return false;
  if (prev.counter < rxLast.counter) return true;
  return !tagsEqual(fromHex(prev.tag), fromHex(rxLast.tag));
}

function roles(meta: PadMeta): { tx: Half; rx: Half; ownDir: number; peerDir: number } {
  return meta.owner === 'a'
    ? { tx: 'a2b', rx: 'b2a', ownDir: DIR_A, peerDir: DIR_B }
    : { tx: 'b2a', rx: 'a2b', ownDir: DIR_B, peerDir: DIR_A };
}

function loadState(storage: LinkStorage): LinkState | null {
  try {
    return storage.readState();
  } catch (e) {
    if (e instanceof InvalidStateError) return null;
    throw e;
  }
}

/** Zeroes what a crash between a counter write and its erasure left behind, then records it. */
function recover(storage: LinkStorage): void {
  const state = loadState(storage);
  if (state === null) return; // operations will report INVALID_STATE
  const { tx, rx } = roles(storage.readMeta());
  if (state.tx.erased_to >= state.tx.next && state.rx.erased_to >= state.rx.next) return;
  if (state.tx.erased_to < state.tx.next) storage.zeroSlices(tx, state.tx.erased_to, state.tx.next - state.tx.erased_to);
  if (state.rx.erased_to < state.rx.next) storage.zeroSlices(rx, state.rx.erased_to, state.rx.next - state.rx.erased_to);
  storage.writeState({
    ...state,
    tx: { ...state.tx, erased_to: Math.max(state.tx.erased_to, state.tx.next) },
    rx: { ...state.rx, erased_to: Math.max(state.rx.erased_to, state.rx.next) },
  });
}

type EmitResult =
  | { ok: true; frame: Uint8Array; counter: number; slices: number }
  | { ok: false; code: 'PAD_EXHAUSTED' }
  /** `state` is the state after S2, for the caller to lock. */
  | { ok: false; code: 'ERASED_SLICE'; state: LinkState };

interface EmitParams {
  type: number;
  sealed: boolean;
  body: Uint8Array;
  /** Status written together with the counter at S2 (used by the alarm path). */
  status?: { status: LinkState['status']; reason: string };
  /** Counter to use instead of `tx.next`; slices from `tx.next` up to it are skipped, spent and zeroed (REQ-LNK-15 alarm). */
  counter?: number;
  /** Stores the frame built here as `rx.notice` for this `rx.next`, in the S6 write (REQ-LNK-15). */
  notice?: { rx_next: number };
}

/** Steps S1 (space check) to S7 of REQ-LNK-06. */
function emit(storage: LinkStorage, meta: PadMeta, state: LinkState, p: EmitParams): EmitResult {
  const { tx, ownDir } = roles(meta);
  const c = p.counter ?? state.tx.next;
  const k = slicesConsumed(p.sealed, p.body.length);
  if (c + k > meta.slicesPerHalf) return { ok: false, code: 'PAD_EXHAUSTED' };

  // S2: the counter is durable before any slice byte is read.
  const spent: LinkState = {
    ...state,
    status: p.status?.status ?? state.status,
    status_reason: p.status?.reason ?? state.status_reason,
    tx: { ...state.tx, next: c + k },
  };
  storage.writeState(spent);

  // S3
  const slices = storage.readSlices(tx, c, k);
  try {
    const key = slices.subarray(0, SLICE_BYTES);
    // REQ-LNK-11: every slice read for use is checked, before anything is built from it.
    for (let i = 0; i < k; i++) {
      if (allZero(slices.subarray(i * SLICE_BYTES, (i + 1) * SLICE_BYTES))) return { ok: false, code: 'ERASED_SLICE', state: spent };
    }

    // S4
    const prev = state.tx.last === null ? null : { counter: state.tx.last.counter, tag: fromHex(state.tx.last.tag) };
    const payload = p.sealed ? xorBytes(p.body, slices.subarray(SLICE_BYTES)) : p.body;
    const header: FrameHeader = {
      sealed: p.sealed,
      type: p.type,
      dir: ownDir,
      linkId: meta.linkId,
      counter: c,
      prev,
      bodyLen: p.body.length,
    };
    const frame = encodeFrame(header, payload);
    frame.set(poly1305(key, frame.subarray(0, frame.length - TAG_BYTES)), frame.length - TAG_BYTES);
    const tag = frame.slice(frame.length - TAG_BYTES);

    // S5, S6. Slices skipped to reach `c` are spent too, and are zeroed with the frame's own.
    storage.zeroSlices(tx, state.tx.next, c + k - state.tx.next);
    storage.writeState({
      ...spent,
      tx: { next: c + k, erased_to: c + k, last: { counter: c, tag: toHex(tag) } },
      rx: p.notice === undefined ? spent.rx : { ...spent.rx, notice: { rx_next: p.notice.rx_next, frame: toHex(frame) } },
    });
    return { ok: true, frame, counter: c, slices: k };
  } finally {
    slices.fill(0); // S7
  }
}

function send(storage: LinkStorage, type: number, sealed: boolean, body: Uint8Array): SendResult {
  const meta = storage.readMeta();
  const state = loadState(storage);
  if (state === null) return { ok: false, code: 'INVALID_STATE' };
  if (state.status !== 'ACTIVE') return { ok: false, code: 'LINK_NOT_ACTIVE' };
  if (body.length > MAX_BODY_BYTES) return { ok: false, code: 'BODY_TOO_LARGE' };
  const out = emit(storage, meta, state, { type, sealed, body });
  if (out.ok) return out;
  if (out.code === 'PAD_EXHAUSTED') return out;
  // REQ-LNK-11: the slice is spent, and the state points into erased territory.
  storage.writeState({ ...out.state, status: 'LOCKED', status_reason: 'ERASED_SLICE' });
  return { ok: false, code: 'ERASED_SLICE' };
}

const describe = (l: Last | null): string => (l === null ? 'none' : `${l.counter}:${l.tag}`);

/** REQ-LNK-09: a fork. Build one alarm with the normal send steps, persist SUSPECT_CLONE, fail. */
function onFork(storage: LinkStorage, meta: PadMeta, state: LinkState, frame: Last, prev: Last | null): ReceiveResult {
  const reason = `FORK rx.last=${describe(state.rx.last)} frame.prev=${describe(prev)} frame=${describe(frame)}`;
  // The status is written together with the alarm's counter (S2), so no crash window leaves it ACTIVE with a slice spent.
  const out = emit(storage, meta, state, {
    type: TYPE_LINK_ALARM,
    sealed: false,
    body: new Uint8Array(0),
    status: { status: 'SUSPECT_CLONE', reason },
  });
  if (out.ok) return { ok: false, code: 'CLONE_DETECTED', alarm: out.frame };
  // ERASED_SLICE: S2 already made the status durable. PAD_EXHAUSTED: nothing was written yet.
  if (out.code === 'PAD_EXHAUSTED') storage.writeState({ ...state, status: 'SUSPECT_CLONE', status_reason: reason });
  return { ok: false, code: 'CLONE_DETECTED', alarm: null };
}

/** REQ-LNK-15, "Issuing": the notice that answers a stale frame, at most one per value of `rx.next`. */
function onStale(storage: LinkStorage, meta: PadMeta, state: LinkState): ReceiveResult {
  const rxNext = state.rx.next;
  const stored = state.rx.notice;
  // 1. A notice stored for this very `rx.next` is sent again byte for byte. Nothing is spent or written.
  if (stored !== null && stored.rx_next === rxNext) {
    return { ok: false, code: 'STALE_COUNTER', rx_next: rxNext, notice: fromHex(stored.frame) };
  }
  // `rx.last` exists whenever `rx.next` is above zero; without it there is nothing to state.
  if (state.rx.last === null) return { ok: false, code: 'STALE_COUNTER', rx_next: rxNext, notice: null };
  // 2. Build a new one with the normal send steps; S6 also stores it. 3. No slice left: no notice.
  const out = emit(storage, meta, state, {
    type: TYPE_LINK_STALE,
    sealed: false,
    body: encodeNoticeBody(rxNext, state.rx.last),
    notice: { rx_next: rxNext },
  });
  if (out.ok) return { ok: false, code: 'STALE_COUNTER', rx_next: rxNext, notice: out.frame };
  if (out.code === 'PAD_EXHAUSTED') return { ok: false, code: 'STALE_COUNTER', rx_next: rxNext, notice: null };
  // REQ-LNK-11: the slice is spent, and the state points into erased territory.
  storage.writeState({ ...out.state, status: 'LOCKED', status_reason: 'ERASED_SLICE' });
  return { ok: false, code: 'ERASED_SLICE' };
}

/**
 * REQ-LNK-15, "Accepting": a validly tagged LINK_STALE frame that passed the chain check, judged against
 * this side's own last sent frame. `oldNext` is `rx.next` before the frame.
 */
function onNotice(storage: LinkStorage, meta: PadMeta, state: LinkState, h: FrameHeader, body: Uint8Array, accepted: Last): ReceiveResult {
  const { rx } = roles(meta);
  const oldNext = state.rx.next;
  const k = slicesConsumed(h.sealed, h.bodyLen);
  const notice = h.sealed ? null : decodeNoticeBody(body);
  const txLast = state.tx.last;
  const fork =
    notice !== null &&
    (txLast === null ||
      (notice.rx_next > txLast.counter && (notice.last.counter !== txLast.counter || !tagsEqual(fromHex(notice.last.tag), fromHex(txLast.tag)))));
  if (fork && notice !== null) {
    const reason = `FORK_NOTICE notice.rx_next=${notice.rx_next} notice.last=${describe(notice.last)} tx.last=${describe(txLast)} frame=${describe(accepted)}`;
    // The alarm's counter is the larger of tx.next and the notice's rx_next: both the holder and the peer stop.
    const counter = Math.max(state.tx.next, notice.rx_next);
    const out = emit(storage, meta, state, {
      type: TYPE_LINK_ALARM,
      sealed: false,
      body: new Uint8Array(0),
      status: { status: 'SUSPECT_CLONE', reason },
      counter,
    });
    if (out.ok) return { ok: false, code: 'CLONE_DETECTED', alarm: out.frame };
    if (out.code === 'PAD_EXHAUSTED') storage.writeState({ ...state, status: 'SUSPECT_CLONE', status_reason: reason });
    return { ok: false, code: 'CLONE_DETECTED', alarm: null };
  }
  // Not a fork, or a body that is not a notice: the frame is consumed (R7, R8) and the link stays ACTIVE.
  storage.writeState({
    ...state,
    rx: { ...state.rx, next: h.counter + k, last: accepted, erased_to: oldNext, after_notice: true },
  });
  storage.zeroSlices(rx, oldNext, h.counter + k - oldNext);
  if (notice === null) return { ok: false, code: 'MALFORMED', detail: 'stale notice body is not 24 bytes' };
  return { ok: false, code: 'STALE_NOTICE', rx_next: notice.rx_next };
}

function receive(storage: LinkStorage, frame: Uint8Array): ReceiveResult {
  // R1: structural checks. No pad access, no state change.
  const meta = storage.readMeta();
  const parsed = parseFrame(frame);
  if (!parsed.ok) return parsed;
  const h = parsed.header;
  if (h.linkId !== meta.linkId) return { ok: false, code: 'MALFORMED', detail: 'link id does not match' };
  const { rx, peerDir } = roles(meta);
  if (h.dir !== peerDir) return { ok: false, code: 'WRONG_DIRECTION' };
  const k = slicesConsumed(h.sealed, h.bodyLen);
  if (h.counter + k > meta.slicesPerHalf) return { ok: false, code: 'OUT_OF_RANGE' };

  const state = loadState(storage);
  if (state === null) return { ok: false, code: 'INVALID_STATE' };
  // R2, R3
  if (state.status !== 'ACTIVE') return { ok: false, code: 'LINK_NOT_ACTIVE' };
  const oldNext = state.rx.next;
  if (h.type === TYPE_LINK_STALE && h.counter >= oldNext && state.rx.after_notice) return { ok: false, code: 'NOTICE_REFUSED' };
  if (h.counter < oldNext) return onStale(storage, meta, state);

  // R4
  const keySlice = storage.readSlices(rx, h.counter, 1);
  try {
    if (allZero(keySlice)) {
      storage.writeState({ ...state, status: 'LOCKED', status_reason: 'ERASED_SLICE' });
      return { ok: false, code: 'ERASED_SLICE' };
    }
    const expected = poly1305(keySlice, frame.subarray(0, frame.length - TAG_BYTES));
    if (!tagsEqual(expected, parsed.tag)) {
      const rejects = state.rx.rejects + 1;
      const locked = rejects >= REJECT_LIMIT;
      storage.writeState({
        ...state,
        status: locked ? 'LOCKED' : state.status,
        status_reason: locked ? 'REJECT_LIMIT' : state.status_reason,
        rx: { ...state.rx, rejects },
      });
      return { ok: false, code: 'BAD_TAG' };
    }
  } finally {
    keySlice.fill(0);
  }

  // R5
  const accepted: Last = { counter: h.counter, tag: toHex(parsed.tag) };
  const prev: Last | null = h.prev === null ? null : { counter: h.prev.counter, tag: toHex(h.prev.tag) };
  if (isFork(state.rx.last, prev)) return onFork(storage, meta, state, accepted, prev);

  // R6
  if (h.type === TYPE_LINK_ALARM) {
    storage.writeState({
      ...state,
      status: 'SUSPECT_CLONE',
      status_reason: 'PEER_ALARM',
      rx: { ...state.rx, next: h.counter + 1, last: accepted, erased_to: oldNext },
    });
    storage.zeroSlices(rx, oldNext, h.counter + 1 - oldNext);
    return { ok: false, code: 'PEER_ALARM' };
  }

  // R6a
  if (h.type === TYPE_LINK_STALE) return onNotice(storage, meta, state, h, parsed.body, accepted);

  // R7: one atomic write, before the body is released.
  const afterR7: LinkState = {
    ...state,
    rx: { ...state.rx, next: h.counter + k, last: accepted, erased_to: oldNext, after_notice: false },
  };
  storage.writeState(afterR7);

  // R8
  let body = parsed.body;
  if (h.sealed && k > 1) {
    const pad = storage.readSlices(rx, h.counter + 1, k - 1);
    try {
      // REQ-LNK-11: a zero body slice would hand ciphertext back as plaintext.
      for (let i = 0; i < k - 1; i++) {
        if (allZero(pad.subarray(i * SLICE_BYTES, (i + 1) * SLICE_BYTES))) {
          storage.zeroSlices(rx, oldNext, h.counter + k - oldNext);
          storage.writeState({
            ...afterR7,
            status: 'LOCKED',
            status_reason: 'ERASED_SLICE',
            rx: { ...afterR7.rx, erased_to: h.counter + k },
          });
          return { ok: false, code: 'ERASED_SLICE' };
        }
      }
      body = xorBytes(parsed.body, pad);
    } finally {
      pad.fill(0);
    }
  }
  storage.zeroSlices(rx, oldNext, h.counter + k - oldNext);

  // R9
  return { ok: true, body, type: h.type, counter: h.counter, sealed: h.sealed, gap_slices: h.counter - oldNext };
}

/** Creates an engine over `storage`. Recovery (REQ-LNK-12) runs before it returns. */
export function createEngine(storage: LinkStorage): LinkEngine {
  recover(storage);
  // REQ-LNK-12: a storage call that throws is a crash. The exception propagates, and recovery runs before the next operation.
  let needsRecovery = false;
  const guarded = <T>(operation: () => T): T => {
    try {
      if (needsRecovery) recover(storage);
      needsRecovery = false;
      return operation();
    } catch (e) {
      needsRecovery = true;
      throw e;
    }
  };
  return {
    send: (type, sealed, body) => {
      // Argument errors are not storage failures: refuse them before the guard.
      if (!Number.isInteger(type) || type < 0 || type > 255) throw new RangeError('type must be one byte');
      if (type <= MAX_LINK_TYPE) throw new RangeError('types 0x00 to 0x0f are reserved for the link layer');
      return guarded(() => send(storage, type, sealed, body));
    },
    receive: (frame) => guarded(() => receive(storage, frame)),
  };
}
