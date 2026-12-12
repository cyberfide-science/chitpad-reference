// Lock files (REQ-PAD-04, D-SLC-05): one process per data directory or pad directory.
// Only exclusive creation, rename and deletion are used, so this also works on FAT and exFAT
// media, which have no hard links. Limits of the procedure: ledger R-15.
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';

/** The file operations the procedure uses. Tests inject their own to fix the order of events or to fail one call. */
export interface LockFs {
  openSync: typeof openSync;
  closeSync: typeof closeSync;
  writeSync: typeof writeSync;
  readFileSync: typeof readFileSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const REAL_FS: LockFs = { openSync, closeSync, writeSync, readFileSync, renameSync, unlinkSync };

/** The sharing errors (D-SLC-13): another process has the file open or is removing it, as Windows reports it. */
const BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** At most this many attempts at any step that meets a sharing error. */
const MAX_ATTEMPTS = 12;
/** The pauses, in ms, between one attempt that met a sharing error and the next (855 ms requested in all). */
const PAUSES_MS = [1, 2, 4, 8, 16, 32, 64, 128, 200, 200, 200];

const pauseCell = new Int32Array(new SharedArrayBuffer(4));
/** The default pause: synchronous, because the procedure is, and the pad manager calls it on the request path. */
function waitSync(ms: number): void {
  Atomics.wait(pauseCell, 0, 0, ms);
}

/** The code of a sharing error, or null for anything else. */
function sharingCode(e: unknown): string | null {
  const code = (e as NodeJS.ErrnoException | null)?.code ?? '';
  return BUSY_CODES.has(code) ? code : null;
}

/** Thrown when a lock is held by someone else: a live process, or a file nobody may judge stale. */
export class LockedError extends Error {
  readonly code = 'LOCKED';
  readonly path: string;
  /** The process id the lock names, or 0 when it names none (empty, unreadable, or being taken over). */
  readonly pid: number;
  /** Set when a `<lock>.takeover` file from an earlier crash blocks every takeover. */
  readonly takeoverFile: string | null;
  /** The sharing error (`EPERM`, `EACCES` or `EBUSY`) that ended the last of the 12 attempts, or null. */
  readonly osCode: string | null;
  constructor(path: string, pid: number, takeoverFile: string | null = null, osCode: string | null = null) {
    super(
      osCode !== null
        ? `lock ${path} could not be read or created: ${osCode} on each of ${MAX_ATTEMPTS} attempts (another process has it open or is removing it)`
        : takeoverFile !== null
          ? `${takeoverFile} exists: a takeover of ${path} was interrupted, or is under way. Remove ${takeoverFile} by hand once no chitpad process uses this directory`
          : pid === 0
            ? 'lock is held by another process'
            : `lock is held by process ${pid}`,
    );
    this.name = 'LockedError';
    this.path = path;
    this.pid = pid;
    this.takeoverFile = takeoverFile;
    this.osCode = osCode;
  }
}

export interface Lock {
  readonly path: string;
  /** True while the lock file still names this lock's process. False too when it cannot be read (fail closed). */
  holds(): boolean;
  /** Removes the lock file if it still names this process. */
  release(): void;
}

/** True when `pid` names a running process (signal 0 probes without sending anything). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type Owner = { state: 'absent' } | { state: 'unreadable' } | { state: 'pid'; pid: number };

function readOwner(path: string, fs: LockFs): Owner {
  let text: string;
  try {
    text = fs.readFileSync(path, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    throw e;
  }
  return /^[0-9]{1,10}$/.test(text) ? { state: 'pid', pid: Number(text) } : { state: 'unreadable' };
}

/** Creates `path` with `wx` and mode 0600 and writes `pid` into it. False when it already exists. */
function createExclusive(path: string, pid: number, fs: LockFs): boolean {
  let fd: number;
  try {
    fd = fs.openSync(path, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, String(pid));
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function removeQuietly(path: string, fs: LockFs): void {
  try {
    fs.unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

const ownerPid = (o: Owner): number => (o.state === 'pid' ? o.pid : 0);

/**
 * Runs `op` up to 12 times, pausing between an attempt that ended in a sharing error and the next. Returns once an
 * attempt succeeds, or after the twelfth ends in a sharing error; any other error is thrown at once.
 */
function retrySharing(op: () => void, pause: (ms: number) => void): void {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) pause(PAUSES_MS[attempt - 1] ?? 200);
    try {
      op();
      return;
    } catch (e) {
      if (sharingCode(e) === null) throw e;
    }
  }
}

/**
 * Takes the lock at `path` for `pid` (REQ-PAD-04):
 *
 * 1. create `path` exclusively with the process id in it;
 * 2. if it exists and is empty, unreadable or names a live process, it is held: throw LockedError.
 *    An empty file is a lock being written, never a stale one;
 * 3. if it names a process that is gone, create `<path>.takeover` exclusively, or throw;
 * 4. holding that file, read the lock again; unless it still names the same dead process, release
 *    the takeover file and throw. Otherwise tell `onStale`, write a temporary file and rename it over
 *    the lock, then delete the takeover file. The lock is never deleted during a takeover.
 *
 * A sharing error (EPERM, EACCES or EBUSY: another process has a file open or is removing it) from any of these
 * ends the attempt, and the next attempt judges the lock afresh from step 1. After 12 attempts, with the pauses of
 * PAUSES_MS between them, the result is a LockedError carrying `osCode`. Every other error code is thrown at once.
 * Only the creation of step 1 and the rename of step 4 make a process the holder (D-SLC-13).
 *
 * `pause` is a test seam: it defaults to a synchronous wait.
 */
export function acquireLock(
  path: string,
  pid: number = process.pid,
  onStale?: (stalePid: number) => void,
  fs: LockFs = REAL_FS,
  pause: (ms: number) => void = waitSync,
): Lock {
  const lock: Lock = {
    path,
    holds: () => {
      const read: { owner: Owner } = { owner: { state: 'unreadable' } };
      // When every read fails with a sharing error the lock is not shown to name this process: false, fail closed.
      retrySharing(() => {
        read.owner = readOwner(path, fs);
      }, pause);
      return read.owner.state === 'pid' && read.owner.pid === pid;
    },
    release() {
      // When every delete fails, the file stays: it names this process, so it is stale once the process has ended.
      if (lock.holds()) retrySharing(() => removeQuietly(path, fs), pause);
    },
  };
  const takeover = `${path}.takeover`;

  /** One attempt: true when the lock is held, else the sharing error's code (null when `lock` vanished). */
  const attempt = (): true | { code: string | null } => {
    let madeTakeover = false;
    try {
      if (createExclusive(path, pid, fs)) return true;
      const owner = readOwner(path, fs);
      if (owner.state === 'absent') return { code: null };
      if (owner.state === 'unreadable' || isProcessAlive(owner.pid)) throw new LockedError(path, ownerPid(owner));
      if (!createExclusive(takeover, pid, fs)) throw new LockedError(path, 0, takeover);
      madeTakeover = true;
      const again = readOwner(path, fs);
      if (again.state !== 'pid' || again.pid !== owner.pid) throw new LockedError(path, ownerPid(again));
      onStale?.(owner.pid);
      const temp = `${path}.${pid}.tmp`;
      removeQuietly(temp, fs);
      if (!createExclusive(temp, pid, fs)) throw new LockedError(path, 0);
      try {
        fs.renameSync(temp, path);
      } catch (e) {
        removeQuietly(temp, fs);
        throw e;
      }
      return true;
    } catch (e) {
      const code = sharingCode(e);
      if (code === null) throw e;
      return { code };
    } finally {
      // The takeover file never outlives its attempt. A delete that fails 12 times leaves it, and a later takeover
      // names it (ledger R-15); the attempt's outcome stands.
      if (madeTakeover) retrySharing(() => removeQuietly(takeover, fs), pause);
    }
  };

  let last: { code: string | null } = { code: null };
  let pausesTaken = 0;
  for (let n = 0; n < MAX_ATTEMPTS; n++) {
    // Pause only after a sharing error; a lock that vanished is judged again at once.
    if (n > 0 && last.code !== null) pause(PAUSES_MS[pausesTaken++] ?? 200);
    const outcome = attempt();
    if (outcome === true) return lock;
    last = outcome;
  }
  throw new LockedError(path, 0, null, last.code);
}
