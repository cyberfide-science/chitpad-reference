// The chitpad command line over HTTP: real client CLI, real witness servers, FAKE pad managers (the contract over
// the link engine in memory). The real pad managers and real processes are @qa's (step B4).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ENTROPY_CLASS_UNKNOWN_WARNING, PLACEHOLDER_ENTROPY_WARNING } from '@chitpad/link';
import { acquireLock } from '@chitpad/local';
import { run } from '../src/cli.ts';
import { isFullyQualified } from '../src/state.ts';
import { HttpPadPort } from '../../witness/src/node/http-pad.ts';
import { FileRecordStore } from '../../witness/src/node/files.ts';
import { createWitnessServer, listen } from '../../witness/src/node/server.ts';
import { untilFetchable } from '../../link/test/ports.ts';
import { startFakePadmgr } from '../../witness/test/fake-padmgr.ts';
import type { FakePadmgr } from '../../witness/test/fake-padmgr.ts';
import { Network, seededBytes } from '../../witness/test/support.ts';

const WITNESSES = ['w1', 'w2', 'w3', 'w4', 'w5'];
// Every directory a test makes is removed once the file's tests have run, whether they passed or failed (D-SLC-19, A5).
const made: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-cli-'));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Cli {
  code: number;
  json: Record<string, unknown> | null;
  stdout: string[];
  stderr: string[];
}

async function chitpad(argv: string[]): Promise<Cli> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await run(argv, { out: (t) => stdout.push(t), err: (t) => stderr.push(t) });
  const text = stdout.join('');
  const json = text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : null;
  return { code, json, stdout, stderr };
}

