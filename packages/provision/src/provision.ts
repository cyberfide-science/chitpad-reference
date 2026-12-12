// The provisioning run (L-08, REQ-PRV-01, REQ-PRV-03, REQ-PRV-04): XOR the sources, write two identical pad directories,
// read both back and compare, and on any failure delete what was created.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { freshLinkState, SLICE_BYTES, xorBytes } from '@chitpad/link';
import { CAPABILITY_PAD_FILE, CAPABILITY_STATE_FILE, START_SLICE_BYTES } from '@chitpad/local';
import { EXIT, ProvisionError } from './sources/types.ts';
import type { EntropyClass, EntropySource } from './sources/types.ts';
import { assertDistinctFiles, padClass } from './sources/index.ts';

export const CHUNK_BYTES = 1_048_576;
export const MAX_SLICES = 4_294_967_295;
const PARTY_ID = /^[a-z][a-z0-9-]{0,19}$/;
const PAD_FILES = ['a2b.pad', 'b2a.pad'] as const;
const OUTPUT_FILES = ['pad.json', 'state.json', ...PAD_FILES];
/** REQ-PAD-09: every file a chitpad program creates is 0600, every directory 0700 (no effect on Windows). */
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
export const MAX_STARTS = 65_536;

export interface ProvisionOptions {
  a: string;
  b: string;
  epoch: number;
  slices: number;
  outA: string;
  outB: string;
  sources: EntropySource[];
}

/** Test hook: called after each copy is completely written and before the read-back. */
export interface ProvisionHooks {
  afterCopyWritten?: (dir: string, copy: 'a' | 'b') => void;
}

export interface ProvisionSummary {
  linkId: string;
  slicesPerHalf: number;
  bytesPerCopy: number;
  sources: Array<{ kind: string; class: EntropyClass }>;
  entropyClass: EntropyClass;
}

/** Validates the numeric and name options. Throws ProvisionError(USAGE). */
export function validateOptions(o: Pick<ProvisionOptions, 'a' | 'b' | 'epoch' | 'slices'>): void {
  if (!PARTY_ID.test(o.a) || !PARTY_ID.test(o.b)) throw new ProvisionError(EXIT.USAGE, 'party ids must match ^[a-z][a-z0-9-]{0,19}$');
  if (!Number.isInteger(o.epoch) || o.epoch < 1 || o.epoch > 9999) throw new ProvisionError(EXIT.USAGE, '--epoch must be an integer 1 to 9999');
  if (!Number.isInteger(o.slices) || o.slices < 1 || o.slices > MAX_SLICES) {
    throw new ProvisionError(EXIT.USAGE, '--slices must be an integer 1 to 4294967295');
  }
}

const normal = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** REQ-PRV-04: two different locations, each absent or an empty directory, neither inside the other. */
function checkOutputs(outA: string, outB: string): void {
  const a = resolve(outA);
  const b = resolve(outB);
  const refuse = (why: string): never => {
    throw new ProvisionError(EXIT.OUTPUT, why);
  };
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : p);
  const ra = normal(real(a));
  const rb = normal(real(b));
  if (ra === rb) refuse('--out-a and --out-b name the same directory');
  if (ra.startsWith(rb + sep) || rb.startsWith(ra + sep)) refuse('one output directory is inside the other');
  for (const [flag, dir] of [['--out-a', a], ['--out-b', b]] as const) {
    if (!existsSync(dir)) continue;
    if (!statSync(dir).isDirectory()) refuse(`${flag} exists and is not a directory`);
    if (readdirSync(dir).length > 0) refuse(`${flag} is not empty`);
  }
}

function writeAll(fd: number, data: Uint8Array, position: number): void {
  let off = 0;
  while (off < data.length) off += writeSync(fd, data, off, data.length - off, position + off);
}

