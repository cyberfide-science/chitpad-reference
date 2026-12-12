// REQ-DRL-10: a second process on a data directory (REQ-PAD-04, REQ-WIT-11, ledger R-14). The slice runs; then a second
// witness node on w1's data directory, a second pad manager on alice's, and two "chitpad sign" commands started together
// for bob. Real processes throughout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { decodeRecord } from '../../packages/witness/src/core/records.ts';
import { endpointOf, listLinks, makeDoc, runScript, SCRIPT, World } from '../support/harness.ts';
import type { RunResult } from '../support/harness.ts';

let world: World;

before(async () => {
  // w3 is the scripted witness that never answers, so that a client command lasts at least one 5,000 ms timeout and the
  // second command is certain to find the first one still running.
  world = await World.create({ slices: 256, witnesses: { w3: { byz: 'silent' } } });
});
after(async () => {
  await world?.close();
});

function rxSeqsAt(w: string): number[] {
  const dir = join(world.witnessDataDir(w), 'records', 'act');
  return readdirSync(dir).map((name) => decodeRecord(new Uint8Array(readFileSync(join(dir, name)))).rx_seq);
}

/** Starts a client command without waiting for it. */
function startClient(args: string[]): Promise<RunResult> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [SCRIPT.client, ...args, '--data-dir', world.clientDir('bob')], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...world.env } });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => done({ code, stdout, stderr }));
  });
}

test('REQ-DRL-10 Second witness node, second pad manager, second client command', async () => {
  // An act first, so that there is something to repeat (each sign takes two timeouts of the silent witness, so one is enough).
  const docPath = world.writeFile('D.bin', makeDoc(500));
  for (let i = 0; i < 1; i++) assert.equal((await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath])).code, 0);
  const seqsBefore = rxSeqsAt('w1');
  assert.equal(seqsBefore.length, 1);
  const aliceTxBefore = (await listLinks(world.padmgrDataDir('alice'))).map((l) => l.tx_next);

  // A second witness node on w1's data directory (another port), and a second pad manager on alice's.
  const witnessPort = world.witnessProcs.get('w1')?.port;
  const secondWitness = await runScript(
    SCRIPT.witness,
    ['serve', '--id', 'w1', '--data-dir', world.witnessDataDir('w1'), '--port', '0', '--padmgr-dir', world.padmgrDataDir('w1')],
    world.env,
  );
  const secondPadmgr = await runScript(SCRIPT.padmgr, ['--party', 'alice', '--data-dir', world.padmgrDataDir('alice'), '--port', '0'], world.env);

  // Two "chitpad sign" commands started together for bob.
  const bobDoc = world.writeFile('B.bin', makeDoc(300, 2));
  const signs = await Promise.all([
    startClient(['sign', '--counterparty', 'alice', '--doc', bobDoc]),
    startClient(['sign', '--counterparty', 'alice', '--doc', bobDoc]),
  ]);

  assert.equal(secondWitness.code, 3, `the second witness node exits with code 3: ${secondWitness.stderr}`);
  assert.equal(secondPadmgr.code, 3, `the second pad manager exits with code 3: ${secondPadmgr.stderr}`);
  const codes = signs.map((r) => r.code).sort();
  assert.equal(codes.filter((c) => c === 3).length, 1, `exactly one sign exits 3: ${JSON.stringify(codes)}`);
  const winner = signs.find((r) => r.code !== 3) as RunResult;
  const loser = signs.find((r) => r.code === 3) as RunResult;
  assert.ok(winner.code === 0 || winner.code === 1, 'the other exits 0 or 1');
  const won = JSON.parse(winner.stdout.split('\n').find((l) => l.startsWith('{')) as string) as { act_id?: string };
  assert.match(won.act_id ?? '', /^bob:[0-9]+$/, 'with an act id');
  assert.deepEqual(JSON.parse(loser.stdout.split('\n').find((l) => l.startsWith('{')) as string), { error: 'CLIENT_BUSY' });

  // Nothing of the first witness node or the first pad manager was disturbed.
  assert.equal((await fetch(`http://127.0.0.1:${witnessPort}/health`)).status, 200, 'the first witness node keeps serving');
  assert.equal(endpointOf(world.padmgrDataDir('alice')).port, world.padmgrs.get('alice')?.port, 'the first pad manager still owns its endpoint file');
  assert.equal((await listLinks(world.padmgrDataDir('alice'))).length, aliceTxBefore.length);

  // w1's records hold no two acts with the same rx_seq.
  const seqs = rxSeqsAt('w1');
  assert.ok(seqs.length >= 2, `w1 holds the acts (${seqs.length})`);
  assert.equal(new Set(seqs).size, seqs.length, `no two acts share an rx_seq: ${JSON.stringify(seqs)}`);
});

test('REQ-WIT-11 Of several client commands started together, sequences never repeat: eight auth-open commands', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => startClient(['auth-open', '--prover', 'alice'])));
  // Those that did not exit 3 ran, and each took its own session id (D-SLC-19: auth-open now reaches the witnesses, so
  // its own exit code is 0 or 1 by how many opened).
  const json = (r: RunResult) => JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('{')) as string) as { session?: string; error?: string };
  const ran = results.filter((r) => r.code !== 3);
  const sessions = ran.map((r) => json(r).session);
  assert.ok(ran.length >= 1, 'at least one command ran');
  assert.ok(sessions.every((s) => typeof s === 'string'), 'each of them printed a session id');
  assert.equal(new Set(sessions).size, sessions.length, `the session ids are all different: ${JSON.stringify(sessions)}`);
  for (const r of results.filter((x) => x.code === 3)) {
    assert.deepEqual(json(r), { error: 'CLIENT_BUSY' }, 'every one that exited 3 printed CLIENT_BUSY and no session id');
  }
});