async function world() {
  const net = new Network(['alice', 'bob'], WITNESSES);
  const closers: (() => Promise<void> | void)[] = [];
  const padmgrDir = new Map<string, string>();
  const padmgrs = new Map<string, FakePadmgr>();
  for (const party of ['alice', 'bob', ...WITNESSES]) {
    const padmgr = await startFakePadmgr(net.pad(party));
    padmgrDir.set(party, padmgr.dir);
    padmgrs.set(party, padmgr);
    closers.push(() => padmgr.close());
  }
  const witnessUrl = new Map<string, string>();
  for (const w of WITNESSES) {
    const server = createWitnessServer({
      witness: w,
      pad: new HttpPadPort(padmgrDir.get(w) as string),
      records: new FileRecordStore(join(scratch(), 'records')),
      enrollment: net.rig(w).enrollment,
      now: () => '2026-12-05T00:00:00Z',
      log: () => undefined,
    });
    const port = await untilFetchable(() => listen(server, 0), () => new Promise<void>((done) => server.close(() => done())));
    witnessUrl.set(w, `http://127.0.0.1:${port}`);
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  const dirs = new Map<string, string>();
  for (const person of ['alice', 'bob']) {
    const dir = scratch();
    dirs.set(person, dir);
    writeFileSync(
      join(dir, 'client.json'),
      JSON.stringify({
        party: person,
        padmgr_dir: padmgrDir.get(person),
        witnesses: WITNESSES.map((w) => ({ id: w, url: witnessUrl.get(w), link_id: net.linkId(person, w) })),
      }),
    );
  }
  return { net, dirs, witnessUrl, padmgrs, close: async () => { for (const c of closers) await c(); } };
}

test('The whole slice through the command line', async () => {
  const w = await world();
  try {
    const a = ['--data-dir', w.dirs.get('alice') as string];
    const b = ['--data-dir', w.dirs.get('bob') as string];

    const help = await chitpad(['--help']);
    assert.equal(help.code, 0);
    assert.equal((await chitpad([])).code, 2);

    const status = await chitpad(['status', ...a]);
    assert.equal(status.code, 0);
    assert.equal(status.json?.party, 'alice');
    assert.equal((status.json?.links as unknown[]).length, 5);

    for (const who of [a, b]) {
      const enrolled = await chitpad(['enroll-confirm', ...who]);
      assert.equal(enrolled.code, 0);
      assert.equal((enrolled.json?.witnesses as { enrolled: boolean }[]).filter((x) => x.enrolled).length, 5);
      assert.ok(enrolled.stderr.join('').includes(PLACEHOLDER_ENTROPY_WARNING), 'the placeholder warning goes to stderr');
    }

    const opened = await chitpad(['auth-open', '--prover', 'alice', ...b]);
    assert.equal(opened.code, 0);
    assert.deepEqual(Object.keys(opened.json ?? {}), ['session', 'opened', 'witnesses', 'suspect_clone']);
    assert.deepEqual([opened.json?.session, opened.json?.opened], ['bob:1', 5]);
    assert.deepEqual((opened.json?.witnesses as { id: string; result: string }[]).map((x) => [x.id, x.result]), WITNESSES.map((x) => [x, 'OPENED']));
    assert.deepEqual(opened.json?.suspect_clone, []);
    assert.equal((await chitpad(['auth-assert', '--verifier', 'bob', '--session', 'bob:1', ...a])).code, 0);
    const checked = await chitpad(['auth-check', '--session', 'bob:1', ...b]);
    assert.equal(checked.code, 0);
    assert.deepEqual([checked.json?.result, checked.json?.vouches], ['AUTHENTICATED', 5]);
    const reused = await chitpad(['auth-check', '--session', 'bob:1', ...b]);
    assert.deepEqual([reused.code, reused.json?.result], [1, 'NOT_AUTHENTICATED']);

    const dir = scratch();
    const docPath = join(dir, 'd.bin');
    const doc = seededBytes(2000, 99);
    writeFileSync(docPath, doc);
    const signed = await chitpad(['sign', '--counterparty', 'bob', '--doc', docPath, ...a]);
    assert.equal(signed.code, 0);
    assert.deepEqual([signed.json?.act_id, signed.json?.recorded], ['alice:1', 5]);

    const outPath = join(dir, 'out.bin');
    const verified = await chitpad(['verify', '--signer', 'alice', '--act', 'alice:1', '--out', outPath, ...b]);
    assert.equal(verified.code, 0);
    assert.deepEqual([verified.json?.result, verified.json?.receipts, verified.json?.conflict_seen], ['CONFIRMED', 5, false]);
    assert.deepEqual(new Uint8Array(readFileSync(outPath)), doc);

    const upheld = await chitpad(['dispute', '--signer', 'alice', '--act', 'alice:1', '--doc', docPath, ...b]);
    assert.deepEqual([upheld.code, upheld.json?.result, upheld.json?.match], [0, 'UPHELD', 5]);

    const otherPath = join(dir, 'other.bin');
    writeFileSync(otherPath, seededBytes(2000, 100));
    const refuted = await chitpad(['dispute', '--signer', 'alice', '--act', 'alice:1', '--doc', otherPath, ...a]);
    assert.deepEqual([refuted.code, refuted.json?.result, refuted.json?.match], [1, 'REFUTED', 0]);

    // Every command prints exactly one JSON object on stdout.
    for (const r of [status, signed, verified, upheld, refuted]) assert.equal(r.stdout.length, 1);
  } finally {
    await w.close();
  }
});

test('Usage and configuration errors exit 2', async () => {
  const dir = scratch();
  assert.equal((await chitpad(['sign', '--counterparty', 'bob'])).code, 2, 'no --data-dir');
  assert.equal((await chitpad(['sign', '--counterparty', 'bob', '--data-dir', dir])).code, 2, 'no client.json');
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: join(dir, 'nowhere'), witnesses: [] }));
  assert.equal((await chitpad(['bogus', '--data-dir', dir])).code, 2);
  assert.equal((await chitpad(['sign', '--counterparty', 'bob', '--doc', join(dir, 'missing'), '--data-dir', dir])).code, 2);
  assert.equal((await chitpad(['sign', '--nonsense', '--data-dir', dir])).code, 2);
  assert.equal((await chitpad(['link', '--data-dir', dir])).code, 2);
});

