// REQ-PAD-05 "Two parties exchange an authenticated frame and a sealed frame" and REQ-PAD-07 "No pad bytes in output",
// with two real pad managers (parties pa and pb), a real provisioning run, and the caller capability of REQ-PAD-10:
// every request carries the call token read from the manager's endpoint file.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { hasReplyToken, padCall, provisionPad, registerPad, startPadmgr, stopProc } from '../support/harness.ts';
import type { Proc } from '../support/harness.ts';

let root: string;
let a: Proc;
let b: Proc;
let dirA: string;
let dirB: string;
const originals: Uint8Array[] = [];
const LINK = 'pa.pb.1';

async function register(dataDir: string, padDir: string): Promise<void> {
  const r = await registerPad(dataDir, padDir);
  assert.ok(r.status === 201 || r.status === 200, `register: ${r.status}`);
  assert.ok(hasReplyToken(dataDir, r), 'the answer carries the reply token');
}

async function sendFrame(dataDir: string, body: Uint8Array, sealed: boolean): Promise<Uint8Array> {
  const r = await padCall(dataDir, 'POST', `/v1/links/${LINK}/send?type=16&sealed=${sealed ? 1 : 0}`, { body });
  assert.equal(r.status, 200);
  assert.ok(hasReplyToken(dataDir, r), 'the answer carries the reply token');
  return r.body;
}

async function receiveFrame(dataDir: string, frame: Uint8Array): Promise<{ body: Uint8Array; sealed: string | null }> {
  const r = await padCall(dataDir, 'POST', `/v1/links/${LINK}/receive`, { body: frame });
  assert.equal(r.status, 200);
  return { body: r.body, sealed: (r.headers['x-chitpad-sealed'] as string | undefined) ?? null };
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'chitpad-b4-exchange-'));
  dirA = join(root, 'm-pa');
  dirB = join(root, 'm-pb');
  const pads = await provisionPad(root, 'pa', 'pb', 1, 128);
  // The two original pad files, saved before use.
  for (const file of ['a2b.pad', 'b2a.pad']) originals.push(new Uint8Array(readFileSync(join(pads.outA, file))));
  a = await startPadmgr('pa', dirA);
  b = await startPadmgr('pb', dirB);
  await register(dirA, pads.outA);
  await register(dirB, pads.outB);
});
after(async () => {
  await stopProc(a);
  await stopProc(b);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('REQ-PAD-05 a sends "hello" unsealed and b receives it; b sends 1,000 bytes sealed and a receives them', async () => {
  const hello = new TextEncoder().encode('hello');
  const frame1 = await sendFrame(dirA, hello, false);
  const got1 = await receiveFrame(dirB, frame1);
  assert.deepEqual(got1.body, hello);
  assert.equal(got1.sealed, '0');

  const secret = new Uint8Array(1000).map((_, i) => (i * 13 + 7) & 0xff);
  const frame2 = await sendFrame(dirB, secret, true);
  assert.equal(Buffer.from(frame2).includes(Buffer.from(secret)), false, 'the frame does not contain the body');
  assert.equal(Buffer.from(frame2).includes(Buffer.from(secret.subarray(0, 16))), false, 'nor its first 16 bytes');
  const got2 = await receiveFrame(dirA, frame2);
  assert.deepEqual(got2.body, secret);
  assert.equal(got2.sealed, '1');
});

test('REQ-PAD-07 No pad bytes in output: no 16 consecutive pad bytes, as hex or base64, in either manager\'s stdout or stderr', () => {
  const captured = a.out + a.err + b.out + b.err;
  assert.ok(captured.length > 0, 'the managers printed something to inspect');
  const upper = captured.toUpperCase();
  let windows = 0;
  for (const pad of originals) {
    for (let at = 0; at + 16 <= pad.length; at++) {
      const window = Buffer.from(pad.subarray(at, at + 16));
      const hex = window.toString('hex');
      assert.equal(captured.includes(hex) || upper.includes(hex.toUpperCase()), false, `hex of pad window ${at}`);
      const b64 = window.toString('base64');
      assert.equal(captured.includes(b64) || captured.includes(b64.replace(/=+$/, '')), false, `base64 of pad window ${at}`);
      windows++;
    }
  }
  assert.ok(windows > 8000, `checked ${windows} windows`);
});
