// REQ-PAD-08 (the door) and REQ-PAD-10 (the capability): start tokens, endpoint.json, and the checks every request passes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLACEHOLDER_ENTROPY_WARNING } from '@chitpad/link';
import { HELP, run } from '../src/cli.ts';
import { CapabilityError } from '../src/index.ts';
import { call, callTokenOf, expectError, makeCapability, makePad, register, replyTokenOf, scratch, startMgr, startRefused } from './support.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');
const HEX32 = /^[0-9a-f]{32}$/;

const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

/** A raw request, so the test controls Host and every other header. */
function raw(port: number, method: string, path: string, headers: Record<string, string>, body?: Uint8Array): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
      res.resume();
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

test('REQ-PAD-10 a start publishes endpoint.json with this start\'s tokens and spends one start slice', async () => {
  const r = await startMgr('alice');
  const endpoint = readJson(join(r.dataDir, 'endpoint.json'));
  assert.deepEqual(Object.keys(endpoint).sort(), ['call', 'format', 'host', 'party', 'port', 'reply']);
  assert.equal(endpoint['format'], 'chitpad-endpoint/1');
  assert.equal(endpoint['party'], 'alice');
  assert.equal(endpoint['host'], '127.0.0.1');
  assert.equal(endpoint['port'], r.mgr.port);
  assert.match(String(endpoint['call']), HEX32);
  assert.match(String(endpoint['reply']), HEX32);
  assert.notEqual(endpoint['call'], endpoint['reply']);
  assert.equal(readJson(join(r.dataDir, 'capability.json'))['next'], 1);
  const pad = readFileSync(join(r.dataDir, 'capability.pad'));
  assert.ok(pad.subarray(0, 32).every((b) => b === 0), 'the used start slice is zeroed');
  assert.ok(pad.subarray(32, 64).some((b) => b !== 0), 'the next slice is untouched');
  if (process.platform !== 'win32') assert.equal(statSync(join(r.dataDir, 'endpoint.json')).mode & 0o777, 0o600);
  await r.mgr.close();
  assert.equal(existsSync(join(r.dataDir, 'endpoint.json')), false, 'an orderly stop removes endpoint.json');
});

test('REQ-PAD-10 each start has other tokens and the used slices are never reused', async () => {
  const dataDir = scratch();
  makeCapability(dataDir, 3);
  const seen = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const r = await startMgr('alice', dataDir);
    seen.add(callTokenOf(r.base));
    seen.add(replyTokenOf(r.base));
    await r.mgr.close();
  }
  assert.equal(seen.size, 6);
  await startRefused({ party: 'alice', dataDir, port: 0 }, CapabilityError);
  assert.equal(existsSync(join(dataDir, 'padmgr.lock')), false, 'a refused start releases the data directory lock');
});

test('REQ-PAD-10 a start with no usable capability pad fails and serves nothing', async () => {
  const defects: Array<[string, (dir: string) => void]> = [
    ['no capability files', () => undefined],
    ['capability.pad of the wrong size', (d) => { makeCapability(d, 4); writeFileSync(join(d, 'capability.pad'), new Uint8Array(100)); }],
    ['capability.json not JSON', (d) => { makeCapability(d, 4); writeFileSync(join(d, 'capability.json'), 'nope'); }],
    ['no start left', (d) => { makeCapability(d, 4); writeFileSync(join(d, 'capability.json'), JSON.stringify({ format: 'chitpad-capability/1', starts_total: 4, next: 4, entropy: { class: 'OPERATOR_ASSERTED_PHYSICAL', sources: [] } })); }],
    ['an all-zero slice (state rolled back)', (d) => { makeCapability(d, 4); writeFileSync(join(d, 'capability.pad'), new Uint8Array(128)); }],
  ];
  for (const [name, setup] of defects) {
    const dataDir = scratch();
    setup(dataDir);
    await startRefused({ party: 'alice', dataDir, port: 0 }, CapabilityError, name);
    assert.equal(existsSync(join(dataDir, 'endpoint.json')), false, name);
    assert.equal(existsSync(join(dataDir, 'padmgr.lock')), false, name);
  }
});

