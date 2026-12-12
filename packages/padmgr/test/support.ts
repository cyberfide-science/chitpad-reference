// Shared test helpers (not core). Seeded generators only: tests must be reproducible.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { createEngine, freshLinkState, SLICE_BYTES } from '@chitpad/link';
import { MemoryStorage } from '../../link/test/memory-storage.ts';
import { FETCH_BAD_PORTS } from '../../link/test/ports.ts';
import type { LinkEngine, LinkState } from '@chitpad/link';
import { PadManager, stateToJson } from '../src/index.ts';

const cleanups: string[] = [];
const managers: PadManager[] = [];
after(async () => {
  // A failed test must not leave a listening server behind.
  for (const mgr of managers) await mgr.close();
  for (const dir of cleanups) rmSync(dir, { recursive: true, force: true });
});

/** A fresh scratch directory, removed when the test file ends. */
export function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-padmgr-'));
  cleanups.push(dir);
  return dir;
}

/** mulberry32: small seeded generator for test data. Not for anything secret. */
function rng(seed: number): () => number {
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

/** Pad bytes with no all-zero slice. */
function padHalf(slices: number, seed: number): Uint8Array {
  const bytes = randomBytes(slices * SLICE_BYTES, seed);
  for (let i = 0; i < slices; i++) bytes[i * SLICE_BYTES] = (bytes[i * SLICE_BYTES] ?? 0) | 1;
  return bytes;
}

export interface TestPad {
  linkId: string;
  slices: number;
  dirA: string;
  dirB: string;
  a2b: Uint8Array;
  b2a: Uint8Array;
}

export interface PadOptions {
  slices?: number;
  seed?: number;
  a?: string;
  b?: string;
  epoch?: number;
  entropyClass?: 'PLACEHOLDER_COMPUTATIONAL' | 'OPERATOR_ASSERTED_PHYSICAL';
}

export function padJson(o: { linkId: string; a: string; b: string; owner: 'a' | 'b'; slices: number; cls: string }): Record<string, unknown> {
  return {
    format: 'chitpad-pad/1',
    link_id: o.linkId,
    a: o.a,
    b: o.b,
    owner: o.owner,
    slice_bytes: 32,
    slices_per_half: o.slices,
    created_at: '2026-12-05T20:00:00Z',
    entropy: { class: o.cls, sources: [{ kind: o.cls === 'PLACEHOLDER_COMPUTATIONAL' ? 'placeholder-os' : 'file', class: o.cls }] },
  };
}

/** Writes both copies of one pad, laid out as REQ-PAD-01 says. */
export function makePad(root: string, o: PadOptions = {}): TestPad {
  const slices = o.slices ?? 64;
  const a = o.a ?? 'alice';
  const b = o.b ?? 'w1';
  const epoch = o.epoch ?? 1;
  const linkId = `${a}.${b}.${epoch}`;
  const cls = o.entropyClass ?? 'OPERATOR_ASSERTED_PHYSICAL';
  const a2b = padHalf(slices, (o.seed ?? 1) * 2 + 1);
  const b2a = padHalf(slices, (o.seed ?? 1) * 2 + 2);
  const dirs: string[] = [];
  for (const owner of ['a', 'b'] as const) {
    const dir = join(root, `pad-${owner}-${linkId}`);
    mkdirSync(dir, { recursive: true });
    // Private files, as the provisioning tool writes them (REQ-PAD-09): a pad with group or other bits is refused on POSIX.
    writeFileSync(join(dir, 'pad.json'), JSON.stringify(padJson({ linkId, a, b, owner, slices, cls })), { mode: 0o600 });
    writeFileSync(join(dir, 'a2b.pad'), a2b, { mode: 0o600 });
    writeFileSync(join(dir, 'b2a.pad'), b2a, { mode: 0o600 });
    writeFileSync(join(dir, 'state.json'), stateToJson(freshLinkState()), { mode: 0o600 });
    dirs.push(dir);
  }
  return { linkId, slices, dirA: dirs[0] as string, dirB: dirs[1] as string, a2b, b2a };
}

export function writeState(dir: string, state: LinkState): void {
  writeFileSync(join(dir, 'state.json'), stateToJson(state));
}

/** Writes a capability pad of `starts` non-zero 32-byte start slices and its capability.json into `dataDir`. */
export function makeCapability(dataDir: string, starts = 32, cls: 'PLACEHOLDER_COMPUTATIONAL' | 'OPERATOR_ASSERTED_PHYSICAL' = 'OPERATOR_ASSERTED_PHYSICAL', seed = 900): void {
  // Private, as the provisioning tool creates it: a data directory with group or other write bits is refused on POSIX (REQ-PAD-09).
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const bytes = randomBytes(starts * 32, seed);
  for (let i = 0; i < starts; i++) bytes[i * 32] = (bytes[i * 32] ?? 0) | 1;
  writeFileSync(join(dataDir, 'capability.pad'), bytes, { mode: 0o600 });
  writeFileSync(
    join(dataDir, 'capability.json'),
    JSON.stringify({ format: 'chitpad-capability/1', starts_total: starts, next: 0, entropy: { class: cls, sources: [{ kind: 'file', class: cls }] } }),
    { mode: 0o600 },
  );
}

/** The call token each running manager (keyed by base URL) wants, read from its endpoint.json. */
const callTokens = new Map<string, string>();
const replyTokens = new Map<string, string>();

export const callTokenOf = (base: string): string => callTokens.get(base) ?? '';
export const replyTokenOf = (base: string): string => replyTokens.get(base) ?? '';

/** Learns the tokens of a manager running in another process from its endpoint.json. */
export function adoptEndpoint(base: string, dataDir: string): void {
  const endpoint = JSON.parse(readFileSync(join(dataDir, 'endpoint.json'), 'utf8')) as { call: string; reply: string };
  callTokens.set(base, endpoint.call);
  replyTokens.set(base, endpoint.reply);
}

export interface Running {
  mgr: PadManager;
  base: string;
  dataDir: string;
  /** Lines the manager logged (its stderr). */
  log: string[];
}

export async function startMgr(party: string, dataDir: string = scratch(), port = 0): Promise<Running> {
  const log: string[] = [];
  if (!existsSync(join(dataDir, 'capability.json'))) makeCapability(dataDir);
  let mgr = await PadManager.start({ party, dataDir, port, log: (l) => log.push(l) });
  // The operating system may pick a port that fetch refuses; stop and start again (a start slice is spent each time).
  for (let attempt = 0; port === 0 && FETCH_BAD_PORTS.has(mgr.port) && attempt < 20; attempt++) {
    await mgr.close();
    mgr = await PadManager.start({ party, dataDir, port, log: (l) => log.push(l) });
  }
  managers.push(mgr);
  const base = `http://127.0.0.1:${mgr.port}`;
  adoptEndpoint(base, dataDir);
  return { mgr, base, dataDir, log };
}

/**
 * Asserts that `PadManager.start(options)` is refused (with `expected`, when given). A start that wrongly succeeds is closed
 * when the test file ends, so a failing assertion cannot leave a running manager that keeps `node --test` from exiting.
 */
export async function startRefused(options: Parameters<typeof PadManager.start>[0], expected?: new (...args: never[]) => Error, message?: string): Promise<void> {
  const started = PadManager.start(options).then((mgr) => {
    managers.push(mgr);
    return mgr;
  });
  await (expected === undefined ? assert.rejects(started) : assert.rejects(started, expected, message));
}

export interface Reply {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  json: () => Record<string, unknown>;
}

export interface CallOptions {
  /** Sent as the call token; null sends none. Defaults to the manager's own. */
  token?: string | null;
  /** Replaces the default content type of a request with a body. */
  contentType?: string;
  headers?: Record<string, string>;
}

export async function call(base: string, method: string, path: string, body?: Uint8Array | object, opts: CallOptions = {}): Promise<Reply> {
  const isBytes = body instanceof Uint8Array;
  const headers: Record<string, string> = {};
  const token = opts.token === undefined ? callTokenOf(base) : opts.token;
  if (token !== null && token !== '') headers['X-Chitpad-Call'] = token;
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = isBytes ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body);
    headers['Content-Type'] = opts.contentType ?? (isBytes ? 'application/octet-stream' : 'application/json');
  }
  init.headers = { ...headers, ...opts.headers };
  const res = await fetch(`${base}${path}`, init);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, bytes, json: () => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> };
}

