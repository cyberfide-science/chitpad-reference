// The pad manager's endpoint file and the capability pad's file names (REQ-PAD-10, D-SLC-06).
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fromHex, tagsEqual } from '@chitpad/link';

export const CAPABILITY_PAD_FILE = 'capability.pad';
export const CAPABILITY_STATE_FILE = 'capability.json';
export const ENDPOINT_FILE = 'endpoint.json';
export const ENDPOINT_FORMAT = 'chitpad-endpoint/1';
export const CAPABILITY_FORMAT = 'chitpad-capability/1';
/** Request header that carries the call token, and response header that carries the reply token. */
export const CALL_HEADER = 'x-chitpad-call';
export const REPLY_HEADER = 'x-chitpad-reply';
/** A start slice is 32 bytes: 16 for the call token, 16 for the reply token. */
export const START_SLICE_BYTES = 32;
export const TOKEN_BYTES = 16;

const PARTY = /^[a-z][a-z0-9-]{0,19}$/;
const TOKEN = /^[0-9a-f]{32}$/;

export interface Endpoint {
  readonly party: string;
  readonly host: '127.0.0.1';
  readonly port: number;
  /** 32 lowercase hex characters. */
  readonly call: string;
  /** 32 lowercase hex characters. */
  readonly reply: string;
}

/**
 * True when `dir` is not writable by group or others (D-SLC-07, REQ-PAD-09). Always true where the platform has no
 * such bits (Windows). False when the directory cannot be examined.
 */
export function isDirectoryPrivate(dir: string): boolean {
  if (process.platform === 'win32') return true;
  try {
    return (statSync(dir).mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/**
 * Reads and validates `<dataDir>/endpoint.json`. Returns null when the file is missing or invalid
 * in any way; callers treat that as `PADMGR_UNAVAILABLE`. On POSIX the file is also invalid when it has any group
 * or other permission bit, or when its directory is writable by group or others: whoever can write there can point
 * callers at an impostor (D-SLC-07).
 */
export function readEndpoint(dataDir: string): Endpoint | null {
  let json: unknown;
  try {
    const file = join(dataDir, ENDPOINT_FILE);
    if (process.platform !== 'win32' && ((statSync(file).mode & 0o077) !== 0 || !isDirectoryPrivate(dataDir))) return null;
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (keys !== 'call,format,host,party,port,reply') return null;
  const { format, party, host, port, call, reply } = o;
  if (format !== ENDPOINT_FORMAT || host !== '127.0.0.1') return null;
  if (typeof party !== 'string' || !PARTY.test(party)) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof call !== 'string' || !TOKEN.test(call) || typeof reply !== 'string' || !TOKEN.test(reply)) return null;
  return { party, host, port, call, reply };
}

/**
 * Constant-time comparison of two tokens given as hexadecimal text. A value that is not 32 hex
 * characters (either case) is never equal. The tokens are 16 bytes, compared like tags.
 */
export function tokensEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = typeof a === 'string' ? a.toLowerCase() : '';
  const y = typeof b === 'string' ? b.toLowerCase() : '';
  const okX = TOKEN.test(x);
  const okY = TOKEN.test(y);
  // Compare something of the right shape even when an input is malformed, then fold the shapes in.
  const equal = tagsEqual(fromHex(okX ? x : '0'.repeat(32)), fromHex(okY ? y : '0'.repeat(32)));
  return equal && okX && okY;
}