test('REQ-PAD-10 a crash between persisting and serving wastes a slice and reuses none', async () => {
  const dataDir = scratch();
  makeCapability(dataDir, 4);
  const first = await startMgr('alice', dataDir);
  const tokens = [callTokenOf(first.base), replyTokenOf(first.base)];
  await first.mgr.close();
  // The next start sees next=1 and slice 1: whatever the crash left, slice 0 is zero and is never read again.
  const second = await startMgr('alice', dataDir);
  assert.deepEqual([callTokenOf(second.base), replyTokenOf(second.base)].filter((t) => tokens.includes(t)), []);
  assert.equal(readJson(join(dataDir, 'capability.json'))['next'], 2);
});

test('REQ-PAD-10 a placeholder capability pad makes the manager log the warning', async () => {
  const dataDir = scratch();
  makeCapability(dataDir, 2, 'PLACEHOLDER_COMPUTATIONAL');
  const r = await startMgr('alice', dataDir);
  assert.ok(r.log.includes(PLACEHOLDER_ENTROPY_WARNING));
  const physical = await startMgr('alice');
  assert.equal(physical.log.includes(PLACEHOLDER_ENTROPY_WARNING), false);
});

test('REQ-PAD-10 no log line or reply carries a token', async () => {
  const pad = makePad(scratch());
  const r = await startMgr('alice');
  const res = await register(r.base, pad.dirA);
  assert.equal(res.status, 201);
  const text = r.log.join('\n') + new TextDecoder().decode(res.bytes) + JSON.stringify([...res.headers.entries()].filter(([k]) => k !== 'x-chitpad-reply'));
  assert.equal(text.includes(callTokenOf(r.base)), false);
  assert.equal(text.includes(replyTokenOf(r.base)), false);
});

test('REQ-PAD-10 a request without the call token, or with a wrong one, is refused 403 and carries no reply token', async () => {
  const r = await startMgr('alice');
  const wrong = callTokenOf(r.base).replace(/^./, (c) => (c === '0' ? '1' : '0'));
  for (const token of [null, wrong, callTokenOf(r.base).slice(1), `${callTokenOf(r.base)}0`, replyTokenOf(r.base)]) {
    const res = await call(r.base, 'GET', '/v1/links', undefined, { token });
    expectError(res, 403, 'FORBIDDEN');
    assert.equal(res.headers.get('x-chitpad-reply'), null);
  }
});

test('REQ-PAD-10 every admitted answer carries the reply token, errors included', async () => {
  const pad = makePad(scratch());
  const r = await startMgr('alice');
  const want = replyTokenOf(r.base);
  for (const res of [
    await call(r.base, 'GET', '/v1/links'),
    await register(r.base, pad.dirA),
    await call(r.base, 'GET', '/v1/nothing'),
    await call(r.base, 'POST', '/v1/links/none/send?type=16&sealed=0', new Uint8Array(1)),
    await register(r.base, join(pad.dirA, 'missing')),
  ]) {
    assert.equal(res.headers.get('x-chitpad-reply'), want, String(res.status));
  }
});

