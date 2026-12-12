// File implementation of the link engine's storage port (REQ-LNK-13) over one pad directory (REQ-PAD-01 to REQ-PAD-03).
// Synchronous on purpose: the step order of REQ-LNK-06 and REQ-LNK-07 cannot interleave (pad-manager.md, Technical Constraints).
// Pad bytes live only in buffers created with Buffer.alloc or new Uint8Array; no output of this file carries them (REQ-PAD-07).
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { InvalidStateError, SLICE_BYTES } from '@chitpad/link';
import { writeFileDurable } from '@chitpad/local';
import type { Half, Last, LinkState, LinkStatus, LinkStorage, PadMeta, Party, StoredNotice } from '@chitpad/link';

export const PAD_JSON = 'pad.json';
export const STATE_JSON = 'state.json';
export const STATE_TMP = 'state.json.tmp';
/** The old temporary name and the durable-write helper's `state.json.tmp-<pid>`. */
const STATE_TMP_PATTERN = /^state\.json\.tmp(-[0-9]+)?$/;
export const PAD_LOCK = 'lock';
const HALF_FILE: Record<Half, string> = { a2b: 'a2b.pad', b2a: 'b2a.pad' };
const STATE_FORMAT = 'chitpad-state/1';
const PAD_FORMAT = 'chitpad-pad/1';
const PARTY_ID = /^[a-z][a-z0-9-]{0,19}$/;
const MAX_SLICES = 4_294_967_295;
/** Largest single write when zeroing, so a big range does not allocate a big buffer. */
const ZERO_CHUNK_BYTES = 1_048_576;

export type EntropyClass = 'PLACEHOLDER_COMPUTATIONAL' | 'OPERATOR_ASSERTED_PHYSICAL';

/** Thrown for a pad directory that does not meet REQ-PAD-01. The message names the defect, never a pad byte. */
export class InvalidPadError extends Error {
  readonly code = 'INVALID_PAD';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPadError';
  }
}

