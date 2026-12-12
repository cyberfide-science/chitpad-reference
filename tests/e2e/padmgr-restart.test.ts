// REQ-PAD-02 "State survives a kill between operations": five sends, the pad manager is killed without warning, a new
// manager on the same data directory reports tx_next 5. The new manager has new tokens (REQ-PAD-10) and may have a new
// port; the checks read its endpoint file.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { endpointOf, linkOf, padCall, provisionPad, registerPad, startPadmgr, stopProc } from '../support/harness.ts';
import type { Proc } from '../support/harness.ts';

const root = mkdtempSync(join(tmpdir(), 'chitpad-b4-restart-'));
const procs: Proc[] = [];
after(async () => {
  for (const p of procs) await stopProc(p);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('REQ-PAD-02 State survives a kill between operations', async () => {
  const pads = await provisionPad(root, 'pa', 'pb', 1, 64);
  const dataDir = join(root, 'm-pa');
  const first = await startPadmgr('pa', dataDir);
  procs.push(first);
  assert.equal((await registerPad(dataDir, pads.outA)).status, 201);
  for (let i = 0; i < 5; i++) {
    const r = await padCall(dataDir, 'POST', '/v1/links/pa.pb.1/send?type=16&sealed=0', { body: new Uint8Array([i]) });
    assert.equal(r.status, 200);
  }
  assert.equal((await linkOf(dataDir, 'pa.pb.1')).tx_next, 5);
  const firstTokens = endpointOf(dataDir);

  await stopProc(first); // TerminateProcess on Windows, SIGTERM elsewhere: no chance to tidy up
  const second = await startPadmgr('pa', dataDir);
  procs.push(second);
  const link = await linkOf(dataDir, 'pa.pb.1');
  assert.equal(link.tx_next, 5);
  assert.equal(link.status, 'ACTIVE');
  const secondTokens = endpointOf(dataDir);
  assert.notEqual(secondTokens.call, firstTokens.call, 'the restarted manager has a new call token');
  assert.notEqual(secondTokens.reply, firstTokens.reply, 'and a new reply token');
});
