// The body of a stale notice (REQ-LNK-15): rx_next (4 bytes) || last_counter (4) || last_tag (16), big-endian.
import { NOTICE_BODY_BYTES, TAG_BYTES } from './constants.ts';
import { fromHex, toHex } from './hex.ts';
import type { Last } from './types.ts';

export interface NoticeBody {
  rx_next: number;
  last: Last;
}

export function encodeNoticeBody(rxNext: number, last: Last): Uint8Array {
  const out = new Uint8Array(NOTICE_BODY_BYTES);
  const view = new DataView(out.buffer);
  view.setUint32(0, rxNext, false);
  view.setUint32(4, last.counter, false);
  out.set(fromHex(last.tag), 8);
  return out;
}

/** Null when the body is not exactly 24 bytes. */
export function decodeNoticeBody(body: Uint8Array): NoticeBody | null {
  if (body.length !== NOTICE_BODY_BYTES) return null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  return {
    rx_next: view.getUint32(0, false),
    last: { counter: view.getUint32(4, false), tag: toHex(body.subarray(8, 8 + TAG_BYTES)) },
  };
}