export interface PadInfo {
  meta: PadMeta;
  /** The party at the other end of the link. */
  peer: string;
  entropyClass: EntropyClass;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

/** Parses and validates pad.json (REQ-PAD-01). */
function parsePadJson(dir: string, party: string): PadInfo {
  const path = join(dir, PAD_JSON);
  if (!existsSync(path)) throw new InvalidPadError('pad.json is missing');
  let json: unknown;
  try {
    json = readJsonFile(path);
  } catch {
    throw new InvalidPadError('pad.json is not valid JSON');
  }
  if (!isObject(json)) throw new InvalidPadError('pad.json is not an object');
  if (json['format'] !== PAD_FORMAT) throw new InvalidPadError('pad.json has a wrong format');
  const { link_id: linkId, a, b, owner, slice_bytes: sliceBytes, slices_per_half: slices, created_at: createdAt, entropy } = json;
  if (typeof a !== 'string' || !PARTY_ID.test(a)) throw new InvalidPadError('pad.json party a is not a valid party id');
  if (typeof b !== 'string' || !PARTY_ID.test(b)) throw new InvalidPadError('pad.json party b is not a valid party id');
  if (typeof linkId !== 'string') throw new InvalidPadError('pad.json link_id is missing');
  const m = /^[a-z][a-z0-9-]{0,19}\.[a-z][a-z0-9-]{0,19}\.([0-9]{1,4})$/.exec(linkId);
  const epoch = m === null ? 0 : Number(m[1]);
  if (m === null || linkId !== `${a}.${b}.${epoch}` || epoch < 1 || epoch > 9999 || String(epoch) !== (m[1] ?? '')) {
    throw new InvalidPadError('pad.json link_id is not a.b.epoch of its own a and b');
  }
  if (owner !== 'a' && owner !== 'b') throw new InvalidPadError('pad.json owner is not "a" or "b"');
  if (sliceBytes !== SLICE_BYTES) throw new InvalidPadError('pad.json slice_bytes is not 32');
  if (typeof slices !== 'number' || !Number.isInteger(slices) || slices < 1 || slices > MAX_SLICES) {
    throw new InvalidPadError('pad.json slices_per_half is out of range');
  }
  if (typeof createdAt !== 'string') throw new InvalidPadError('pad.json created_at is missing');
  if (!isObject(entropy)) throw new InvalidPadError('pad.json is missing the entropy field');
  const cls = entropy['class'];
  if (cls !== 'PLACEHOLDER_COMPUTATIONAL' && cls !== 'OPERATOR_ASSERTED_PHYSICAL') {
    throw new InvalidPadError('pad.json entropy class is unknown');
  }
  const sources = entropy['sources'];
  if (!Array.isArray(sources) || sources.length < 1 || !sources.every((s) => isObject(s) && typeof s['kind'] === 'string' && typeof s['class'] === 'string')) {
    throw new InvalidPadError('pad.json entropy sources are malformed');
  }
  const ownParty = owner === 'a' ? a : b;
  if (ownParty !== party) throw new InvalidPadError('pad.json owner does not match this manager\'s party');
  return {
    meta: { linkId, a, b, owner: owner as Party, slicesPerHalf: slices },
    peer: owner === 'a' ? b : a,
    entropyClass: cls,
  };
}

/** Validates the immutable parts of a pad directory against REQ-PAD-01 and returns its metadata. Reads no pad byte. */
export function inspectPadDir(dir: string, party: string, opts: { requireState: boolean }): PadInfo {
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new InvalidPadError('pad_dir is not a directory');
  const info = parsePadJson(dir, party);
  const want = info.meta.slicesPerHalf * SLICE_BYTES;
  for (const half of ['a2b', 'b2a'] as const) {
    const file = join(dir, HALF_FILE[half]);
    let size = -1;
    try {
      size = statSync(file).size;
    } catch {
      size = -1;
    }
    if (size !== want) throw new InvalidPadError(`${HALF_FILE[half]} is missing or has the wrong size`);
    // REQ-PAD-09: on POSIX a pad file with any group or other permission bit is refused. Windows has no such bits.
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {
      throw new InvalidPadError(`${HALF_FILE[half]} is readable or writable by group or others`);
    }
  }
  if (opts.requireState && !existsSync(join(dir, STATE_JSON))) throw new InvalidPadError('state.json is missing');
  return info;
}

function parseLast(v: unknown, slices: number): Last | null {
  if (v === null) return null;
  if (!isObject(v)) throw new InvalidStateError('last is malformed');
  const { counter, tag } = v;
  if (!isCount(counter) || counter > slices) throw new InvalidStateError('last counter is out of range');
  if (typeof tag !== 'string' || !/^[0-9a-f]{32}$/.test(tag)) throw new InvalidStateError('last tag is malformed');
  return { counter, tag };
}

/** `rx.notice`: null, or the rx_next it was built for and the whole frame in hex (REQ-PAD-02, REQ-LNK-15). */
function parseNotice(v: unknown, slices: number): StoredNotice | null {
  if (v === null) return null;
  if (!isObject(v)) throw new InvalidStateError('rx.notice is malformed');
  const { rx_next: rxNext, frame } = v;
  if (!isCount(rxNext) || rxNext > slices) throw new InvalidStateError('rx.notice.rx_next is out of range');
  if (typeof frame !== 'string' || frame.length === 0 || frame.length % 2 !== 0 || !/^[0-9a-f]+$/.test(frame)) {
    throw new InvalidStateError('rx.notice.frame is not hex');
  }
  return { rx_next: rxNext, frame };
}

/** Validates every field of a state file's content (REQ-PAD-02). Throws InvalidStateError. */
export function parseState(json: unknown, slices: number): LinkState {
  if (!isObject(json)) throw new InvalidStateError('state is not an object');
  if (json['format'] !== STATE_FORMAT) throw new InvalidStateError('state has a wrong format');
  const status = json['status'];
  if (status !== 'ACTIVE' && status !== 'SUSPECT_CLONE' && status !== 'LOCKED') throw new InvalidStateError('state status is unknown');
  const reason = json['status_reason'];
  if (reason !== null && typeof reason !== 'string') throw new InvalidStateError('state status_reason is malformed');
  const tx = json['tx'];
  const rx = json['rx'];
  if (!isObject(tx) || !isObject(rx)) throw new InvalidStateError('state tx or rx is missing');
  const counters = [tx['next'], tx['erased_to'], rx['next'], rx['erased_to'], rx['rejects']];
  if (!counters.every(isCount)) throw new InvalidStateError('a counter is negative or not an integer');
  const [txNext, txErased, rxNext, rxErased, rejects] = counters as number[] as [number, number, number, number, number];
  if (txNext > slices || rxNext > slices) throw new InvalidStateError('a counter is above slices_per_half');
  if (txErased > txNext || rxErased > rxNext) throw new InvalidStateError('erased_to is above next');
  const afterNotice = rx['after_notice'];
  if (typeof afterNotice !== 'boolean') throw new InvalidStateError('rx.after_notice is missing or not a boolean');
  const notice = parseNotice(rx['notice'], slices);
  return {
    status: status as LinkStatus,
    status_reason: reason,
    tx: { next: txNext, erased_to: txErased, last: parseLast(tx['last'], slices) },
    rx: { next: rxNext, erased_to: rxErased, last: parseLast(rx['last'], slices), rejects, notice, after_notice: afterNotice },
  };
}

export function stateToJson(state: LinkState): string {
  return `${JSON.stringify({ format: STATE_FORMAT, ...state }, null, 2)}\n`;
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** A pad directory used in place as a LinkStorage. Create it only after `inspectPadDir` accepted the directory. */
export class FileStorage implements LinkStorage {
  readonly dir: string;
  readonly info: PadInfo;

  constructor(dir: string, info: PadInfo) {
    this.dir = dir;
    this.info = info;
    // A leftover temporary file, of the old name or of any process id, is never read (REQ-PAD-02, E-am3).
    for (const name of readdirSync(dir)) if (STATE_TMP_PATTERN.test(name)) removeIfPresent(join(dir, name));
  }

  readMeta(): PadMeta {
    return { ...this.info.meta };
  }

  readState(): LinkState {
    let json: unknown;
    try {
      json = readJsonFile(join(this.dir, STATE_JSON));
    } catch {
      throw new InvalidStateError('state.json is missing or is not valid JSON');
    }
    return parseState(json, this.info.meta.slicesPerHalf);
  }

  writeState(state: LinkState): void {
    writeFileDurable(join(this.dir, STATE_JSON), new TextEncoder().encode(stateToJson(state)));
  }

  readSlices(half: Half, from: number, count: number): Uint8Array {
    this.checkRange(from, count);
    const out = Buffer.alloc(count * SLICE_BYTES);
    const fd = openSync(join(this.dir, HALF_FILE[half]), 'r');
    try {
      let done = 0;
      while (done < out.length) {
        const n = readSync(fd, out, done, out.length - done, from * SLICE_BYTES + done);
        if (n === 0) {
          out.fill(0);
          throw new Error('pad file is shorter than expected');
        }
        done += n;
      }
    } finally {
      closeSync(fd);
    }
    return out;
  }

  zeroSlices(half: Half, from: number, count: number): void {
    this.checkRange(from, count);
    const total = count * SLICE_BYTES;
    const zeros = Buffer.alloc(Math.min(total, ZERO_CHUNK_BYTES));
    const fd = openSync(join(this.dir, HALF_FILE[half]), 'r+');
    try {
      let done = 0;
      while (done < total) {
        const n = Math.min(zeros.length, total - done);
        let off = 0;
        while (off < n) off += writeSync(fd, zeros, off, n - off, from * SLICE_BYTES + done + off);
        done += n;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private checkRange(from: number, count: number): void {
    if (!isCount(from) || !isCount(count) || from + count > this.info.meta.slicesPerHalf) throw new RangeError('slice range is outside the half');
  }
}