function writeDurable(path: string, text: string): void {
  const fd = openSync(path, 'w', FILE_MODE);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeOutputs(dirs: string[]): void {
  for (const dir of dirs) {
    for (const name of OUTPUT_FILES) {
      try {
        unlinkSync(join(dir, name));
      } catch {
        // Not created, or already gone.
      }
    }
  }
}

/** Reads `n` bytes at `position` into a fresh buffer. */
function readAt(fd: number, n: number, position: number): Uint8Array {
  const out = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    const r = readSync(fd, out, got, n - got, position + got);
    if (r === 0) throw new ProvisionError(EXIT.VERIFY, 'a written pad file is shorter than expected');
    got += r;
  }
  return out;
}

function sameBytes(x: Uint8Array, y: Uint8Array): boolean {
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] as number) ^ (y[i] as number);
  return diff === 0;
}

/** REQ-PRV-04: re-reads both copies of both halves from disk and compares them byte for byte. */
function verifyCopies(dirA: string, dirB: string, halfBytes: number): void {
  for (const name of PAD_FILES) {
    const fa = openSync(join(dirA, name), 'r');
    const fb = openSync(join(dirB, name), 'r');
    try {
      if (statSync(join(dirA, name)).size !== halfBytes || statSync(join(dirB, name)).size !== halfBytes) {
        throw new ProvisionError(EXIT.VERIFY, `${name} has the wrong size after writing`);
      }
      for (let off = 0; off < halfBytes; off += CHUNK_BYTES) {
        const n = Math.min(CHUNK_BYTES, halfBytes - off);
        const x = readAt(fa, n, off);
        const y = readAt(fb, n, off);
        const equal = sameBytes(x, y);
        x.fill(0);
        y.fill(0);
        if (!equal) throw new ProvisionError(EXIT.VERIFY, `the two copies of ${name} differ after writing`);
      }
    } finally {
      closeSync(fa);
      closeSync(fb);
    }
  }
}

function allZeroBlock(bytes: Uint8Array, at: number): boolean {
  let acc = 0;
  const end = Math.min(at + SLICE_BYTES, bytes.length);
  for (let i = at; i < end; i++) acc |= bytes[i] as number;
  return acc === 0;
}

/**
 * Reads `len` bytes from every source and XORs them (REQ-PRV-01). Refuses, with exit code 3, a chunk that two sources
 * delivered identically (a copy of a source under another name cancels itself) and an XOR output with an all-zero
 * 32-byte block (D-SLC-05). Every intermediate buffer is zero-filled.
 */
function mixChunk(sources: readonly EntropySource[], len: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  try {
    for (const source of sources) {
      const chunk = source.read(len);
      chunks.push(chunk);
      if (chunk.length !== len) throw new ProvisionError(EXIT.SOURCE, `source ${source.kind} returned the wrong number of bytes`);
    }
    for (let i = 0; i < chunks.length; i++) {
      for (let j = i + 1; j < chunks.length; j++) {
        if (sameBytes(chunks[i] as Uint8Array, chunks[j] as Uint8Array)) {
          throw new ProvisionError(EXIT.SOURCE, 'two sources returned identical bytes: one is a copy of the other');
        }
      }
    }
    let acc: Uint8Array = (chunks[0] as Uint8Array).slice();
    for (let i = 1; i < chunks.length; i++) {
      const mixed = xorBytes(acc, chunks[i] as Uint8Array);
      acc.fill(0);
      acc = mixed;
    }
    for (let at = 0; at < len; at += SLICE_BYTES) {
      if (allZeroBlock(acc, at)) {
        acc.fill(0);
        throw new ProvisionError(EXIT.SOURCE, 'the combined entropy holds an all-zero block');
      }
    }
    return acc;
  } finally {
    for (const c of chunks) c.fill(0);
  }
}

