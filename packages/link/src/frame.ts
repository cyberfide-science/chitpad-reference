// Frame encoding and strict parsing (REQ-LNK-03). Touches no pad byte.
import {
  FLAG_HAS_PREV,
  FLAG_SEALED,
  FLAGS_RESERVED_MASK,
  FRAME_MAGIC,
  HEADER_FIXED_BYTES,
  HEADER_PREFIX_BYTES,
  MAX_BODY_BYTES,
  MAX_COUNTER,
  MAX_LINK_ID_BYTES,
  SLICE_BYTES,
  TAG_BYTES,
} from './constants.ts';

export interface PrevRef {
  counter: number;
  tag: Uint8Array;
}

export interface FrameHeader {
  sealed: boolean;
  /** 0x00 to 0x0f link layer, 0x10 to 0xff application. */
  type: number;
  /** 0 = sent by party a, 1 = sent by party b. The parser does not restrict the byte; the engine does. */
  dir: number;
  linkId: string;
  /** Index of the slice that keys the tag. */
  counter: number;
  /** The sender's previous frame on this half, or null (HAS_PREV clear). */
  prev: PrevRef | null;
  bodyLen: number;
}

export type ParseResult =
  | { ok: true; header: FrameHeader; body: Uint8Array; tag: Uint8Array }
  | { ok: false; code: 'MALFORMED'; detail: string };

/** Slices a frame consumes: 1 unsealed; 1 + ceil(body_len / 32) sealed (REQ-LNK-04). */
export function slicesConsumed(sealed: boolean, bodyLen: number): number {
  return sealed ? 1 + Math.ceil(bodyLen / SLICE_BYTES) : 1;
}

/** Characters a-z 0-9 . - */
function isLinkIdChar(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x2d;
}

function readU32(view: DataView, at: number): number {
  return view.getUint32(at, false);
}

/** Total frame length for a header with `linkIdLen` link id bytes and `bodyLen` body bytes. */
export function frameLength(linkIdLen: number, bodyLen: number): number {
  return HEADER_FIXED_BYTES + linkIdLen + bodyLen + TAG_BYTES;
}

/**
 * Encodes header || body || tag. The tag defaults to 16 zero bytes, so that the engine can encode, then
 * compute the tag over `frame.subarray(0, frame.length - 16)`, then write it in place.
 * Throws RangeError on a header that REQ-LNK-03 would call malformed.
 */
export function encodeFrame(header: FrameHeader, body: Uint8Array, tag?: Uint8Array): Uint8Array {
  const n = header.linkId.length;
  if (n < 1 || n > MAX_LINK_ID_BYTES) throw new RangeError('link id length');
  for (let i = 0; i < n; i++) if (!isLinkIdChar(header.linkId.charCodeAt(i))) throw new RangeError('link id character');
  if (body.length !== header.bodyLen) throw new RangeError('body length differs from header');
  if (header.bodyLen > MAX_BODY_BYTES) throw new RangeError('body too large');
  if (!Number.isInteger(header.type) || header.type < 0 || header.type > 255) throw new RangeError('type');
  if (!Number.isInteger(header.dir) || header.dir < 0 || header.dir > 255) throw new RangeError('dir');
  if (!Number.isInteger(header.counter) || header.counter < 0 || header.counter > MAX_COUNTER) throw new RangeError('counter');
  if (header.prev !== null) {
    if (!Number.isInteger(header.prev.counter) || header.prev.counter < 0 || header.prev.counter >= header.counter) {
      throw new RangeError('prev counter must be below counter');
    }
    if (header.prev.tag.length !== TAG_BYTES) throw new RangeError('prev tag length');
  }
  if (tag !== undefined && tag.length !== TAG_BYTES) throw new RangeError('tag length');

  const out = new Uint8Array(frameLength(n, header.bodyLen));
  const view = new DataView(out.buffer);
  out.set(FRAME_MAGIC, 0);
  out[4] = (header.sealed ? FLAG_SEALED : 0) | (header.prev !== null ? FLAG_HAS_PREV : 0);
  out[5] = header.type;
  out[6] = header.dir;
  out[7] = n;
  for (let i = 0; i < n; i++) out[HEADER_PREFIX_BYTES + i] = header.linkId.charCodeAt(i);
  view.setUint32(8 + n, header.counter, false);
  if (header.prev !== null) {
    view.setUint32(12 + n, header.prev.counter, false);
    out.set(header.prev.tag, 16 + n);
  }
  view.setUint32(32 + n, header.bodyLen, false);
  out.set(body, HEADER_FIXED_BYTES + n);
  if (tag !== undefined) out.set(tag, HEADER_FIXED_BYTES + n + header.bodyLen);
  return out;
}

function malformed(detail: string): ParseResult {
  return { ok: false, code: 'MALFORMED', detail };
}

/** Strict parse of a whole frame. No pad access. */
export function parseFrame(frame: Uint8Array): ParseResult {
  if (frame.length < HEADER_PREFIX_BYTES) return malformed('shorter than the fixed prefix');
  for (let i = 0; i < FRAME_MAGIC.length; i++) if (frame[i] !== FRAME_MAGIC[i]) return malformed('magic');
  const flags = frame[4] as number;
  if ((flags & FLAGS_RESERVED_MASK) !== 0) return malformed('reserved flag bit set');
  const sealed = (flags & FLAG_SEALED) !== 0;
  const hasPrev = (flags & FLAG_HAS_PREV) !== 0;
  const n = frame[7] as number;
  if (n < 1 || n > MAX_LINK_ID_BYTES) return malformed('link id length');
  if (frame.length < frameLength(n, 0)) return malformed('shorter than the header and tag');
  let linkId = '';
  for (let i = 0; i < n; i++) {
    const c = frame[HEADER_PREFIX_BYTES + i] as number;
    if (!isLinkIdChar(c)) return malformed('link id character');
    linkId += String.fromCharCode(c);
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const counter = readU32(view, 8 + n);
  const prevCounter = readU32(view, 12 + n);
  const prevTag = frame.subarray(16 + n, 32 + n);
  const bodyLen = readU32(view, 32 + n);
  if (!hasPrev) {
    let any = prevCounter;
    for (let i = 0; i < TAG_BYTES; i++) any |= prevTag[i] as number;
    if (any !== 0) return malformed('prev fields set without HAS_PREV');
  } else if (prevCounter >= counter) {
    return malformed('prev_counter not below counter');
  }
  if (bodyLen > MAX_BODY_BYTES) return malformed('body_len over the limit');
  if (frame.length !== frameLength(n, bodyLen)) return malformed('length does not match body_len');
  return {
    ok: true,
    header: {
      sealed,
      type: frame[5] as number,
      dir: frame[6] as number,
      linkId,
      counter,
      prev: hasPrev ? { counter: prevCounter, tag: prevTag.slice() } : null,
      bodyLen,
    },
    body: frame.slice(HEADER_FIXED_BYTES + n, HEADER_FIXED_BYTES + n + bodyLen),
    tag: frame.slice(frame.length - TAG_BYTES),
  };
}

/** Parses the header without touching any pad byte; same checks as parseFrame. */
export function peekHeader(frame: Uint8Array): { ok: true; header: FrameHeader } | { ok: false; code: 'MALFORMED'; detail: string } {
  const r = parseFrame(frame);
  return r.ok ? { ok: true, header: r.header } : r;
}
