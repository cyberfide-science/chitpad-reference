// The pad manager's capability pad and endpoint file (REQ-PAD-10, D-SLC-06).
//
// Two secret 16-byte values per start are drawn from a provisioned pad, `capability.pad`, in the data directory. The
// slice that gives them is marked used in `capability.json` before it is read, and is zeroed before the manager listens.
// This file generates no randomness: the only caller of the operating system generator remains the placeholder source.
import { closeSync, fsyncSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { toHex } from '@chitpad/link';
import {
  CAPABILITY_FORMAT,
  CAPABILITY_PAD_FILE,
  CAPABILITY_STATE_FILE,
  ENDPOINT_FILE,
  ENDPOINT_FORMAT,
  isDirectoryPrivate,
  START_SLICE_BYTES,
  TOKEN_BYTES,
  writeFileDurable,
} from '@chitpad/local';

export type CapabilityClass = 'PLACEHOLDER_COMPUTATIONAL' | 'OPERATOR_ASSERTED_PHYSICAL';

/** The manager has no usable capability pad (exit code 4 in the CLI). The message names the defect, never a byte. */
export class CapabilityError extends Error {
  readonly code = 'NO_CAPABILITY';
  constructor(message: string) {
    super(message);
    this.name = 'CapabilityError';
  }
}

export interface StartTokens {
  /** 32 lowercase hex characters: what a caller must send. */
  call: string;
  /** 32 lowercase hex characters: what an answer must carry. */
  reply: string;
  entropyClass: CapabilityClass;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Writes `text` to `path` with the durable-write helper (mode 0600). */
function writeAtomic(path: string, text: string): void {
  writeFileDurable(path, new TextEncoder().encode(text));
}

interface CapabilityState {
  startsTotal: number;
  next: number;
  entropyClass: CapabilityClass;
  json: Record<string, unknown>;
}

/** REQ-PAD-09 (POSIX): the capability files carry no group or other bit, and no one else can write the directory. */
function requirePrivate(dataDir: string): void {
  if (process.platform === 'win32') return;
  if (!isDirectoryPrivate(dataDir)) throw new CapabilityError('the data directory is writable by group or others');
  for (const name of [CAPABILITY_PAD_FILE, CAPABILITY_STATE_FILE]) {
    try {
      if ((statSync(join(dataDir, name)).mode & 0o077) !== 0) throw new CapabilityError(`${name} is accessible to group or others`);
    } catch (e) {
      if (e instanceof CapabilityError) throw e;
      // A missing file is reported by the checks that follow.
    }
  }
}

function readState(dataDir: string): CapabilityState {
  requirePrivate(dataDir);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(join(dataDir, CAPABILITY_STATE_FILE), 'utf8'));
  } catch {
    throw new CapabilityError(`${CAPABILITY_STATE_FILE} is missing or is not valid JSON`);
  }
  if (!isObject(json) || json['format'] !== CAPABILITY_FORMAT) throw new CapabilityError(`${CAPABILITY_STATE_FILE} has a wrong format`);
  const { starts_total: startsTotal, next, entropy } = json;
  if (typeof startsTotal !== 'number' || !Number.isInteger(startsTotal) || startsTotal < 1 || startsTotal > 65_536) {
    throw new CapabilityError(`${CAPABILITY_STATE_FILE} starts_total is out of range`);
  }
  if (typeof next !== 'number' || !Number.isInteger(next) || next < 0 || next > startsTotal) {
    throw new CapabilityError(`${CAPABILITY_STATE_FILE} next is out of range`);
  }
  const cls = isObject(entropy) ? entropy['class'] : undefined;
  if (cls !== 'PLACEHOLDER_COMPUTATIONAL' && cls !== 'OPERATOR_ASSERTED_PHYSICAL') {
    throw new CapabilityError(`${CAPABILITY_STATE_FILE} entropy class is missing or unknown`);
  }
  return { startsTotal, next, entropyClass: cls, json };
}

/**
 * REQ-PAD-10, "At start" steps 1 to 4: checks the capability pad, persists `next + 1`, reads start slice `next`, zeroes it.
 * Throws CapabilityError when there is no usable start slice. A crash in between wastes one slice and never reuses one.
 */
export function takeStartTokens(dataDir: string): StartTokens {
  const state = readState(dataDir);
  const padPath = join(dataDir, CAPABILITY_PAD_FILE);
  let size = -1;
  try {
    size = statSync(padPath).size;
  } catch {
    size = -1;
  }
  if (size !== state.startsTotal * START_SLICE_BYTES) throw new CapabilityError(`${CAPABILITY_PAD_FILE} is missing or has the wrong size`);
  if (state.next >= state.startsTotal) throw new CapabilityError('the capability pad has no start slice left');

  // Persist first, read second: the slice is spent whether or not this start completes.
  writeAtomic(join(dataDir, CAPABILITY_STATE_FILE), `${JSON.stringify({ ...state.json, next: state.next + 1 }, null, 2)}\n`);

  const slice = new Uint8Array(START_SLICE_BYTES);
  const fd = openSync(padPath, 'r+');
  try {
    let got = 0;
    while (got < slice.length) {
      const n = readSync(fd, slice, got, slice.length - got, state.next * START_SLICE_BYTES + got);
      if (n === 0) throw new CapabilityError(`${CAPABILITY_PAD_FILE} is shorter than expected`);
      got += n;
    }
    let any = 0;
    for (const b of slice) any |= b;
    if (any === 0) throw new CapabilityError('the capability pad slice is all zero: the state was rolled back or the file is damaged');
    const tokens: StartTokens = {
      call: toHex(slice.subarray(0, TOKEN_BYTES)),
      reply: toHex(slice.subarray(TOKEN_BYTES, START_SLICE_BYTES)),
      entropyClass: state.entropyClass,
    };
    // Overwrite the slice with zeros, durably, before anything is served.
    const zeros = new Uint8Array(START_SLICE_BYTES);
    writeSync(fd, zeros, 0, zeros.length, state.next * START_SLICE_BYTES);
    fsyncSync(fd);
    return tokens;
  } finally {
    slice.fill(0);
    closeSync(fd);
  }
}

/** Writes `endpoint.json` atomically with mode 0600 (REQ-PAD-10, step 5). */
export function writeEndpoint(dataDir: string, party: string, port: number, tokens: StartTokens): void {
  const body = { format: ENDPOINT_FORMAT, party, host: '127.0.0.1', port, call: tokens.call, reply: tokens.reply };
  writeAtomic(join(dataDir, ENDPOINT_FILE), `${JSON.stringify(body, null, 2)}\n`);
}

/** Removes `endpoint.json`, if there is one. */
export function removeEndpoint(dataDir: string): void {
  try {
    unlinkSync(join(dataDir, ENDPOINT_FILE));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}