test('link add registers the pad and records the witness link id', async () => {
  const w = await world();
  try {
    const dir = scratch();
    const padmgrDir = (JSON.parse(readFileSync(join(w.dirs.get('alice') as string, 'client.json'), 'utf8')) as { padmgr_dir: string }).padmgr_dir;
    writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: padmgrDir, witnesses: [] }));
    const needsUrl = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--data-dir', dir]);
    assert.equal(needsUrl.code, 2);
    const added = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', w.witnessUrl.get('w1') as string, '--data-dir', dir]);
    assert.deepEqual([added.code, added.json], [0, { link_id: 'alice.w1.1', peer: 'w1' }]);
    const config = JSON.parse(readFileSync(join(dir, 'client.json'), 'utf8')) as { witnesses: { id: string; link_id: string }[] };
    assert.deepEqual(config.witnesses.map((x) => [x.id, x.link_id]), [['w1', 'alice.w1.1']]);
    const refused = await chitpad(['link', 'add', '--pad-dir', 'nobody.w1.1', '--data-dir', dir]);
    assert.deepEqual([refused.code, refused.json?.error], [1, 'INVALID_PAD']);
  } finally {
    await w.close();
  }
});

async function freshAliceDir(w: Awaited<ReturnType<typeof world>>): Promise<string> {
  const dir = scratch();
  const padmgrDir = (JSON.parse(readFileSync(join(w.dirs.get('alice') as string, 'client.json'), 'utf8')) as { padmgr_dir: string }).padmgr_dir;
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: padmgrDir, witnesses: [] }));
  return dir;
}

const witnessesIn = (dir: string) =>
  (JSON.parse(readFileSync(join(dir, 'client.json'), 'utf8')) as { witnesses: { id: string; url: string; link_id: string }[] }).witnesses;

test('link add can be repeated after a failure', async () => {
  const w = await world();
  try {
    const dir = await freshAliceDir(w);
    const url = w.witnessUrl.get('w1') as string;
    const first = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--data-dir', dir]);
    assert.equal(first.code, 2, 'no url for a witness that is not in client.json');
    const second = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', url, '--data-dir', dir]);
    assert.equal(second.code, 0);
    assert.deepEqual(witnessesIn(dir), [{ id: 'w1', url, link_id: 'alice.w1.1' }]);
  } finally {
    await w.close();
  }
});

test('A malformed witness URL is refused before anything is registered', async () => {
  const w = await world();
  try {
    const dir = await freshAliceDir(w);
    const padmgr = w.padmgrs.get('alice') as FakePadmgr;
    for (const bad of ['not a url', 'ftp://127.0.0.1:1', '/relative', 'http:/', 'https://127.0.0.1:1']) {
      const r = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', bad, '--data-dir', dir]);
      assert.equal(r.code, 2, bad);
    }
    assert.equal(padmgr.requests(), 0, 'the pad manager received no request');
    assert.deepEqual(witnessesIn(dir), []);
  } finally {
    await w.close();
  }
});

test('link add: a higher epoch replaces, the same link updates the url, a lower epoch is refused', async () => {
  const w = await world();
  try {
    w.net.link('alice', 'w1', 2, false);
    w.net.link('alice', 'w1', 3, false);
    const dir = await freshAliceDir(w);
    const url = w.witnessUrl.get('w1') as string;
    const add = (id: string, extra: string[] = []) => chitpad(['link', 'add', '--pad-dir', id, ...extra, '--data-dir', dir]);
    assert.equal((await add('alice.w1.2', ['--url', url])).code, 0);
    const other = 'http://127.0.0.1:8';
    assert.equal((await add('alice.w1.2', ['--url', other])).code, 0);
    assert.deepEqual(witnessesIn(dir), [{ id: 'w1', url: other, link_id: 'alice.w1.2' }]);
    assert.equal((await add('alice.w1.2')).code, 0);
    assert.deepEqual(witnessesIn(dir), [{ id: 'w1', url: other, link_id: 'alice.w1.2' }], 'no url given: the old one stays');
    assert.equal((await add('alice.w1.3')).code, 0);
    assert.deepEqual(witnessesIn(dir), [{ id: 'w1', url: other, link_id: 'alice.w1.3' }]);
    const older = await add('alice.w1.2', ['--url', url]);
    assert.deepEqual([older.code, older.json], [1, { error: 'OLDER_EPOCH' }]);
    assert.deepEqual(witnessesIn(dir), [{ id: 'w1', url: other, link_id: 'alice.w1.3' }], 'configuration unchanged');
  } finally {
    await w.close();
  }
});

