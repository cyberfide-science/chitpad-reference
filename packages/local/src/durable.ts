// The one durable-write procedure (CANON-0013, D-SLC-19 lane E): temporary file, fsync, rename, fsync of the directory.
// It calls no hash, no generator and no public-key primitive.
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** The file operations the procedure uses. Tests inject their own to fix the order of events or to fail one call. */
export interface DurableFs {
  openSync: typeof openSync;
  writeSync: typeof writeSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const REAL_FS: DurableFs = { openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync };

/**
 * Replaces `path` with `bytes` so that a crash leaves either the old file or the new one: writes `<path>.tmp-<pid>`
 * (flag `wx`, mode 0600), fsyncs and closes it, renames it over `path`, then fsyncs the directory. Windows refuses to
 * open a directory (EPERM), so the directory step is skipped there. On failure the temporary file is removed and the
 * error is rethrown. The directory of `path` must exist. `fs` and `platform` are test seams.
 */
export function writeFileDurable(
  path: string,
  bytes: Uint8Array,
  fs: DurableFs = REAL_FS,
  platform: string = process.platform,
): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      let at = 0;
      while (at < bytes.length) at += fs.writeSync(fd, bytes, at, bytes.length - at);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, path);
    if (platform === 'win32') return;
    const dfd = fs.openSync(dirname(path), 'r');
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The temporary file is already gone (the rename happened) or was never created.
    }
    throw error;
  }
}
