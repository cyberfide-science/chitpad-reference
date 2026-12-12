// Shared test helpers (not core). Seeded generators only: tests must be reproducible.
import assert from 'node:assert/strict';
import { createEngine, SLICE_BYTES } from '../src/index.ts';
import { MemoryStorage } from './memory-storage.ts';
import type { Half, LinkEngine, PadMeta } from '../src/index.ts';

/** mulberry32: small seeded generator for test data. Not for anything secret. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomBytes(len: number, seed: number): Uint8Array {
  const next = rng(seed);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(next() * 256);
  return out;
}

/** A pad with `slices` slices per half; no slice is all zero. */
export function randomPad(slices: number, seed: number): { a2b: Uint8Array; b2a: Uint8Array } {
  const make = (s: number) => {
    const bytes = randomBytes(slices * SLICE_BYTES, s);
    for (let i = 0; i < slices; i++) bytes[i * SLICE_BYTES] = (bytes[i * SLICE_BYTES] ?? 0) | 1;
    return bytes;
  };
  return { a2b: make(seed * 2 + 1), b2a: make(seed * 2 + 2) };
}

export const LINK_ID = 'alice.bob.1';

export function metaFor(owner: 'a' | 'b', slices: number): PadMeta {
  return { linkId: LINK_ID, a: 'alice', b: 'bob', owner, slicesPerHalf: slices };
}

export interface Link {
  slices: number;
  sa: MemoryStorage;
  sb: MemoryStorage;
  a: LinkEngine;
  b: LinkEngine;
}

/** Two parties holding two copies of one pad. */
export function newLink(opts: { slices?: number; seed?: number } = {}): Link {
  const slices = opts.slices ?? 64;
  const pad = randomPad(slices, opts.seed ?? 1);
  const sa = new MemoryStorage({ meta: metaFor('a', slices), a2b: pad.a2b, b2a: pad.b2a });
  const sb = new MemoryStorage({ meta: metaFor('b', slices), a2b: pad.a2b, b2a: pad.b2a });
  return { slices, sa, sb, a: createEngine(sa), b: createEngine(sb) };
}

/** Narrows a result to its success arm, failing the test with the code otherwise. */
export function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  assert.equal(r.ok, true, `expected ok, got ${JSON.stringify(r, (_k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : v))}`);
  return r as Extract<T, { ok: true }>;
}

export function failCode(r: { ok: boolean; code?: string }): string | undefined {
  assert.equal(r.ok, false, 'expected a failure');
  return r.code;
}

export function body(len: number, seed = 7): Uint8Array {
  return randomBytes(len, seed);
}

export function isZero(bytes: Uint8Array): boolean {
  return bytes.every((b) => b === 0);
}

export function sliceRange(storage: MemoryStorage, half: Half, from: number, count: number): Uint8Array {
  return storage.peekHalf(half).slice(from * SLICE_BYTES, (from + count) * SLICE_BYTES);
}
