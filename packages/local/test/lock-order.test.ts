// REQ-PAD-04: the order of events in a takeover, and a rename that fails because another process has the lock open.
// Each test injects the file operations (LockFs) so the order is fixed, not left to a race.
import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { acquireLock, LockedError } from '../src/index.ts';
import type { LockFs } from '../src/index.ts';

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'chitpad-lockorder-'));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A pid that is certainly dead, and the pid of this (live) test process. */
const DEAD = 2_000_000_000;
const LIVE = process.pid;
const ME = 4242;

const real: LockFs = {
  openSync: realFs.openSync,
  closeSync: realFs.closeSync,
  writeSync: realFs.writeSync,
  readFileSync: realFs.readFileSync,
  renameSync: realFs.renameSync,
  unlinkSync: realFs.unlinkSync,
};

/** A pause that does nothing: the tests that make a sharing error happen do not wait for it. */
const noPause = (): void => undefined;

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test(`REQ-PAD-04 a rename refused with ${code} while another process took the lock is reported held, not leaked`, () => {
    const path = join(scratch(), 'lock');
    writeFileSync(path, String(DEAD));
    // The other process wins: it has the lock open, and writes its own id over the stale one.
    const fs: LockFs = {
      ...real,
      renameSync: () => {
        writeFileSync(path, String(LIVE));
        throw errno(code);
      },
    };
    assert.throws(
      () => acquireLock(path, ME, undefined, fs, noPause),
      (e: unknown) => e instanceof LockedError && e.pid === LIVE,
    );
    assert.equal(readFileSync(path, 'utf8'), String(LIVE), 'the winner keeps the lock');
    assert.equal(existsSync(`${path}.takeover`), false, 'the takeover file is removed');
    assert.equal(existsSync(`${path}.${ME}.tmp`), false, 'the temporary file is removed');
  });
}

test('REQ-PAD-04 a rename that keeps failing ends as held (LockedError), never as the OS error', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  let renames = 0;
  const fs: LockFs = {
    ...real,
    renameSync: () => {
      renames++;
      throw errno('EPERM');
    },
  };
  assert.throws(() => acquireLock(path, ME, undefined, fs, noPause), LockedError);
  assert.ok(renames >= 1);
  assert.equal(readFileSync(path, 'utf8'), String(DEAD), 'the stale lock was not deleted');
  assert.equal(existsSync(`${path}.takeover`), false);
});

test('REQ-PAD-04 a transient rename refusal is re-checked and the takeover then succeeds', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  let first = true;
  const fs: LockFs = {
    ...real,
    renameSync: (a, b) => {
      if (first) {
        first = false;
        throw errno('EBUSY');
      }
      real.renameSync(a, b);
    },
  };
  const lock = acquireLock(path, ME, undefined, fs, noPause);
  assert.equal(readFileSync(path, 'utf8'), String(ME));
  assert.equal(lock.holds(), true);
});

test('REQ-PAD-04 any other rename error is not swallowed', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  const fs: LockFs = {
    ...real,
    renameSync: () => {
      throw errno('EIO');
    },
  };
  assert.throws(() => acquireLock(path, ME, undefined, fs, noPause), (e: unknown) => (e as NodeJS.ErrnoException).code === 'EIO');
});

test('REQ-PAD-04 the lock is never deleted during a takeover: it exists at every step until the rename', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  const unlinked: string[] = [];
  const presentAtRename: boolean[] = [];
  const fs: LockFs = {
    ...real,
    unlinkSync: (p) => {
      unlinked.push(String(p));
      real.unlinkSync(p);
    },
    renameSync: (a, b) => {
      presentAtRename.push(existsSync(path));
      real.renameSync(a, b);
    },
  };
  acquireLock(path, ME, undefined, fs, noPause);
  assert.deepEqual(presentAtRename, [true], 'the stale lock is still in place when the rename happens');
  assert.equal(unlinked.includes(path), false, 'the lock file itself was never unlinked');
  assert.equal(readFileSync(path, 'utf8'), String(ME));
});

