// REQ-PAD-03 (help text), REQ-PAD-04 (exit codes, loopback), and a real process killed between operations.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { FETCH_BLOCKED_PORTS } from '@chitpad/local';
import { HELP, run } from '../src/cli.ts';
import { PadManager } from '../src/server.ts';
import { FETCH_BAD_PORTS, freeBlockedPort } from '../../link/test/ports.ts';
import { adoptEndpoint, bytesOf, call, makeCapability, makePad, register, scratch, send } from './support.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

test('REQ-PAD-03 help text carries the flash caveat and never claims secure erasure', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('flash'));
  assert.ok(r.stdout.includes('physically destroyed'));
  assert.equal(r.stdout.includes('securely erased'), false);
  assert.equal(r.stdout, HELP);
});

test('REQ-PAD-04 help lists no option that sets a host or bind address', () => {
  const options = HELP.split('\n').filter((l) => /^\s+--[a-z-]+/.test(l)).map((l) => /--[a-z-]+/.exec(l)?.[0]);
  assert.deepEqual(options, ['--party', '--data-dir', '--port', '--help']);
  assert.equal(/--(host|bind|address|listen)/i.test(HELP), false);
  // An attempt to pass one is a usage error, not a silent bind.
  const r = spawnSync(process.execPath, [CLI, '--party', 'alice', '--data-dir', scratch(), '--port', '0', '--host', '0.0.0.0'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});

test('usage errors exit 2 and start nothing', () => {
  for (const args of [[], ['--party', 'Alice', '--data-dir', 'x', '--port', '0'], ['--party', 'alice', '--port', '0'], ['--party', 'alice', '--data-dir', 'x'], ['--party', 'alice', '--data-dir', 'x', '--port', '70000']]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
  }
});

interface Proc {
  child: ChildProcess;
  base: string;
  stdoutLine: string;
  stderr: () => string;
}

const children: ChildProcess[] = [];
after(() => {
  for (const c of children) c.kill();
});

async function launch(party: string, dataDir: string): Promise<Proc> {
  for (let attempt = 0; ; attempt++) {
    const proc = await launchOnce(party, dataDir);
    if (!FETCH_BAD_PORTS.has(Number(new URL(proc.base).port)) || attempt >= 20) return proc;
    proc.child.kill();
    await exited(proc.child);
  }
}

function launchOnce(party: string, dataDir: string): Promise<Proc> {
  if (!existsSync(join(dataDir, 'capability.json'))) makeCapability(dataDir);
  const child = spawn(process.execPath, [CLI, '--party', party, '--data-dir', dataDir, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let err = '';
  child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
  return new Promise((done, fail) => {
    let out = '';
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      const line = out.split('\n')[0];
      if (out.includes('\n') && line !== undefined) {
        const ready = JSON.parse(line) as { listening: { host: string; port: number } };
        const base = `http://127.0.0.1:${ready.listening.port}`;
        adoptEndpoint(base, dataDir);
        done({ child, base, stdoutLine: line, stderr: () => err });
      }
    });
    child.once('exit', (code) => fail(new Error(`exited with ${code}: ${err}`)));
  });
}

const exited = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null ? Promise.resolve(child.exitCode) : new Promise((done) => child.once('exit', (code) => done(code)));

test('REQ-PAD-04 a second manager on the same data directory exits 3 and the first keeps serving', async () => {
  const dataDir = scratch();
  const first = await launch('alice', dataDir);
  const ready = JSON.parse(first.stdoutLine) as { listening: { host: string; port: number }; party: string };
  assert.equal(ready.listening.host, '127.0.0.1');
  assert.equal(ready.party, 'alice');
  const second = spawnSync(process.execPath, [CLI, '--party', 'alice', '--data-dir', dataDir, '--port', '0'], { encoding: 'utf8' });
  assert.equal(second.status, 3);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'capability.json'), 'utf8')).next, 1, 'a refused second start spends no start slice');
  assert.equal((await fetch(`${first.base}/health`)).status, 200);
  first.child.kill();
  await exited(first.child);
});

