// The file entropy source (L-10, REQ-PRV-03): bytes from a file or device the operator supplies, read from offset 0,
// never repeated, and overwritten with zeros as they are read (D-SLC-19, CANON-0002), under a lock beside the file.
// The class is the operator's assertion; no code can check it.
import { closeSync, fsyncSync, openSync, readSync, realpathSync, statSync, writeSync } from 'node:fs';
import { SLICE_BYTES } from '@chitpad/link';
import { acquireLock, LockedError } from '@chitpad/local';
import type { Lock } from '@chitpad/local';
import { EXIT, ProvisionError } from './types.ts';
import type { EntropySource } from './types.ts';

export class FileSource implements EntropySource {
  readonly kind = 'file';
  readonly class = 'OPERATOR_ASSERTED_PHYSICAL' as const;
  readonly path: string;
  private fd: number | null = null;
  private lock: Lock | null = null;
  private closed = false;
  /** Bytes delivered so far; also the offset of the next read. */
  private consumed = 0;

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Names for "the same file" (REQ-PRV-03, D-SLC-05): the resolved real path, and the device and inode where the
   * platform reports them. Two sources that share a name are the same file. Empty when the file cannot be inspected.
   */
  identity(): string[] {
    try {
      const real = realpathSync(this.path);
      const names = [`path:${process.platform === 'win32' ? real.toLowerCase() : real}`];
      const st = statSync(real, { bigint: true });
      if (String(st.ino) !== '0') names.push(`inode:${st.dev}:${st.ino}`);
      return names;
    } catch {
      return [];
    }
  }

  /** Takes the lock beside the real path (D-SLC-19): a file in use by another run, or a lock that cannot be made, is refused. */
  private acquire(): { lock: Lock; real: string } {
    try {
      const real = realpathSync(this.path);
      return { lock: acquireLock(`${real}.chitpad.lock`), real };
    } catch (e) {
      if (e instanceof LockedError) throw new ProvisionError(EXIT.SOURCE, `file source ${this.path} is in use by another run`);
      throw new ProvisionError(EXIT.SOURCE, `cannot open file source ${this.path} for reading and writing, or take its lock`);
    }
  }

  private open(): number {
    if (this.closed) throw new ProvisionError(EXIT.SOURCE, 'file source is closed');
    if (this.fd === null) {
      // The fd is opened on the path the lock was taken on, so a symlink swapped in between cannot split the two.
      const { lock, real } = this.acquire();
      try {
        this.fd = openSync(real, 'r+');
        this.lock = lock;
      } catch {
        lock.release();
        throw new ProvisionError(EXIT.SOURCE, `cannot open file source ${this.path} for reading and writing`);
      }
    }
    return this.fd;
  }

  read(n: number): Uint8Array {
    const fd = this.open();
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const r = readSync(fd, out, got, n - got, this.consumed + got);
      if (r === 0) break;
      got += r;
    }
    const start = this.consumed;
    this.consumed += got;
    try {
      // What was read is zeroed on disk and synced before any caller sees a byte of it.
      const zeros = new Uint8Array(got);
      let off = 0;
      while (off < got) off += writeSync(fd, zeros, off, got - off, start + off);
      fsyncSync(fd);
    } catch {
      out.fill(0);
      throw new ProvisionError(EXIT.SOURCE, `file source ${this.path} could not be overwritten with zeros after a read`);
    }
    if (got < n) {
      out.fill(0);
      throw new ProvisionError(EXIT.SOURCE, `file source ${this.path} ended after ${this.consumed} bytes; more were needed`);
    }
    for (let at = 0; at < n; at += SLICE_BYTES) {
      let acc = 0;
      const end = Math.min(at + SLICE_BYTES, n);
      for (let i = at; i < end; i++) acc |= out[i] as number;
      if (acc === 0) {
        out.fill(0);
        throw new ProvisionError(EXIT.SOURCE, `file source ${this.path} holds an all-zero block: that region has been consumed before`);
      }
    }
    return out;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const fd = this.fd;
    const lock = this.lock;
    this.fd = null;
    this.lock = null;
    try {
      if (fd !== null) closeSync(fd);
    } finally {
      lock?.release();
    }
  }
}