// ---- D-SLC-05, D-SLC-06: URL rules, the unreadable label, the data directory lock, file modes ----

const ENTROPY_UNKNOWN = ENTROPY_CLASS_UNKNOWN_WARNING;

test('A URL that is not exactly http://127.0.0.1:<port> is refused with exit 2 and no request is made', async () => {
  const w = await world();
  try {
    const padmgr = w.padmgrs.get('alice') as FakePadmgr;
    const base = JSON.parse(readFileSync(join(w.dirs.get('alice') as string, 'client.json'), 'utf8')) as { padmgr_dir: string };
    for (const bad of ['http://localhost:7201', 'http://192.168.1.5:7201', 'https://127.0.0.1:7201', 'http://127.0.0.1', 'http://127.0.0.1:7201/', 'http://127.0.0.1:0', 'http://127.0.0.1:70000', 'http://user@127.0.0.1:7201']) {
      const dir = scratch();
      writeFileSync(
        join(dir, 'client.json'),
        JSON.stringify({ party: 'alice', padmgr_dir: base.padmgr_dir, witnesses: [{ id: 'w1', url: bad, link_id: 'alice.w1.1' }] }),
      );
      for (const command of [['status'], ['enroll-confirm'], ['sign', '--counterparty', 'bob', '--doc', join(dir, 'd.bin')]]) {
        const r = await chitpad([...command, '--data-dir', dir]);
        assert.equal(r.code, 2, `${bad} ${command[0]}`);
      }
    }
    assert.equal(padmgr.requests(), 0, 'no request reached the pad manager');
    const dir = await freshAliceDir(w);
    for (const bad of ['http://localhost:7201', 'http://127.0.0.1', 'http://127.0.0.1:7201/x']) {
      assert.equal((await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', bad, '--data-dir', dir])).code, 2, bad);
    }
    assert.equal(padmgr.requests(), 0);
  } finally {
    await w.close();
  }
});

test('client.json names the pad manager by its data directory: padmgr_url is not accepted', async () => {
  const dir = scratch();
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_url: 'http://127.0.0.1:1', witnesses: [] }));
  const r = await chitpad(['status', '--data-dir', dir]);
  assert.equal(r.code, 2);
  assert.match(r.stderr.join(''), /padmgr_dir/);
});

test('An unreadable entropy label is announced exactly once and the command carries on', async () => {
  const w = await world();
  try {
    const dir = scratch();
    const missing = join(scratch(), 'no-pad-manager');
    writeFileSync(
      join(dir, 'client.json'),
      JSON.stringify({ party: 'alice', padmgr_dir: missing, witnesses: [{ id: 'w1', url: w.witnessUrl.get('w1'), link_id: 'alice.w1.1' }] }),
    );
    const r = await chitpad(['enroll-confirm', '--data-dir', dir]);
    assert.equal(r.stderr.join('').split(ENTROPY_UNKNOWN).length - 1, 1);
    assert.equal(r.stderr.join('').includes(PLACEHOLDER_ENTROPY_WARNING), false);
    assert.equal(r.stdout.length, 1, 'the one JSON object is still printed');
    // A pad manager that answers with the wrong reply token is no answer, so the label is unknown too.
    const alice = w.padmgrs.get('alice') as FakePadmgr;
    alice.mode = 'wrong-reply';
    const again = await chitpad(['enroll-confirm', '--data-dir', w.dirs.get('alice') as string]);
    assert.equal(again.stderr.join('').split(ENTROPY_UNKNOWN).length - 1, 1);
  } finally {
    await w.close();
  }
});

test('REQ-WIT-11 a second command while one holds client.lock exits 3 with CLIENT_BUSY and takes no sequence', async () => {
  const w = await world();
  try {
    const dir = w.dirs.get('alice') as string;
    const held = acquireLock(join(dir, 'client.lock'));
    const r = await chitpad(['auth-open', '--prover', 'bob', '--data-dir', dir]);
    assert.equal(r.code, 3);
    assert.deepEqual(r.json, { error: 'CLIENT_BUSY' });
    assert.equal(existsSync(join(dir, 'seq.json')), false, 'no sequence was taken');
    held.release();
    assert.equal((await chitpad(['auth-open', '--prover', 'bob', '--data-dir', dir])).code, 0);
    assert.equal(existsSync(join(dir, 'client.lock')), false, 'the lock is released when the command ends');
    // --help never takes it.
    const again = acquireLock(join(dir, 'client.lock'));
    assert.equal((await chitpad(['--help'])).code, 0);
    assert.equal((await chitpad(['status', '--help', '--data-dir', dir])).code, 0);
    again.release();
  } finally {
    await w.close();
  }
});