export const register = (base: string, padDir: string): Promise<Reply> => call(base, 'POST', '/v1/links', { pad_dir: padDir });

export const send = (base: string, linkId: string, body: Uint8Array, opts: { type?: number; sealed?: boolean } = {}): Promise<Reply> =>
  call(base, 'POST', `/v1/links/${linkId}/send?type=${opts.type ?? 16}&sealed=${opts.sealed === true ? 1 : 0}`, body);

export const receive = (base: string, linkId: string, frame: Uint8Array): Promise<Reply> => call(base, 'POST', `/v1/links/${linkId}/receive`, frame);

export function expectError(r: Reply, status: number, code: string): Record<string, unknown> {
  assert.equal(r.status, status, `expected ${status} ${code}, got ${r.status} ${new TextDecoder().decode(r.bytes).slice(0, 200)}`);
  const json = r.json();
  assert.equal(json['error'], code);
  return (json['detail'] ?? {}) as Record<string, unknown>;
}

/** A memory-backed engine holding one copy of the pad, to play the peer or a clone without a manager. */
export function memoryEngine(pad: TestPad, owner: 'a' | 'b', a = 'alice', b = 'w1'): { engine: LinkEngine; storage: MemoryStorage } {
  const storage = new MemoryStorage({
    meta: { linkId: pad.linkId, a, b, owner, slicesPerHalf: pad.slices },
    a2b: pad.a2b,
    b2a: pad.b2a,
  });
  return { engine: createEngine(storage), storage };
}

export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
