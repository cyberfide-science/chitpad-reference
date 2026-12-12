// One-time Poly1305 (REQ-LNK-01, RFC 8439 section 2.5), in plain numbers.
//
// The 130-bit accumulator and the clamped key `r` are held as ten 13-bit limbs in JavaScript numbers (B = 2^13 = 8192).
// No BigInt. No branch or array index in this source depends on key bytes, message bytes or intermediate values:
// loop counts and indices depend only on the message length. Division by 2^13 is Math.floor on an exact quotient.
//
// This describes the source. The compiled code is not constant-time: JavaScript gives no such guarantee, and V8 was
// reported (review of 2026-12-08) to compile a carry in this file into a guarded 32-bit multiply that deoptimises
// once, on the first carry of 2^31 or more, a one-off slowdown that depends on key and message. It was not shown
// observable across the HTTP API (R-08, as amended).
//
// Bounds (CANON-0043), worst case, each recomputed from the line before and checked by interval arithmetic over the
// source's own steps:
//   r:  r is clamped (top 4 bits of bytes 3, 7, 11, 15 and low 2 bits of bytes 4, 8, 12 cleared): r < 2^124. Largest
//       value of each limb of r, limb 0 first, is 8191, 8191, 7939, 8191, 255, 8190, 8191, 8065, 8191, 127. The stored
//       coefficient 5 * r is therefore at most 5 * 8191 = 40955 < 2^16. Every bound below is evaluated with these ten
//       maxima, not with the looser "every limb at most 8191", which would give larger numbers than the ones stated.
//   h:  after a block step every limb of h is at most 8191, except limb 1, which carries the overflow of limb 0 and
//       is at most 8269. Limb 0 is at most 8191 + 5c, where c is the carry out of limb 9 and c <= 127,044, so limb 0
//       <= 643,411; the carry into limb 1 is at most 78, so limb 1 <= 8191 + 78 = 8269.
//   h + block, before the product: limb 1 <= 8269 + 8191 = 16,460 (the bound CANON-0043 gives); limbs 0 and 2..8
//       <= 8191 + 8191 = 16,382; limb 9 <= 8191 + 2047 + 2048 = 12,286 (a 16-byte block has 11 bits in limb 9, and
//       the 2^128 bit adds 2^11). So every limb of h is below 2^14 = 16,384 except limb 1, which can reach 16,460.
//   product: one product h[i] * coefficient is at most 16,460 * 40,955 = 674,119,300 < 2^30 = 1,073,741,824.
//   sum: ten products give d[k] <= 10 * 674,119,300 = 6,741,193,000 < 2^33. Evaluating the step with every limb at
//       its bound gives a largest d[k] of 4,663,202,212.
//   carry chain: v = d[k] + c with c <= 127,044 stays below 2^33, so c = floor(v / 8192) is exact, and
//       c <= 6,741,193,000 / 8192 + 1 < 2^20.
//   Everything is a non-negative integer far below 2^53, so every add, multiply and floor above is exact.
//   Reproduce: iterate "limb 1 after the step = 8191 + floor((8191 + 5c) / 8192)", with c from the chain above,
//       starting from limb 1 = 8191; it settles at 8269 on the second pass (limb 1 after add = 16,460, c = 127,044).
import { TAG_BYTES } from './constants.ts';

const LIMBS = 10;
const BASE = 8192; // 2^13
const BLOCK = 16;

/** Splits a 16-byte little-endian block (held in an 18-byte buffer whose last two bytes are zero) into 13-bit limbs. */
function limbOf(buf: Uint8Array, i: number): number {
  const bit = 13 * i;
  const j = bit >> 3;
  const v = (buf[j] as number) | ((buf[j + 1] as number) << 8) | ((buf[j + 2] as number) << 16);
  return (v >> (bit & 7)) & 0x1fff;
}

/** One carry pass over all ten limbs; the carry out of bit 130 re-enters at limb 0 times 5 (2^130 = 5 mod p). */
function carryAll(h: Float64Array): void {
  let c = 0;
  for (let k = 0; k < LIMBS; k++) {
    const v = (h[k] as number) + c;
    c = Math.floor(v / BASE);
    h[k] = v - c * BASE;
  }
  h[0] = (h[0] as number) + c * 5;
}