test('REQ-PAD-04 the lock is read again after the takeover file is created, and a changed lock aborts the takeover', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  const reads: string[] = [];
  let told = 0;
  const fs: LockFs = {
    ...real,
    readFileSync: ((p: realFs.PathOrFileDescriptor, o?: unknown) => {
      reads.push(String(p));
      return real.readFileSync(p, o as BufferEncoding);
    }) as LockFs['readFileSync'],
    openSync: ((p: realFs.PathLike, flags: realFs.OpenMode, mode?: realFs.Mode) => {
      const fd = real.openSync(p, flags, mode);
      // Right after this process holds the takeover file, another process finishes its own takeover.
      if (String(p).endsWith('.takeover')) writeFileSync(path, String(LIVE));
      return fd;
    }) as LockFs['openSync'],
  };
  assert.throws(
    () => acquireLock(path, ME, () => told++, fs),
    (e: unknown) => e instanceof LockedError && e.pid === LIVE,
  );
  assert.equal(told, 0, 'no stale notice for a lock that was no longer stale');
  assert.equal(readFileSync(path, 'utf8'), String(LIVE), 'the new owner keeps the lock');
  assert.ok(reads.filter((p) => p === path).length >= 2, 'the lock was read before and after taking the takeover file');
});

// D-SLC-13: sharing errors end an attempt; the next attempt judges the lock afresh.
const PAUSES = [1, 2, 4, 8, 16, 32, 64, 128, 200, 200, 200];

test('REQ-PAD-04 a creation that fails with EPERM twice is retried after pauses of 1 and 2 ms', () => {
  const path = join(scratch(), 'lock');
  let calls = 0;
  const pauses: number[] = [];
  const fs: LockFs = {
    ...real,
    openSync: ((p: string, ...rest: unknown[]) => {
      if (p === path && calls++ < 2) throw errno('EPERM');
      return (real.openSync as (...a: unknown[]) => number)(p, ...rest);
    }) as LockFs['openSync'],
  };
  const lock = acquireLock(path, ME, undefined, fs, (ms) => pauses.push(ms));
  assert.equal(lock.holds(), true);
  assert.deepEqual(pauses, [1, 2]);
});