test('REQ-WIT-11 of several commands started together, session ids never repeat and the others exit 3', async () => {
  const w = await world();
  try {
    const dir = w.dirs.get('bob') as string;
    const results = await Promise.all(Array.from({ length: 8 }, () => chitpad(['auth-open', '--prover', 'alice', '--data-dir', dir])));
    // Those that did not exit 3 ran: each took its own session id (REQ-WIT-11, D-SLC-19).
    const done = results.filter((r) => r.code !== 3);
    assert.ok(done.length >= 1);
    for (const r of done) assert.equal(typeof r.json?.session, 'string');
    assert.equal(new Set(done.map((r) => r.json?.session)).size, done.length);
    for (const r of results) if (r.code === 3) assert.deepEqual(r.json, { error: 'CLIENT_BUSY' });
    const later = await chitpad(['auth-open', '--prover', 'alice', '--data-dir', dir]);
    assert.equal(later.code, 0);
    assert.equal(done.map((r) => r.json?.session).includes(later.json?.session), false);
  } finally {
    await w.close();
  }
});

test('REQ-WIT-11 a stale client.lock does not block', async () => {
  const w = await world();
  try {
    const dir = w.dirs.get('alice') as string;
    const dead = spawn(process.execPath, ['-e', '0']);
    await new Promise((done) => dead.once('exit', done));
    writeFileSync(join(dir, 'client.lock'), String(dead.pid));
    const r = await chitpad(['status', '--data-dir', dir]);
    assert.equal(r.code, 0);
    assert.match(r.stderr.join(''), /stale lock/);
  } finally {
    await w.close();
  }
});

test('REQ-PAD-09 client state is private', async () => {
  const w = await world();
  try {
    const dir = join(scratch(), 'client-data');
    mkdirSync(dir, { mode: 0o755 });
    const aliceConfig = JSON.parse(readFileSync(join(w.dirs.get('alice') as string, 'client.json'), 'utf8')) as { padmgr_dir: string };
    writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: aliceConfig.padmgr_dir, witnesses: [] }));
    assert.equal((await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', w.witnessUrl.get('w1') as string, '--data-dir', dir])).code, 0);
    // One witness link: the opening reaches one witness, fewer than Q_AUTH, so the command exits 1 (D-SLC-19).
    const oneLink = await chitpad(['auth-open', '--prover', 'bob', '--data-dir', dir]);
    assert.equal(oneLink.code, 1);
    assert.equal(oneLink.json?.opened, 1);
    const posix = process.platform !== 'win32';
    for (const name of ['client.json', 'seq.json', 'sessions.json']) {
      assert.equal(existsSync(join(dir, name)), true, name);
      if (posix) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name);
    }
    const fresh = join(scratch(), 'made-by-chitpad');
    await chitpad(['status', '--data-dir', fresh]);
    assert.equal(existsSync(fresh), true);
    if (posix) assert.equal(statSync(fresh).mode & 0o077, 0, 'a data directory the client creates is 0700');
  } finally {
    await w.close();
  }
});

// ---- D-SLC-07: absolute padmgr_dir, prove first, the directory refusal ----

test('REQ-PAD-10 a relative padmgr_dir is a configuration error: exit 2 before any request', async () => {
  const w = await world();
  try {
    const dir = scratch();
    const alice = w.padmgrs.get('alice') as FakePadmgr;
    const before = alice.requests();
    for (const relative of ['padmgr', './padmgr', '../padmgr', 'a/b']) {
      writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: relative, witnesses: [] }));
      const r = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', w.witnessUrl.get('w1') as string, '--data-dir', dir]);
      assert.equal(r.code, 2, relative);
      assert.match(r.stderr.join(''), /padmgr_dir.*absolute/, relative);
      assert.equal(existsSync(join(dir, 'client.lock')), false, 'refused before the lock');
    }
    assert.equal(alice.requests(), before, 'no request reached any pad manager');
  } finally {
    await w.close();
  }
});