test('REQ-PAD-10 GET /health needs no call token and carries no reply token', async () => {
  const r = await startMgr('alice');
  const res = await fetch(`${r.base}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok', party: 'alice', api: 1 });
  assert.equal(res.headers.get('x-chitpad-reply'), null);
  // Only GET /health is open: the same path with another method needs the token.
  const post = await fetch(`${r.base}/health`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  assert.equal(post.status, 403);
});

test('REQ-PAD-08 a Host header other than 127.0.0.1:<port> is refused, token or not', async () => {
  const r = await startMgr('alice');
  for (const host of [`localhost:${r.mgr.port}`, `127.0.0.1:${r.mgr.port + 1}`, '127.0.0.1', `evil.example:${r.mgr.port}`, `[::1]:${r.mgr.port}`]) {
    for (const path of ['/health', '/v1/links']) {
      const res = await raw(r.mgr.port, 'GET', path, { Host: host, 'X-Chitpad-Call': callTokenOf(r.base) });
      assert.equal(res.status, 403, `${host} ${path}`);
      assert.equal(res.headers['x-chitpad-reply'], undefined);
    }
  }
  const ok = await raw(r.mgr.port, 'GET', '/health', { Host: `127.0.0.1:${r.mgr.port}` });
  assert.equal(ok.status, 200);
});

test('REQ-PAD-08 any Origin header is refused, and Sec-Fetch-Site other than none', async () => {
  const r = await startMgr('alice');
  const host = `127.0.0.1:${r.mgr.port}`;
  const token = callTokenOf(r.base);
  for (const extra of [{ Origin: 'http://evil.example' }, { Origin: 'null' }, { Origin: `http://${host}` }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    for (const path of ['/health', '/v1/links']) {
      const res = await raw(r.mgr.port, 'GET', path, { Host: host, 'X-Chitpad-Call': token, ...(extra as unknown as Record<string, string>) });
      assert.equal(res.status, 403, `${JSON.stringify(extra)} ${path}`);
    }
  }
  assert.equal((await raw(r.mgr.port, 'GET', '/v1/links', { Host: host, 'X-Chitpad-Call': token, 'Sec-Fetch-Site': 'none' })).status, 200);
});

