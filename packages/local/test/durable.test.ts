// CANON-0013 (D-SLC-19 lane E): one durable-write helper, and no other site renames a file into place.
import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { after, test } from 'node:test';
import { writeFileDurable } from '../src/index.ts';
import type { DurableFs } from '../src/index.ts';

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'chitpad-durable-'));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const real: DurableFs = {
  openSync: realFs.openSync,
  writeSync: realFs.writeSync,
  fsyncSync: realFs.fsyncSync,
  closeSync: realFs.closeSync,
  renameSync: realFs.renameSync,
  unlinkSync: realFs.unlinkSync,
};

/** An injected file system that records each call and does nothing. File descriptors are 10 (file) and 11 (directory). */
function recorder(calls: string[]): DurableFs {
  let opened = 0;
  return {
    openSync: ((path: string, flags: string, mode?: number) => {
      calls.push(`open ${path} ${flags}${mode === undefined ? '' : ` ${mode.toString(8)}`}`);
      return 10 + opened++;
    }) as unknown as DurableFs['openSync'],
    writeSync: ((fd: number, _bytes: Uint8Array, at: number, length: number) => {
      calls.push(`write ${fd} ${at} ${length}`);
      return length;
    }) as unknown as DurableFs['writeSync'],
    fsyncSync: ((fd: number) => void calls.push(`fsync ${fd}`)) as DurableFs['fsyncSync'],
    closeSync: ((fd: number) => void calls.push(`close ${fd}`)) as DurableFs['closeSync'],
    renameSync: ((from: string, to: string) => void calls.push(`rename ${from} ${to}`)) as DurableFs['renameSync'],
    unlinkSync: ((path: string) => void calls.push(`unlink ${path}`)) as DurableFs['unlinkSync'],
  };
}

const PATH = join('some', 'dir', 'state.json');
const TMP = `${PATH}.tmp-${process.pid}`;
const BYTES = new Uint8Array([1, 2, 3]);

test('CANON-0013 the order of calls: temporary file, write, fsync, close, rename, open directory, fsync, close', () => {
  const calls: string[] = [];
  writeFileDurable(PATH, BYTES, recorder(calls), 'linux');
  assert.deepEqual(calls, [
    `open ${TMP} wx 600`,
    'write 10 0 3',
    'fsync 10',
    'close 10',
    `rename ${TMP} ${PATH}`,
    `open ${join('some', 'dir')} r`,
    'fsync 11',
    'close 11',
  ]);
});

test('CANON-0013 on win32 the directory is not opened, fsynced or closed', () => {
  const calls: string[] = [];
  writeFileDurable(PATH, BYTES, recorder(calls), 'win32');
  assert.deepEqual(calls, [`open ${TMP} wx 600`, 'write 10 0 3', 'fsync 10', 'close 10', `rename ${TMP} ${PATH}`]);
});

test('CANON-0013 a short write is continued until every byte is written', () => {
  const calls: string[] = [];
  const fs = recorder(calls);
  fs.writeSync = ((fd: number, _b: Uint8Array, at: number, length: number) => {
    calls.push(`write ${fd} ${at} ${length}`);
    return 1;
  }) as unknown as DurableFs['writeSync'];
  writeFileDurable(PATH, BYTES, fs, 'win32');
  assert.deepEqual(calls.filter((c) => c.startsWith('write')), ['write 10 0 3', 'write 10 1 2', 'write 10 2 1']);
});

test('CANON-0013 a failed rename leaves no temporary file, and the old file is untouched', () => {
  const dir = scratch();
  const path = join(dir, 'state.json');
  writeFileSync(path, 'old');
  const failure = new Error('rename refused');
  const fs: DurableFs = {
    ...real,
    renameSync: () => {
      throw failure;
    },
  };
  assert.throws(() => writeFileDurable(path, BYTES, fs), (e: unknown) => e === failure);
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(readFileSync(path, 'utf8'), 'old');
});

test('CANON-0013 the real file system: the file holds the bytes and no temporary file remains', () => {
  const dir = scratch();
  const path = join(dir, 'state.json');
  writeFileDurable(path, BYTES);
  writeFileDurable(path, new Uint8Array([9, 8]));
  assert.deepEqual([...readFileSync(path)], [9, 8]);
  assert.equal(existsSync(`${path}.tmp-${process.pid}`), false);
  assert.deepEqual(readdirSync(dir), ['state.json']);
});

/** Every file under `dir`, not entering node_modules or a build output. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('CANON-0013 no packages/*/src file calls renameSync except local/src/durable.ts and local/src/lock.ts', () => {
  const packages = join(import.meta.dirname, '..', '..');
  const allowed = new Set([['local', 'src', 'durable.ts'].join(sep), ['local', 'src', 'lock.ts'].join(sep)]);
  const offenders: string[] = [];
  for (const pkg of readdirSync(packages, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const src = join(packages, pkg.name, 'src');
    if (!existsSync(src)) continue;
    for (const file of sourceFiles(src)) {
      const name = relative(packages, file);
      if (!allowed.has(name) && readFileSync(file, 'utf8').includes('renameSync')) offenders.push(name);
    }
  }
  assert.deepEqual(offenders, []);
});