test('REQ-PAD-10 a process on a dead pad manager\'s port receives no request body from the client', async () => {
  const { createServer } = await import('node:http');
  const seen: Array<{ method: string; bytes: number }> = [];
  const impostor = createServer((req, res) => {
    let bytes = 0;
    req.on('data', (c: Buffer) => (bytes += c.length));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', bytes });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"links":[]}');
    });
  });
  const port = await untilFetchable(
    () => new Promise<number>((done) => impostor.listen(0, '127.0.0.1', () => done((impostor.address() as { port: number }).port))),
    () => new Promise<void>((done) => impostor.close(() => done())),
  );
  try {
    const padmgrDir = scratch();
    writeFileSync(
      join(padmgrDir, 'endpoint.json'),
      JSON.stringify({ format: 'chitpad-endpoint/1', party: 'alice', host: '127.0.0.1', port, call: '1'.repeat(32), reply: '2'.repeat(32) }),
      { mode: 0o600 },
    );
    const dir = scratch();
    writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: padmgrDir, witnesses: [] }));
    const r = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', 'http://127.0.0.1:8', '--data-dir', dir]);
    assert.notEqual(r.code, 0);
    assert.equal(r.json?.error, 'PADMGR_UNAVAILABLE');
    assert.ok(seen.length >= 1);
    assert.deepEqual(seen.filter((s) => s.bytes > 0), [], 'the impostor received no body');
  } finally {
    impostor.closeAllConnections();
    impostor.close();
  }
});

test('REQ-PAD-09 a data directory that group or others can write is refused with exit 2 (POSIX)', { skip: process.platform === 'win32' ? 'file modes exist only on POSIX' : false }, async () => {
  const dir = join(scratch(), 'client-data');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: scratch(), witnesses: [] }), { mode: 0o600 });
  const { chmodSync } = await import('node:fs');
  for (const mode of [0o770, 0o707, 0o777]) {
    chmodSync(dir, mode);
    const r = await chitpad(['status', '--data-dir', dir]);
    assert.equal(r.code, 2, mode.toString(8));
    assert.match(r.stderr.join(''), /writable by group or others/);
    assert.equal(existsSync(join(dir, 'client.lock')), false);
  }
  chmodSync(dir, 0o700);
  assert.notEqual((await chitpad(['status', '--data-dir', dir])).code, 2, 'a private directory is accepted');
});

// ---- D-SLC-08: fully qualified padmgr_dir, and no witness URL on a port fetch refuses ----

test('REQ-PAD-10 isFullyQualified: a drive, colon and separator or a UNC path on Windows; a leading / on POSIX', () => {
  const windows: Array<[string, boolean]> = [
    [String.raw`C:\padmgr`, true],
    ['c:/padmgr', true],
    [String.raw`D:\a\b`, true],
    [String.raw`\\server\share\padmgr`, true],
    [String.raw`\\server\share`, true],
    ['/padmgr', false],
    [String.raw`\padmgr`, false],
    ['C:padmgr', false],
    ['C:', false],
    ['padmgr', false],
    [String.raw`.\padmgr`, false],
    [String.raw`..\padmgr`, false],
    [String.raw`\\server`, false],
    [String.raw`\\?\C:\padmgr`, false],
    ['', false],
  ];
  for (const [path, want] of windows) assert.equal(isFullyQualified(path, 'win32'), want, `win32 ${path}`);
  const posix: Array<[string, boolean]> = [['/padmgr', true], ['/', true], ['padmgr', false], ['./padmgr', false], ['../padmgr', false], [String.raw`C:\padmgr`, false], ['', false]];
  for (const [path, want] of posix) assert.equal(isFullyQualified(path, 'linux'), want, `linux ${path}`);
});

