// The storage port (REQ-LNK-13). Every operation is synchronous.
import type { Half, LinkState, PadMeta } from './types.ts';

/** Thrown by `readState` when state is missing or unreadable. The engine turns it into the INVALID_STATE result. */
export class InvalidStateError extends Error {
  readonly code = 'INVALID_STATE';
  constructor(message = 'link state is missing or unreadable') {
    super(message);
    this.name = 'InvalidStateError';
  }
}

export interface LinkStorage {
  /** Immutable pad metadata. */
  readMeta(): PadMeta;
  /** The mutable state. Throws InvalidStateError if missing or unreadable. Never returns defaults. */
  readState(): LinkState;
  /** Replaces the state atomically and durably before returning. */
  writeState(state: LinkState): void;
  /** A fresh buffer of `count * 32` bytes. */
  readSlices(half: Half, from: number, count: number): Uint8Array;
  /** Overwrites with zeros, durably before returning. */
  zeroSlices(half: Half, from: number, count: number): void;
}