/** Returns the 16-byte tag of `message` under the 32-byte one-time `key`. */
export function poly1305(key: Uint8Array, message: Uint8Array): Uint8Array {
  if (key.length !== 32) throw new RangeError('poly1305 key must be 32 bytes');

  // r: first 16 key bytes, clamped, as limbs. ext[m] holds r[m-10] for m >= 10 and 5*r[m] below,
  // so that the coefficient of h[i] in output limb k is ext[k - i + 10].
  const rb = new Uint8Array(BLOCK + 2);
  rb.set(key.subarray(0, BLOCK));
  rb[3] = (rb[3] as number) & 15;
  rb[7] = (rb[7] as number) & 15;
  rb[11] = (rb[11] as number) & 15;
  rb[15] = (rb[15] as number) & 15;
  rb[4] = (rb[4] as number) & 252;
  rb[8] = (rb[8] as number) & 252;
  rb[12] = (rb[12] as number) & 252;
  const ext = new Float64Array(2 * LIMBS);
  for (let i = 0; i < LIMBS; i++) {
    const r = limbOf(rb, i);
    ext[i] = 5 * r;
    ext[i + LIMBS] = r;
  }

  const h = new Float64Array(LIMBS);
  const d = new Float64Array(LIMBS);
  const block = new Uint8Array(BLOCK + 2);

  for (let off = 0; off < message.length; off += BLOCK) {
    const take = Math.min(BLOCK, message.length - off);
    block.fill(0);
    block.set(message.subarray(off, off + take));
    if (take < BLOCK) block[take] = 1; // a short final block carries its own 1 byte and no high bit
    for (let i = 0; i < LIMBS; i++) h[i] = (h[i] as number) + limbOf(block, i);
    if (take === BLOCK) h[9] = (h[9] as number) + (1 << 11); // the 2^128 bit of a full block

    for (let k = 0; k < LIMBS; k++) {
      let sum = 0;
      for (let i = 0; i < LIMBS; i++) sum += (h[i] as number) * (ext[k - i + LIMBS] as number);
      d[k] = sum;
    }
    let c = 0;
    for (let k = 0; k < LIMBS; k++) {
      const v = (d[k] as number) + c;
      c = Math.floor(v / BASE);
      h[k] = v - c * BASE;
    }
    h[0] = (h[0] as number) + c * 5;
    c = Math.floor((h[0] as number) / BASE);
    h[0] = (h[0] as number) - c * BASE;
    h[1] = (h[1] as number) + c;
  }

  // Canonical form: a fixed number of full carry passes, then h mod p by selecting h or h + 5 - 2^130.
  for (let pass = 0; pass < 4; pass++) carryAll(h);
  const g = new Float64Array(LIMBS);
  let carry = 5;
  for (let k = 0; k < LIMBS; k++) {
    const v = (h[k] as number) + carry;
    carry = Math.floor(v / BASE);
    g[k] = v - carry * BASE;
  }
  // carry is 1 exactly when h + 5 >= 2^130, that is when h >= p; then g is h - p.
  const hh = new Float64Array(LIMBS + 1);
  for (let k = 0; k < LIMBS; k++) hh[k] = (h[k] as number) * (1 - carry) + (g[k] as number) * carry;

  // Low 128 bits, little-endian, plus s modulo 2^128.
  const tag = new Uint8Array(TAG_BYTES);
  let acc = 0;
  for (let n = 0; n < TAG_BYTES; n++) {
    const bit = 8 * n;
    const l = Math.floor(bit / 13);
    const v = (hh[l] as number) + (hh[l + 1] as number) * BASE;
    const byte = (v >> (bit % 13)) & 255;
    const t = byte + (key[16 + n] as number) + acc;
    tag[n] = t & 255;
    acc = t >> 8;
  }

  rb.fill(0);
  ext.fill(0);
  h.fill(0);
  d.fill(0);
  g.fill(0);
  hh.fill(0);
  block.fill(0);
  return tag;
}