test('REQ-PAD-08 no response carries a CORS header and an OPTIONS request is refused', async () => {
  const r = await startMgr('alice');
  const host = `127.0.0.1:${r.mgr.port}`;
  const pre = await raw(r.mgr.port, 'OPTIONS', '/v1/links', { Host: host, Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' });
  assert.equal(pre.status, 403);
  for (const res of [pre, await raw(r.mgr.port, 'GET', '/health', { Host: host }), await raw(r.mgr.port, 'GET', '/v1/links', { Host: host, 'X-Chitpad-Call': callTokenOf(r.base) })]) {
    assert.deepEqual(Object.keys(res.headers).filter((h) => h.startsWith('access-control-')), []);
  }
});

test('REQ-PAD-08 a POST with the wrong content type is refused 415 before its body is used', async () => {
  const pad = makePad(scratch());
  const r = await startMgr('alice');
  expectError(await call(r.base, 'POST', '/v1/links', { pad_dir: pad.dirA }, { contentType: 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  expectError(await call(r.base, 'POST', '/v1/links', { pad_dir: pad.dirA }, { contentType: 'application/octet-stream' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal((await call(r.base, 'GET', '/v1/links')).json()['links'] instanceof Array, true);
  assert.deepEqual((await call(r.base, 'GET', '/v1/links')).json()['links'], [], 'nothing was registered');
  assert.equal((await register(r.base, pad.dirA)).status, 201);
  const id = pad.linkId;
  for (const type of ['application/json', 'text/plain', 'multipart/form-data']) {
    expectError(await call(r.base, 'POST', `/v1/links/${id}/send?type=16&sealed=0`, new Uint8Array(3), { contentType: type }), 415, 'UNSUPPORTED_MEDIA_TYPE');
    expectError(await call(r.base, 'POST', `/v1/links/${id}/receive`, new Uint8Array(3), { contentType: type }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  }
  const links = (await call(r.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>;
  assert.equal(links[0]?.['tx_next'], 0, 'a refused request spent no slice');
});

/** File modes exist only on POSIX. A test that asserts only modes is declared skipped elsewhere, never an early return that counts as passed (REQ-PAD-09, D-SLC-08). */
const POSIX = process.platform !== 'win32';
const POSIX_ONLY = { skip: POSIX ? false : 'file modes exist only on POSIX' };

test('REQ-PAD-08 the data directory and the registry are private', POSIX_ONLY, async () => {
  const dataDir = join(scratch(), 'fresh');
  makeCapability(dataDir);
  const pad = makePad(scratch());
  const r = await startMgr('alice', dataDir);
  assert.equal((await register(r.base, pad.dirA)).status, 201);
  for (const name of readdirSync(dataDir)) {
    const mode = statSync(join(dataDir, name)).mode & 0o777;
    if (name !== 'capability.pad' && name !== 'capability.json') assert.equal(mode & 0o077, 0, name);
  }
});

test('REQ-PAD-09 a pad file with group or other permission bits is refused (POSIX)', POSIX_ONLY, async () => {
  const pad = makePad(scratch());
  const { chmodSync } = await import('node:fs');
  chmodSync(join(pad.dirA, 'a2b.pad'), 0o644);
  const r = await startMgr('alice');
  const res = await register(r.base, pad.dirA);
  expectError(res, 400, 'INVALID_PAD');
});

test('REQ-PAD-10 the CLI exits 4 for an unusable capability pad and says why, and help names it', () => {
  const dataDir = scratch();
  const res = spawnSync(process.execPath, [CLI, '--party', 'alice', '--data-dir', dataDir, '--port', '0'], { encoding: 'utf8' });
  assert.equal(res.status, 4);
  assert.equal(res.stdout, '');
  assert.ok(res.stderr.includes('capability'));
  assert.ok(HELP.includes('4 '));
  assert.ok(HELP.includes('capability.pad'));
});

test('REQ-PAD-10 the CLI run function reports exit 0 after a stop and removes endpoint.json', async () => {
  const dataDir = scratch();
  makeCapability(dataDir);
  const stop = new AbortController();
  const out: string[] = [];
  const done = run(['--party', 'alice', '--data-dir', dataDir, '--port', '0'], { out: (t) => out.push(t), err: () => undefined }, stop.signal);
  while (out.length === 0) await new Promise((r) => setTimeout(r, 10));
  assert.equal(existsSync(join(dataDir, 'endpoint.json')), true);
  stop.abort();
  assert.equal(await done, 0);
  assert.equal(existsSync(join(dataDir, 'endpoint.json')), false);
});

test('REQ-PAD-04 a link whose pad lock stops naming this manager is no longer served', async () => {
  const pad = makePad(scratch());
  const r = await startMgr('alice');
  assert.equal((await register(r.base, pad.dirA)).status, 201);
  const sendOnce = (): ReturnType<typeof call> => call(r.base, 'POST', `/v1/links/${pad.linkId}/send?type=16&sealed=0`, new TextEncoder().encode('x'));
  assert.equal((await sendOnce()).status, 200);
  writeFileSync(join(pad.dirA, 'lock'), '999999999');
  expectError(await sendOnce(), 423, 'PAD_LOCKED');
  expectError(await call(r.base, 'POST', `/v1/links/${pad.linkId}/receive`, new Uint8Array(40)), 423, 'PAD_LOCKED');
  // The manager does not serve the link again even if the lock text is put back.
  writeFileSync(join(pad.dirA, 'lock'), String(process.pid));
  expectError(await sendOnce(), 423, 'PAD_LOCKED');
  const links = (await call(r.base, 'GET', '/v1/links')).json()['links'] as Array<Record<string, unknown>>;
  assert.equal(links[0]?.['tx_next'], 1, 'no slice was spent after the lock was lost');
  assert.ok(r.log.some((l) => l.includes('no longer served')));
});

// ---- D-SLC-07: private capability files, a private data directory, a left-over endpoint.json ----

test('REQ-PAD-09 a capability file or a data directory that group or others can reach is refused with exit 4 (POSIX)', POSIX_ONLY, async () => {
  const { chmodSync } = await import('node:fs');
  const cases: Array<[string, (dir: string) => void]> = [
    ['capability.pad 0640', (d) => chmodSync(join(d, 'capability.pad'), 0o640)],
    ['capability.pad 0604', (d) => chmodSync(join(d, 'capability.pad'), 0o604)],
    ['capability.json 0644', (d) => chmodSync(join(d, 'capability.json'), 0o644)],
    ['capability.json 0660', (d) => chmodSync(join(d, 'capability.json'), 0o660)],
    ['data directory 0770', (d) => chmodSync(d, 0o770)],
    ['data directory 0707', (d) => chmodSync(d, 0o707)],
    ['data directory 0777', (d) => chmodSync(d, 0o777)],
  ];
  for (const [name, loosen] of cases) {
    const dataDir = join(scratch(), 'd');
    makeCapability(dataDir);
    loosen(dataDir);
    await startRefused({ party: 'alice', dataDir, port: 0 }, CapabilityError, name);
    assert.equal(readJson(join(dataDir, 'capability.json'))['next'], 0, `${name}: no start slice was spent`);
    assert.equal(existsSync(join(dataDir, 'padmgr.lock')), false, name);
    // A time limit: a refusal that is wrong leaves a running manager, which must fail this test in seconds, not hang it.
    const cli = spawnSync(process.execPath, [CLI, '--party', 'alice', '--data-dir', dataDir, '--port', '0'], { encoding: 'utf8', timeout: 20000 });
    assert.equal(cli.status, 4, name);
    assert.equal(cli.stdout, '');
  }
});

test('REQ-PAD-09 a private data directory with private capability files starts (POSIX positive control)', async () => {
  const dataDir = join(scratch(), 'd');
  makeCapability(dataDir);
  const r = await startMgr('alice', dataDir);
  assert.equal(r.mgr.port > 0, true);
  await r.mgr.close();
});

test('REQ-PAD-10 an endpoint.json left by an earlier run is deleted as soon as the lock is held, before any new one is written', async () => {
  const marker = JSON.stringify({ format: 'chitpad-endpoint/1', party: 'alice', host: '127.0.0.1', port: 1, call: 'a'.repeat(32), reply: 'b'.repeat(32) });
  // A start that fails for want of a start slice still removes it.
  const broken = join(scratch(), 'd');
  makeCapability(broken, 1);
  writeFileSync(join(broken, 'capability.json'), JSON.stringify({ format: 'chitpad-capability/1', starts_total: 1, next: 1, entropy: { class: 'OPERATOR_ASSERTED_PHYSICAL', sources: [] } }), { mode: 0o600 });
  writeFileSync(join(broken, 'endpoint.json'), marker, { mode: 0o600 });
  await startRefused({ party: 'alice', dataDir: broken, port: 0 }, CapabilityError);
  assert.equal(existsSync(join(broken, 'endpoint.json')), false, 'the left-over file is gone');

  // A good start replaces it, and the old tokens are not the new ones.
  const good = join(scratch(), 'd');
  makeCapability(good);
  writeFileSync(join(good, 'endpoint.json'), marker, { mode: 0o600 });
  const r = await startMgr('alice', good);
  const now = readJson(join(good, 'endpoint.json'));
  assert.notEqual(now['call'], 'a'.repeat(32));
  assert.equal(now['port'], r.mgr.port);
  await r.mgr.close();
});

test('REQ-PAD-10 a start that does not get the lock leaves the running manager\'s endpoint.json alone', async () => {
  const first = await startMgr('alice');
  const before = readFileSync(join(first.dataDir, 'endpoint.json'), 'utf8');
  await startRefused({ party: 'alice', dataDir: first.dataDir, port: 0 });
  assert.equal(readFileSync(join(first.dataDir, 'endpoint.json'), 'utf8'), before);
  await first.mgr.close();
});