test('REQ-WIT-09 a padmgr_dir that is not fully qualified is exit 2 with no request, on this platform', async () => {
  const w = await world();
  try {
    const dir = scratch();
    const alice = w.padmgrs.get('alice') as FakePadmgr;
    const bad = process.platform === 'win32' ? ['/padmgr', String.raw`\padmgr`, 'C:padmgr', 'padmgr'] : ['padmgr', './padmgr', '../padmgr'];
    for (const value of bad) {
      writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: 'alice', padmgr_dir: value, witnesses: [] }));
      const r = await chitpad(['status', '--data-dir', dir]);
      assert.equal(r.code, 2, value);
      assert.match(r.stderr.join(''), /padmgr_dir/, value);
    }
    assert.equal(alice.requests(), 0);
  } finally {
    await w.close();
  }
});

test('REQ-WIT-09 a witness URL on a port that fetch refuses is exit 2 with no request, in client.json and in --url', async () => {
  const w = await world();
  try {
    const dir = await freshAliceDir(w);
    const padmgr = w.padmgrs.get('alice') as FakePadmgr;
    for (const port of [6000, 10080, 1, 6697]) {
      const r = await chitpad(['link', 'add', '--pad-dir', 'alice.w1.1', '--url', `http://127.0.0.1:${port}`, '--data-dir', dir]);
      assert.equal(r.code, 2, `--url ${port}`);
    }
    assert.equal(padmgr.requests(), 0, 'the pad manager received no request');
    const config = JSON.parse(readFileSync(join(dir, 'client.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'client.json'), JSON.stringify({ ...config, witnesses: [{ id: 'w1', url: 'http://127.0.0.1:6000', link_id: 'alice.w1.1' }] }));
    const r = await chitpad(['status', '--data-dir', dir]);
    assert.equal(r.code, 2);
    assert.match(r.stderr.join(''), /witness w1/);
    assert.equal(padmgr.requests(), 0);
  } finally {
    await w.close();
  }
});

test('enroll-confirm takes a new hello value on every run and keeps it in seq.json', async () => {
  const w = await world();
  try {
    const dir = w.dirs.get('alice') as string;
    const hello = () => (JSON.parse(readFileSync(join(dir, 'seq.json'), 'utf8')) as { hello: number }).hello;
    assert.equal((await chitpad(['enroll-confirm', '--data-dir', dir])).code, 0);
    assert.equal(hello(), 2);
    assert.equal((await chitpad(['enroll-confirm', '--data-dir', dir])).code, 0);
    assert.equal(hello(), 3);
  } finally {
    await w.close();
  }
});

test('REQ-WIT-12 a req that is not a non-negative integer makes every command that takes a sequence exit 2 before any frame (A-am3)', async () => {
  const w = await world();
  try {
    const dir = w.dirs.get('bob') as string;
    const doc = join(scratch(), 'd.bin');
    writeFileSync(doc, seededBytes(10, 1));
    writeFileSync(join(dir, 'seq.json'), '{"act": 0, "session": 0, "hello": 1, "req": "x"}');
    writeFileSync(join(dir, 'sessions.json'), '{"bob:1": "alice"}');
    const txBefore = WITNESSES.map((x) => w.net.pad('bob').tx(w.net.linkId('bob', x)));
    const d = ['--data-dir', dir];
    const taking = [
      ['sign', '--counterparty', 'alice', '--doc', doc],
      ['auth-open', '--prover', 'alice'],
      ['enroll-confirm'],
      ['auth-assert', '--verifier', 'alice', '--session', 'alice:1'],
      ['auth-check', '--session', 'bob:1'],
      ['verify', '--signer', 'alice', '--act', 'alice:1'],
      ['dispute', '--signer', 'alice', '--act', 'alice:1', '--doc', doc],
    ];
    for (const argv of taking) assert.equal((await chitpad([...argv, ...d])).code, 2, argv[0]);
    assert.deepEqual(WITNESSES.map((x) => w.net.pad('bob').tx(w.net.linkId('bob', x))), txBefore, 'no frame was built');
    // Commands that take no sequence value do not read seq.json.
    assert.equal((await chitpad(['status', ...d])).code, 0);
    assert.equal((await chitpad(['auth-check', '--session', 'bob:9', ...d])).code, 1, 'a session that is not open');
  } finally {
    await w.close();
  }
});
