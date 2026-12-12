// REQ-PAD-04 "Second manager on the same data directory refuses to start", "A pad directory cannot be registered with
// two managers" and "Of several managers started together, exactly one wins" (two examples), with real pad manager
// processes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { endpointOf, padCall, provisionCapability, provisionPad, registerPad, runScript, SCRIPT, startPadmgr, stopProc } from '../support/harness.ts';
import type { Proc } from '../support/harness.ts';

const root = mkdtempSync(join(tmpdir(), 'chitpad-b4-lock-'));
const procs: Proc[] = [];
after(async () => {
  for (const p of procs) await stopProc(p);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('REQ-PAD-04 Second manager on the same data directory refuses to start: exit 3, the first keeps serving', async () => {
  const dataDir = join(root, 'shared');
  const first = await startPadmgr('pa', dataDir);
  procs.push(first);
  const second = await runScript(SCRIPT.padmgr, ['--party', 'pa', '--data-dir', dataDir, '--port', '0']);
  assert.equal(second.code, 3, second.stderr);
  const health = await fetch(`http://127.0.0.1:${first.port}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', party: 'pa', api: 1 });
  assert.equal(endpointOf(dataDir).port, first.port, 'the first manager still owns the endpoint file');
});

test('REQ-PAD-04 A pad directory cannot be registered with two managers: the second answers 423 PAD_LOCKED', async () => {
  const pads = await provisionPad(root, 'pa', 'pb', 1, 64);
  const d1 = join(root, 'm1');
  const d2 = join(root, 'm2');
  procs.push(await startPadmgr('pa', d1), await startPadmgr('pa', d2));
  assert.equal((await registerPad(d1, pads.outA)).status, 201);
  const refused = await registerPad(d2, pads.outA);
  assert.equal(refused.status, 423);
  assert.equal(refused.json().error, 'PAD_LOCKED');
  const listed = await padCall(d2, 'GET', '/v1/links');
  assert.deepEqual((listed.json() as { links: unknown[] }).links, [], 'no link was created at the second manager');
});

interface Racer {
  child: ChildProcess;
  out: string;
  err: string;
  exitCode: Promise<number | null>;
}

function launch(party: string, dataDir: string): Racer {
  const child = spawn(process.execPath, [SCRIPT.padmgr, '--party', party, '--data-dir', dataDir, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const racer: Racer = { child, out: '', err: '', exitCode: new Promise((done) => child.once('exit', (c) => done(c))) };
  child.stdout?.on('data', (c: Buffer) => (racer.out += c.toString('utf8')));
  child.stderr?.on('data', (c: Buffer) => (racer.err += c.toString('utf8')));
  return racer;
}

/** The id of a process that has just ended: a stale lock names it. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  const pid = child.pid as number;
  await new Promise((done) => child.once('exit', done));
  return pid;
}

const EXAMPLES: { name: string; stale: boolean }[] = [
  { name: 'no padmgr.lock', stale: false },
  { name: 'a padmgr.lock naming a process that is not running', stale: true },
];
const ROUNDS = Number(process.env.CHITPAD_RACE_ROUNDS ?? 3);

for (const example of EXAMPLES) {
  test(`REQ-PAD-04 Of several managers started together, exactly one wins: eight managers, ${example.name} (${ROUNDS} rounds)`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const dataDir = join(root, `race-${example.stale ? 'stale' : 'none'}-${round}`);
      await provisionCapability(dataDir, 'pa', 64);
      if (example.stale) writeFileSync(join(dataDir, 'padmgr.lock'), `${await deadPid()}\n`);

      const racers = Array.from({ length: 8 }, () => launch('pa', dataDir));
      try {
        // Wait until seven have exited, or the first thirty seconds are over.
        const deadline = Date.now() + 30_000;
        let exited = 0;
        racers.forEach((r) => void r.exitCode.then(() => exited++));
        while (exited < 7 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50));
        await new Promise((done) => setTimeout(done, 300)); // a late eighth exit, should there be one, is not missed

        const running = racers.filter((r) => r.child.exitCode === null && r.child.signalCode === null);
        const ready = racers.filter((r) => r.out.includes('{"listening"'));
        assert.equal(ready.length, 1, `round ${round}: exactly one printed a ready line (${ready.length})`);
        assert.equal(running.length, 1, `round ${round}: exactly one is still running (${running.length})`);
        assert.equal(running[0], ready[0], 'and it is the one that printed the ready line');
        for (const loser of racers.filter((r) => r !== ready[0])) {
          assert.equal(await loser.exitCode, 3, `round ${round}: a loser exits with code 3: ${loser.err} (signalCode ${String(loser.child.signalCode)}, pid ${String(loser.child.pid)}, stdout ${JSON.stringify(loser.out.slice(0, 300))})`);
          assert.equal(loser.out.includes('{"listening"'), false, 'and printed no ready line');
        }
        const winner = ready[0] as Racer;
        const lock = readFileSync(join(dataDir, 'padmgr.lock'), 'utf8').trim();
        assert.equal(lock, String(winner.child.pid), `round ${round}: padmgr.lock names the one that is running`);
        const port = (JSON.parse(winner.out.split('\n').find((l) => l.startsWith('{"listening"')) as string) as { listening: { port: number } }).listening.port;
        assert.equal(endpointOf(dataDir).port, port, 'and endpoint.json is the winner\'s');
      } finally {
        for (const r of racers) r.child.kill();
        await Promise.all(racers.map((r) => r.exitCode));
      }
    }
  });
}