test('REQ-PAD-04 a read that fails on every attempt is held with osCode, after 12 reads and the listed pauses', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  let reads = 0;
  const pauses: number[] = [];
  const fs: LockFs = {
    ...real,
    readFileSync: ((p: string, ...rest: unknown[]) => {
      if (p === path) {
        reads++;
        throw errno('EACCES');
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as LockFs['readFileSync'],
  };
  assert.throws(
    () => acquireLock(path, ME, undefined, fs, (ms) => pauses.push(ms)),
    (e: unknown) =>
      e instanceof LockedError &&
      e.pid === 0 &&
      e.takeoverFile === null &&
      e.osCode === 'EACCES' &&
      e.message.includes('EACCES') &&
      e.message.includes('12 attempts'),
  );
  assert.equal(reads, 12);
  assert.deepEqual(pauses, PAUSES);
  assert.equal(existsSync(`${path}.takeover`), false);
});

test('REQ-PAD-04 a rename that fails on every attempt is held with osCode EBUSY and leaves no takeover or temporary file', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  let renames = 0;
  const pauses: number[] = [];
  const fs: LockFs = {
    ...real,
    renameSync: () => {
      renames++;
      throw errno('EBUSY');
    },
  };
  assert.throws(
    () => acquireLock(path, ME, undefined, fs, (ms) => pauses.push(ms)),
    (e: unknown) => e instanceof LockedError && e.osCode === 'EBUSY',
  );
  assert.equal(renames, 12);
  assert.deepEqual(pauses, PAUSES);
  assert.equal(existsSync(`${path}.takeover`), false);
  assert.equal(existsSync(`${path}.${ME}.tmp`), false);
});

test('REQ-PAD-04 holds retries a failing read and is false when every read fails; release then leaves the file', () => {
  const path = join(scratch(), 'lock');
  let failReads = false;
  let reads = 0;
  const pauses: number[] = [];
  const fs: LockFs = {
    ...real,
    readFileSync: ((p: string, ...rest: unknown[]) => {
      if (failReads) {
        reads++;
        throw errno('EPERM');
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as LockFs['readFileSync'],
  };
  const lock = acquireLock(path, ME, undefined, fs, (ms) => pauses.push(ms));
  failReads = true;
  assert.equal(lock.holds(), false);
  assert.equal(reads, 12);
  assert.deepEqual(pauses, PAUSES);
  lock.release();
  assert.equal(readFileSync(path, 'utf8'), String(ME), 'the file is left alone');
});

test('REQ-PAD-04 any other error code during a read is thrown at once, with no pause', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  const pauses: number[] = [];
  const fs: LockFs = {
    ...real,
    readFileSync: () => {
      throw errno('EIO');
    },
  };
  assert.throws(
    () => acquireLock(path, ME, undefined, fs, (ms) => pauses.push(ms)),
    (e: unknown) => (e as NodeJS.ErrnoException).code === 'EIO',
  );
  assert.deepEqual(pauses, []);
});

// ---- D-SLC-13: the scenario outlines of REQ-PAD-04 "Sharing errors", with literal numbers (never constants from lock.ts) ----

type Op = 'create-lock' | 'read-lock' | 'create-takeover' | 'read-lock-holding-takeover' | 'rename' | 'unlink-takeover' | 'unlink-lock';

/** File operations that fail with `code` the first `times` times the named operation is called; every other call is real. */
function failing(path: string, op: Op, code: string, times: number, onFail?: () => void): { fs: LockFs; calls: () => number; renames: () => number } {
  const takeover = `${path}.takeover`;
  let calls = 0;
  let renames = 0;
  const hit = (): void => {
    calls++;
    if (calls <= times) {
      onFail?.();
      throw errno(code);
    }
  };
  const fs: LockFs = {
    ...real,
    openSync: ((p: string, ...rest: unknown[]) => {
      if ((op === 'create-lock' && p === path) || (op === 'create-takeover' && p === takeover)) hit();
      return (real.openSync as (...a: unknown[]) => number)(p, ...rest);
    }) as LockFs['openSync'],
    readFileSync: ((p: string, ...rest: unknown[]) => {
      if (p === path) {
        const holding = existsSync(takeover);
        if ((op === 'read-lock' && !holding) || (op === 'read-lock-holding-takeover' && holding)) hit();
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as LockFs['readFileSync'],
    renameSync: ((a: string, b: string) => {
      renames++;
      if (op === 'rename') hit();
      real.renameSync(a, b);
    }) as LockFs['renameSync'],
    unlinkSync: ((p: string) => {
      if ((op === 'unlink-takeover' && p === takeover) || (op === 'unlink-lock' && p === path)) hit();
      real.unlinkSync(p);
    }) as LockFs['unlinkSync'],
  };
  return { fs, calls: () => calls, renames: () => renames };
}

const recorder = (): { pauses: number[]; pause: (ms: number) => void } => {
  const pauses: number[] = [];
  return { pauses, pause: (ms) => void pauses.push(ms) };
};

interface Row {
  name: string;
  setup: 'none' | 'live' | 'dead';
  op: Op;
  code: string;
  n: number;
  /** For the row whose lock is replaced by a live process's id during the first attempt. */
  replaceWithLive?: boolean;
  outcome: 'held' | 'held-by-live' | 'taken-over';
  pauses: number[];
}

const ROWS: Row[] = [
  { name: 'no lock; the exclusive creation of lock fails with EPERM twice', setup: 'none', op: 'create-lock', code: 'EPERM', n: 2, outcome: 'held', pauses: [1, 2] },
  { name: 'a lock naming a live process; the read of lock fails with EPERM 3 times', setup: 'live', op: 'read-lock', code: 'EPERM', n: 3, outcome: 'held-by-live', pauses: [1, 2, 4] },
  { name: 'a stale lock; the read of lock fails with EACCES once', setup: 'dead', op: 'read-lock', code: 'EACCES', n: 1, outcome: 'taken-over', pauses: [1] },
  { name: 'a stale lock; the read of lock fails with EBUSY once', setup: 'dead', op: 'read-lock', code: 'EBUSY', n: 1, outcome: 'taken-over', pauses: [1] },
  { name: 'a stale lock; the exclusive creation of lock.takeover fails with EPERM once', setup: 'dead', op: 'create-takeover', code: 'EPERM', n: 1, outcome: 'taken-over', pauses: [1] },
  {
    name: 'a stale lock replaced by a live process during the first attempt; the second read, holding lock.takeover, fails with EPERM once',
    setup: 'dead',
    op: 'read-lock-holding-takeover',
    code: 'EPERM',
    n: 1,
    replaceWithLive: true,
    outcome: 'held-by-live',
    pauses: [1],
  },
  { name: 'a stale lock; the rename over lock fails with EBUSY twice', setup: 'dead', op: 'rename', code: 'EBUSY', n: 2, outcome: 'taken-over', pauses: [1, 2] },
];

for (const row of ROWS) {
  test(`REQ-PAD-04 a sharing error ends the attempt and the next one judges the lock afresh: ${row.name}`, () => {
    const path = join(scratch(), 'lock');
    if (row.setup === 'live') writeFileSync(path, String(LIVE));
    if (row.setup === 'dead') writeFileSync(path, String(DEAD));
    const inj = failing(path, row.op, row.code, row.n, row.replaceWithLive === true ? () => writeFileSync(path, String(LIVE)) : undefined);
    const { pauses, pause } = recorder();
    let told = 0;
    const run = (): void => void acquireLock(path, ME, () => told++, inj.fs, pause);
    if (row.outcome === 'held-by-live') {
      assert.throws(run, (e: unknown) => e instanceof LockedError && e.pid === LIVE && e.osCode === null);
      assert.equal(inj.renames(), 0, 'no rename was made');
      assert.equal(readFileSync(path, 'utf8'), String(LIVE));
      if (row.setup === 'live') assert.equal(told, 0, 'onStale was never told');
    } else {
      run();
      assert.equal(readFileSync(path, 'utf8'), String(ME), 'the lock names this process');
      if (row.op === 'rename') assert.ok(told >= 1, 'onStale was told (once per attempt that reached the rename)');
      else assert.equal(told, row.outcome === 'taken-over' ? 1 : 0, 'onStale was told once for a takeover, never otherwise');
      if (row.op === 'rename') assert.equal(existsSync(`${path}.${ME}.tmp`), false, 'no temporary file is left');
    }
    assert.deepEqual(pauses, row.pauses);
    assert.equal(existsSync(`${path}.takeover`), false, 'lock.takeover does not exist afterwards');
  });
}

const FULL = [1, 2, 4, 8, 16, 32, 64, 128, 200, 200, 200];
const EXHAUSTED: Array<{ name: string; setup: 'live' | 'dead'; op: Op; code: string }> = [
  { name: 'the exclusive creation of lock fails with EPERM, the lock exists', setup: 'live', op: 'create-lock', code: 'EPERM' },
  { name: 'the read of lock fails with EACCES, the lock is stale', setup: 'dead', op: 'read-lock', code: 'EACCES' },
  { name: 'the rename over lock fails with EBUSY, the lock is stale', setup: 'dead', op: 'rename', code: 'EBUSY' },
];
for (const row of EXHAUSTED) {
  test(`REQ-PAD-04 a sharing error that does not end is held with the code, never the operating system's error: ${row.name}`, () => {
    const path = join(scratch(), 'lock');
    writeFileSync(path, String(row.setup === 'live' ? LIVE : DEAD));
    const inj = failing(path, row.op, row.code, Number.POSITIVE_INFINITY);
    const { pauses, pause } = recorder();
    assert.throws(
      () => acquireLock(path, ME, undefined, inj.fs, pause),
      (e: unknown) =>
        e instanceof LockedError &&
        e.pid === 0 &&
        e.takeoverFile === null &&
        e.osCode === row.code &&
        e.message.includes(row.code) &&
        e.message.includes('12 attempts'),
    );
    assert.equal(inj.calls(), 12, `${row.op} was called exactly 12 times`);
    assert.deepEqual(pauses, FULL);
    assert.equal(existsSync(`${path}.takeover`), false);
  });
}

const OTHER: Array<{ name: string; setup: 'none' | 'dead'; op: Op; code: string }> = [
  { name: 'the exclusive creation of lock fails with EIO', setup: 'none', op: 'create-lock', code: 'EIO' },
  { name: 'the exclusive creation of lock fails with ENOENT', setup: 'none', op: 'create-lock', code: 'ENOENT' },
  { name: 'the read of lock fails with EIO', setup: 'dead', op: 'read-lock', code: 'EIO' },
  { name: 'the rename over lock fails with ENOSPC', setup: 'dead', op: 'rename', code: 'ENOSPC' },
];
for (const row of OTHER) {
  test(`REQ-PAD-04 any other error is a real failure thrown at once: ${row.name}`, () => {
    const path = join(scratch(), 'lock');
    if (row.setup === 'dead') writeFileSync(path, String(DEAD));
    const { pauses, pause } = recorder();
    let thrown: unknown = null;
    const inj = failing(path, row.op, row.code, Number.POSITIVE_INFINITY, () => undefined);
    try {
      acquireLock(path, ME, undefined, inj.fs, pause);
    } catch (e) {
      thrown = e;
    }
    assert.equal((thrown as NodeJS.ErrnoException | null)?.code, row.code, 'that same error is thrown');
    assert.equal(thrown instanceof LockedError, false);
    assert.deepEqual(pauses, [], 'no pause was requested');
    assert.equal(existsSync(`${path}.takeover`), false);
  });
}

test('REQ-PAD-04 a takeover whose lock.takeover cannot be deleted still holds the lock', () => {
  const path = join(scratch(), 'lock');
  writeFileSync(path, String(DEAD));
  const inj = failing(path, 'unlink-takeover', 'EBUSY', Number.POSITIVE_INFINITY);
  const { pauses, pause } = recorder();
  const lock = acquireLock(path, ME, undefined, inj.fs, pause);
  assert.equal(readFileSync(path, 'utf8'), String(ME));
  assert.equal(lock.holds(), true);
  assert.equal(inj.calls(), 12, 'the delete of lock.takeover was tried 12 times');
  assert.deepEqual(pauses, FULL);
  assert.equal(existsSync(`${path}.takeover`), true, 'lock.takeover is left behind');
});

test('REQ-PAD-04 a delete that Windows keeps refusing leaves the lock and throws nothing', () => {
  const path = join(scratch(), 'lock');
  const inj = failing(path, 'unlink-lock', 'EBUSY', Number.POSITIVE_INFINITY);
  const { pauses, pause } = recorder();
  const lock = acquireLock(path, ME, undefined, inj.fs, pause);
  lock.release();
  assert.equal(inj.calls(), 12, 'the delete was tried 12 times');
  assert.deepEqual(pauses, FULL);
  assert.equal(readFileSync(path, 'utf8'), String(ME), 'lock still names this process');
});

test('REQ-PAD-04 a lock its holder cannot read is not shown as held, and release throws nothing and leaves it', () => {
  const path = join(scratch(), 'lock');
  const lock = acquireLock(path, ME);
  const inj = failing(path, 'read-lock', 'EPERM', Number.POSITIVE_INFINITY);
  const { pauses, pause } = recorder();
  const reading = acquireLockReader(path, inj.fs, pause);
  assert.equal(reading.holds(), false);
  assert.equal(inj.calls(), 12, 'false after 12 reads');
  assert.deepEqual(pauses, FULL);
  reading.release();
  assert.equal(readFileSync(path, 'utf8'), String(ME));
  lock.release();
});

/** A lock object over an existing file, taken with the injected operations so that its `holds` and `release` use them. */
function acquireLockReader(path: string, fs: LockFs, pause: (ms: number) => void): ReturnType<typeof acquireLock> {
  realFs.unlinkSync(path);
  return acquireLock(path, ME, undefined, fs, pause);
}
