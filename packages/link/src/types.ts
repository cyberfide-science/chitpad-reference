// Shared types of the link layer. State field names match the file form of REQ-PAD-02.

/** `a2b`: frames sent by party a. `b2a`: frames sent by party b. */
export type Half = 'a2b' | 'b2a';
export type Party = 'a' | 'b';
export type LinkStatus = 'ACTIVE' | 'SUSPECT_CLONE' | 'LOCKED';

/** Immutable pad metadata (REQ-LNK-13 readMeta). */
export interface PadMeta {
  linkId: string;
  a: string;
  b: string;
  owner: Party;
  slicesPerHalf: number;
}

/** Counter and tag (32 lowercase hex characters) of a frame. */
export interface Last {
  counter: number;
  tag: string;
}

export interface TxState {
  next: number;
  erased_to: number;
  last: Last | null;
}

/** A stale notice built for a given `rx.next`: the whole frame in hex (REQ-LNK-15). */
export interface StoredNotice {
  rx_next: number;
  frame: string;
}

export interface RxState {
  next: number;
  erased_to: number;
  last: Last | null;
  rejects: number;
  /** The stale notice last built for this half, or null. */
  notice: StoredNotice | null;
  /** True when the last frame accepted on this half was a LINK_STALE. */
  after_notice: boolean;
}

/** Mutable link state (link-layer.md "Link state"; file form in REQ-PAD-02, minus its `format` field). */
export interface LinkState {
  status: LinkStatus;
  status_reason: string | null;
  tx: TxState;
  rx: RxState;
}

export function freshLinkState(): LinkState {
  return {
    status: 'ACTIVE',
    status_reason: null,
    tx: { next: 0, erased_to: 0, last: null },
    rx: { next: 0, erased_to: 0, last: null, rejects: 0, notice: null, after_notice: false },
  };
}
