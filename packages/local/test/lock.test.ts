// REQ-PAD-04 (D-SLC-05): the lock procedure. Moved from the pad manager package; the tests that start a
// pad manager stay there.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { acquireLock, isProcessAlive, LockedError } from '../src/index.ts';

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'chitpad-local-'));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A process id that belonged to a process that has since exited. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(r.pid > 0);
  assert.equal(isProcessAlive(r.pid), false);
  return r.pid;
}

test('REQ-PAD-04 a lock is exclusive and names its owner', () => {
  const path = join(scratch(), 'lock');
  const lock = acquireLock(path);
  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
  assert.equal(lock.holds(), true);
  assert.throws(() => acquireLock(path), LockedError);
  lock.release();
  assert.equal(existsSync(path), false);
});

test('REQ-PAD-09 a lock file has mode 0600 (POSIX)', { skip: process.platform === 'win32' ? 'file modes exist only on POSIX' : false }, () => {
  const path = join(scratch(), 'lock');
  acquireLock(path);
  assert.equal(existsSync(path), true);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('REQ-PAD-04 a lock held by another live process is refused', async () => {
  const path = join(scratch(), 'lock');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    assert.ok(child.pid !== undefined);
    writeFileSync(path, String(child.pid));
    assert.throws(() => acquireLock(path), (e: unknown) => e instanceof LockedError && e.pid === child.pid);
  } finally {
    child.kill();
    await new Promise((done) => child.once('exit', done));
  }
});

test('REQ-PAD-04 a stale lock is replaced, never deleted, and the takeover file is gone afterwards', () => {
  const path = join(scratch(), 'lock');
  const dead = deadPid();
  writeFileSync(path, String(dead));
  const told: number[] = [];
  const lock = acquireLock(path, process.pid, (p) => told.push(p));
  assert.deepEqual(told, [dead]);
  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
  assert.equal(existsSync(`${path}.takeover`), false);
  assert.equal(lock.holds(), true);
  lock.release();
});

test('REQ-PAD-04 a lock file with empty or unreadable content counts as held and is left untouched', () => {
  for (const content of ['', 'not a pid', '12abc', ' ']) {
    const path = join(scratch(), 'lock');
    writeFileSync(path, content);
    assert.throws(() => acquireLock(path), LockedError, JSON.stringify(content));
    assert.equal(readFileSync(path, 'utf8'), content);
    assert.equal(existsSync(`${path}.takeover`), false);
  }
});

test('REQ-PAD-04 a takeover in progress by another process makes this one fail and leaves the lock alone', () => {
  const path = join(scratch(), 'lock');
  const dead = deadPid();
  writeFileSync(path, String(dead));
  writeFileSync(`${path}.takeover`, String(process.pid));
  assert.throws(() => acquireLock(path), LockedError);
  assert.equal(readFileSync(path, 'utf8'), String(dead));
  assert.equal(existsSync(`${path}.takeover`), true, 'the other process owns that file');
});

test('REQ-PAD-04 the takeover file is removed even when the takeover fails part way', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(deadPid()));
  assert.throws(
    () =>
      acquireLock(path, process.pid, () => {
        throw new Error('stop here');
      }),
    /stop here/,
  );
  assert.equal(existsSync(`${path}.takeover`), false);
});

test('REQ-PAD-04 holds() is false once the lock names another process, and release leaves it alone', () => {
  const path = join(scratch(), 'lock');
  const lock = acquireLock(path);
  const other = deadPid();
  writeFileSync(path, String(other));
  assert.equal(lock.holds(), false);
  lock.release();
  assert.equal(readFileSync(path, 'utf8'), String(other));
});

test('REQ-PAD-04 holds() is false when the lock file is gone or empty', () => {
  const path = join(scratch(), 'lock');
  const lock = acquireLock(path);
  writeFileSync(path, '');
  assert.equal(lock.holds(), false);
  rmSync(path);
  assert.equal(lock.holds(), false);
});

const CHILD = `
import { acquireLock } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
try { acquireLock(process.argv[1]); process.stdout.write('won'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); }
catch { process.stdout.write('lost'); }
`;

for (const state of ['no lock', 'a lock naming a dead process']) {
  test(`REQ-PAD-04 of eight processes started together, exactly one takes the lock (${state})`, async () => {
    const path = join(scratch(), 'lock');
    if (state !== 'no lock') writeFileSync(path, String(deadPid()));
    // The winner holds the lock until its stdin closes, so a late starter can never find it stale.
    const children: ChildProcess[] = [];
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        new Promise<string>((done) => {
          const c = spawn(process.execPath, ['--input-type=module', '-e', CHILD, path], { stdio: ['pipe', 'pipe', 'inherit'] });
          children.push(c);
          let out = '';
          c.stdout.on('data', (d) => {
            out += String(d);
            if (out === 'won' || out === 'lost') done(out);
          });
          c.once('exit', () => done(out));
        }),
      ),
    );
    for (const c of children) c.stdin?.end();
    await Promise.all(children.map((c) => (c.exitCode !== null ? undefined : new Promise((done) => c.once('exit', done)))));
    assert.equal(results.filter((r) => r === 'won').length, 1, results.join(','));
    assert.equal(results.filter((r) => r === 'lost').length, 7, results.join(','));
  });
}

test('REQ-PAD-04 a takeover file left by a crash fails the takeover and the error names the file and what to do', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(deadPid()));
  writeFileSync(`${path}.takeover`, String(deadPid()));
  assert.throws(
    () => acquireLock(path),
    (e: unknown) =>
      e instanceof LockedError &&
      e.takeoverFile === `${path}.takeover` &&
      e.message.includes(`${path}.takeover`) &&
      /remove .* by hand/i.test(e.message),
  );
  // It is not treated as stale: the lock and the takeover file are untouched.
  assert.equal(existsSync(`${path}.takeover`), true);
  assert.notEqual(readFileSync(path, 'utf8'), String(process.pid));
});

test('REQ-PAD-04 the ordinary held and empty cases do not mention a takeover file', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, '');
  assert.throws(() => acquireLock(path), (e: unknown) => e instanceof LockedError && e.takeoverFile === null && !/takeover/.test(e.message));
});