test('REQ-PAD-02 state survives a kill without warning (real process)', async () => {
  const pad = makePad(scratch());
  const dataDir = scratch();
  const first = await launch('alice', dataDir);
  assert.equal((await register(first.base, pad.dirA)).status, 201);
  for (let i = 0; i < 5; i++) assert.equal((await send(first.base, pad.linkId, bytesOf(`m${i}`))).status, 200);
  first.child.kill('SIGKILL');
  await exited(first.child);
  assert.equal(existsSync(join(dataDir, 'padmgr.lock')), true, 'a killed manager leaves its lock behind');

  const second = await launch('alice', dataDir);
  assert.ok(second.stderr().includes('stale lock') || existsSync(join(dataDir, 'padmgr.lock')));
  const links = (await call(second.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>;
  assert.equal(links[0]?.['tx_next'], 5);
  assert.equal(readFileSync(join(dataDir, 'padmgr.lock'), 'utf8'), String(second.child.pid));
  assert.equal(readFileSync(join(pad.dirA, 'lock'), 'utf8'), String(second.child.pid), 'the stale pad lock was taken over');
  second.child.kill();
  await exited(second.child);
});

test('REQ-PAD-04 an orderly stop releases the locks and exits 0', async () => {
  const pad = makePad(scratch());
  const dataDir = scratch();
  makeCapability(dataDir);
  let stop = new AbortController();
  let out: string[] = [];
  let done = Promise.resolve(0);
  let ready = { listening: { host: '', port: 0 } };
  for (let attempt = 0; attempt < 20; attempt++) {
    stop = new AbortController();
    out = [];
    const sink = out;
    done = run(['--party', 'alice', '--data-dir', dataDir, '--port', '0'], { out: (t) => sink.push(t), err: () => undefined }, stop.signal);
    while (sink.length === 0) await new Promise((r) => setTimeout(r, 10));
    ready = JSON.parse(sink.join('')) as typeof ready;
    if (!FETCH_BAD_PORTS.has(ready.listening.port)) break;
    stop.abort();
    await done;
  }
  const base = `http://127.0.0.1:${ready.listening.port}`;
  adoptEndpoint(base, dataDir);
  assert.equal((await register(base, pad.dirA)).status, 201);
  stop.abort();
  assert.equal(await done, 0);
  assert.equal(existsSync(join(dataDir, 'padmgr.lock')), false);
  assert.equal(existsSync(join(pad.dirA, 'lock')), false);
});

// ---- D-SLC-08: a port that fetch refuses is never used ----

test('REQ-PAD-04 a port that fetch refuses is exit 2: nothing bound, no endpoint.json, no lock', () => {
  for (const port of ['6000', '10080', '1', '6697']) {
    const dataDir = scratch();
    makeCapability(dataDir);
    const r = spawnSync(process.execPath, [CLI, '--party', 'alice', '--data-dir', dataDir, '--port', port], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 2, port);
    assert.equal(r.stdout, '', port);
    assert.match(r.stderr, /fetch refuses/, port);
    assert.equal(existsSync(join(dataDir, 'endpoint.json')), false, port);
    assert.equal(existsSync(join(dataDir, 'padmgr.lock')), false, port);
    assert.equal(JSON.parse(readFileSync(join(dataDir, 'capability.json'), 'utf8')).next, 0, `${port}: no start slice spent`);
  }
});

test('REQ-PAD-04 with --port 0 a first bind on a port fetch refuses is undone and the manager binds again', async () => {
  const dataDir = scratch();
  makeCapability(dataDir);
  const seen: number[] = [];
  const blocked = await freeBlockedPort();
  const mgr = await PadManager.start({
    party: 'alice',
    dataDir,
    port: 0,
    // Test seam: the first bind is made to land on a blocked port, as the operating system might hand it out.
    portForBind: (requested, attempt) => (attempt === 0 ? blocked : requested),
    log: (line) => seen.push(line.length),
  });
  try {
    assert.equal(FETCH_BLOCKED_PORTS.has(mgr.port), false, `the port is ${mgr.port}`);
    const endpoint = JSON.parse(readFileSync(join(dataDir, 'endpoint.json'), 'utf8')) as { port: number; call: string };
    assert.equal(endpoint.port, mgr.port);
    const response = await fetch(`http://127.0.0.1:${mgr.port}/health`);
    assert.equal(response.status, 200);
  } finally {
    await mgr.close();
  }
});
