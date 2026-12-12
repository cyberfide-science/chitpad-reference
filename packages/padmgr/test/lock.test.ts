// REQ-PAD-04 at manager level: one manager per data directory and per pad directory. The lock procedure itself is tested in @chitpad/local.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isProcessAlive } from '@chitpad/local';
import { test } from 'node:test';
import { DataDirLockedError } from '../src/index.ts';
import { makeCapability, makePad, register, scratch, startMgr, startRefused } from './support.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

/** A process id that belonged to a process that has since exited. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(r.pid > 0);
  assert.equal(isProcessAlive(r.pid), false);
  return r.pid;
}

test('REQ-PAD-04 stale data directory lock is taken over by a starting manager', async () => {
  const dataDir = scratch();
  writeFileSync(join(dataDir, 'padmgr.lock'), String(deadPid()));
  const r = await startMgr('alice', dataDir);
  assert.equal(readFileSync(join(dataDir, 'padmgr.lock'), 'utf8'), String(process.pid));
  assert.ok(r.log.some((l) => l.includes('stale lock')));
  await r.mgr.close();
  assert.equal(existsSync(join(dataDir, 'padmgr.lock')), false, 'the lock is released on close');
});

test('REQ-PAD-04 a second manager on the same data directory is refused and the first keeps serving', async () => {
  const first = await startMgr('alice');
  await startRefused({ party: 'alice', dataDir: first.dataDir, port: 0 }, DataDirLockedError);
  const health = await fetch(`${first.base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', party: 'alice', api: 1 });
  await first.mgr.close();
});

test('REQ-PAD-04 a pad directory locked by a live process cannot be registered, and releasing it makes it available', async () => {
  const root = scratch();
  const pad = makePad(root);
  const m1 = await startMgr('alice');
  const m2 = await startMgr('alice');
  const ok = await register(m1.base, pad.dirA);
  assert.equal(ok.status, 201);
  const refused = await register(m2.base, pad.dirA);
  assert.equal(refused.status, 423);
  assert.equal(refused.json()['error'], 'PAD_LOCKED');
  assert.equal(readFileSync(join(pad.dirA, 'lock'), 'utf8'), String(process.pid));
  await m1.mgr.close();
  assert.equal(existsSync(join(pad.dirA, 'lock')), false);
  const retry = await register(m2.base, pad.dirA);
  assert.equal(retry.status, 201);
  await m2.mgr.close();
});

test('REQ-PAD-04 a pad manager started on a data directory whose padmgr.lock is zero bytes exits 3 and leaves the file empty', async () => {
  const dataDir = scratch();
  makeCapability(dataDir);
  writeFileSync(join(dataDir, 'padmgr.lock'), '');
  await startRefused({ party: 'alice', dataDir, port: 0 }, DataDirLockedError);
  assert.equal(statSync(join(dataDir, 'padmgr.lock')).size, 0, 'the empty lock is not removed or filled');
  assert.equal(readFileSync(join(dataDir, 'capability.json'), 'utf8').includes('"next":0'), true, 'no start slice was spent');
  const cli = spawnSync(process.execPath, [CLI, '--party', 'alice', '--data-dir', dataDir, '--port', '0'], { encoding: 'utf8' });
  assert.equal(cli.status, 3);
  assert.equal(statSync(join(dataDir, 'padmgr.lock')).size, 0);
});