/** Writes, finishes and verifies the pad. Pushes every directory it touched onto `created`. */
function build(opts: ProvisionOptions, hooks: ProvisionHooks, created: string[]): ProvisionSummary {
  validateOptions(opts);
  if (opts.sources.length === 0) throw new ProvisionError(EXIT.USAGE, '--source is required: there is no default entropy source');
  assertDistinctFiles(opts.sources);
  checkOutputs(opts.outA, opts.outB);
  const dirA = resolve(opts.outA);
  const dirB = resolve(opts.outB);
  const halfBytes = opts.slices * SLICE_BYTES;
  const total = 2 * halfBytes;
  const linkId = `${opts.a}.${opts.b}.${opts.epoch}`;
  const cls = padClass(opts.sources);
  const sourceInfo = opts.sources.map((s) => ({ kind: s.kind, class: s.class }));

  for (const dir of [dirA, dirB]) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    created.push(dir);
  }
  const fds: Array<{ a: number; b: number }> = [];
  try {
    for (const name of PAD_FILES) fds.push({ a: openSync(join(dirA, name), 'wx', FILE_MODE), b: openSync(join(dirB, name), 'wx', FILE_MODE) });
    for (let off = 0; off < total; off += CHUNK_BYTES) {
      const len = Math.min(CHUNK_BYTES, total - off);
      const acc = mixChunk(opts.sources, len);
      try {
        // A chunk may straddle the boundary between the two halves.
        const inFirst = Math.max(0, Math.min(len, halfBytes - off));
        if (inFirst > 0) {
          const part = acc.subarray(0, inFirst);
          writeAll(fds[0]?.a as number, part, off);
          writeAll(fds[0]?.b as number, part, off);
        }
        if (inFirst < len) {
          const part = acc.subarray(inFirst);
          const at = off + inFirst - halfBytes;
          writeAll(fds[1]?.a as number, part, at);
          writeAll(fds[1]?.b as number, part, at);
        }
      } finally {
        acc.fill(0);
      }
    }
    for (const pair of fds) {
      fsyncSync(pair.a);
      fsyncSync(pair.b);
    }
  } finally {
    for (const pair of fds) {
      closeSync(pair.a);
      closeSync(pair.b);
    }
  }

  const state = { format: 'chitpad-state/1', ...freshLinkState() };
  const createdAt = `${new Date().toISOString().slice(0, 19)}Z`;
  const copies = [
    { dir: dirA, owner: 'a' as const, tag: 'a' as const },
    { dir: dirB, owner: 'b' as const, tag: 'b' as const },
  ];
  for (const { dir, owner, tag } of copies) {
    const padJson = {
      format: 'chitpad-pad/1',
      link_id: linkId,
      a: opts.a,
      b: opts.b,
      owner,
      slice_bytes: SLICE_BYTES,
      slices_per_half: opts.slices,
      created_at: createdAt,
      entropy: { class: cls, sources: sourceInfo },
    };
    writeDurable(join(dir, 'pad.json'), `${JSON.stringify(padJson, null, 2)}\n`);
    writeDurable(join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
    hooks.afterCopyWritten?.(dir, tag);
  }

  verifyCopies(dirA, dirB, halfBytes);
  return { linkId, slicesPerHalf: opts.slices, bytesPerCopy: 2 * halfBytes, sources: sourceInfo, entropyClass: cls };
}

/**
 * Creates the two pad copies. Closes every source when it returns or throws, and deletes the output files on any failure.
 * Throws ProvisionError carrying the exit code: 2 usage, 3 source failure, 4 verification, 5 unsafe output.
 */
export function provision(opts: ProvisionOptions, hooks: ProvisionHooks = {}): ProvisionSummary {
  const created: string[] = [];
  let summary: ProvisionSummary | null = null;
  let failure: unknown = null;
  try {
    summary = build(opts, hooks, created);
  } catch (e) {
    failure = e;
  }
  let closeFailed = false;
  for (const source of opts.sources) {
    try {
      source.close();
    } catch {
      closeFailed = true;
    }
  }
  if (failure === null && closeFailed) failure = new ProvisionError(EXIT.SOURCE, 'a file source could not be overwritten with zeros');
  if (failure !== null || summary === null) {
    removeOutputs(created);
    throw failure;
  }
  return summary;
}

// ---- REQ-PRV-05: the capability pad ----

export interface CapabilityOptions {
  party: string;
  starts: number;
  out: string;
  sources: EntropySource[];
}

/** Test hook: called after both capability files are written and before the read-back. */
export interface CapabilityHooks {
  afterWritten?: (dir: string) => void;
}

export interface CapabilitySummary {
  party: string;
  startsTotal: number;
  bytes: number;
  sources: Array<{ kind: string; class: EntropyClass }>;
  entropyClass: EntropyClass;
}

function buildCapability(opts: CapabilityOptions, hooks: CapabilityHooks, created: string[]): CapabilitySummary {
  if (!PARTY_ID.test(opts.party)) throw new ProvisionError(EXIT.USAGE, 'party id must match ^[a-z][a-z0-9-]{0,19}$');
  if (!Number.isInteger(opts.starts) || opts.starts < 1 || opts.starts > MAX_STARTS) {
    throw new ProvisionError(EXIT.USAGE, `--starts must be an integer 1 to ${MAX_STARTS}`);
  }
  if (opts.sources.length === 0) throw new ProvisionError(EXIT.USAGE, '--source is required: there is no default entropy source');
  assertDistinctFiles(opts.sources);
  const dir = resolve(opts.out);
  const padPath = join(dir, CAPABILITY_PAD_FILE);
  const jsonPath = join(dir, CAPABILITY_STATE_FILE);
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new ProvisionError(EXIT.OUTPUT, '--out exists and is not a directory');
  if (existsSync(padPath) || existsSync(jsonPath)) {
    throw new ProvisionError(EXIT.OUTPUT, '--out already holds a capability pad: it is never overwritten');
  }
  const total = opts.starts * START_SLICE_BYTES;
  const cls = padClass(opts.sources);
  const sourceInfo = opts.sources.map((s) => ({ kind: s.kind, class: s.class }));

  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const pad = new Uint8Array(total);
  try {
    const fd = openSync(padPath, 'wx', FILE_MODE);
    created.push(padPath);
    try {
      for (let off = 0; off < total; off += CHUNK_BYTES) {
        const chunk = mixChunk(opts.sources, Math.min(CHUNK_BYTES, total - off));
        pad.set(chunk, off);
        chunk.fill(0);
        writeAll(fd, pad.subarray(off, off + chunk.length), off);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    created.push(jsonPath);
    const json = {
      format: 'chitpad-capability/1',
      starts_total: opts.starts,
      next: 0,
      entropy: { class: cls, sources: sourceInfo },
    };
    writeDurable(jsonPath, `${JSON.stringify(json, null, 2)}\n`);
    hooks.afterWritten?.(dir);

    // Read back what is on disk and compare it with what was computed.
    const fd2 = openSync(padPath, 'r');
    try {
      if (statSync(padPath).size !== total) throw new ProvisionError(EXIT.VERIFY, `${CAPABILITY_PAD_FILE} has the wrong size after writing`);
      const back = readAt(fd2, total, 0);
      const equal = sameBytes(back, pad);
      back.fill(0);
      if (!equal) throw new ProvisionError(EXIT.VERIFY, `${CAPABILITY_PAD_FILE} differs from what was computed after writing`);
    } finally {
      closeSync(fd2);
    }
  } finally {
    pad.fill(0);
  }
  return { party: opts.party, startsTotal: opts.starts, bytes: total, sources: sourceInfo, entropyClass: cls };
}

/**
 * Creates the capability pad of one pad manager (REQ-PRV-05). One copy; never overwrites. Closes every source when it
 * returns or throws and deletes the files it created on any failure. Exit codes as `provision`.
 */
export function provisionCapability(opts: CapabilityOptions, hooks: CapabilityHooks = {}): CapabilitySummary {
  const created: string[] = [];
  let summary: CapabilitySummary | null = null;
  let failure: unknown = null;
  try {
    summary = buildCapability(opts, hooks, created);
  } catch (e) {
    failure = e;
  }
  let closeFailed = false;
  for (const source of opts.sources) {
    try {
      source.close();
    } catch {
      closeFailed = true;
    }
  }
  if (failure === null && closeFailed) failure = new ProvisionError(EXIT.SOURCE, 'a file source could not be overwritten with zeros');
  if (failure !== null || summary === null) {
    for (const path of created) {
      try {
        unlinkSync(path);
      } catch {
        // Not created, or already gone.
      }
    }
    throw failure;
  }
  return summary;
}
