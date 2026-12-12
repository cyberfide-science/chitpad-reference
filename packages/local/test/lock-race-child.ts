// Child of lock-race.test.ts (not a test): takes and releases one lock file in a loop, and each time it holds the lock it checks
// `holds` and reads, increments and rewrites a counter file. It stops when the file `done` exists, or when 60 s have passed since it
// started (D-SLC-17); the holder that writes a counter value of `target` or more creates `done` while it still holds the lock.
// Inside its critical section each holder creates the marker file `inside` with flag `wx` (a second holder at the same time fails on
// EEXIST and counts an overlap), checks `holds` at entry and again just before leaving, then removes the marker and releases (CANON-0024).
// In mode `abandon` the third hold of this process removes its marker and then exits without releasing (D-SLC-19, lane F): the lock file
// is left naming a dead process, which a later holder must take over.
// Prints one JSON line: holds, overlaps, errors by kind with the line that threw them.
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { acquireLock, LockedError } from '../src/index.ts';

const [lockPath, counterPath, donePath, targetArg, markerPath, mode] = process.argv.slice(2) as [string, string, string, string, string, string];
const target = Number(targetArg);
const end = Date.now() + 60_000;
const errors: Record<string, number> = {};
const where = (e: unknown): string => {
  const err = e as NodeJS.ErrnoException;
  const line = String(err.stack ?? '').split('\n').find((l) => l.includes('lock.ts')) ?? String(err.stack ?? '').split('\n')[1] ?? '';
  return `${err.code ?? err.name} at ${line.trim()}`;
};
let taken = 0;
let heldFalse = 0;
let locked = 0;
let overlaps = 0;
const report = (): string => JSON.stringify({ pid: process.pid, taken, heldFalse, overlaps, locked, errors });
while (!existsSync(donePath) && Date.now() < end) {
  let lock;
  try {
    lock = acquireLock(lockPath, process.pid);
  } catch (e) {
    if (e instanceof LockedError) locked++;
    else errors[`acquire: ${where(e)}`] = (errors[`acquire: ${where(e)}`] ?? 0) + 1;
    continue;
  }
  taken++;
  let marked = false;
  try {
    try {
      closeSync(openSync(markerPath, 'wx'));
      marked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') overlaps++;
      else throw e;
    }
    if (!lock.holds()) heldFalse++;
    const written = Number(readFileSync(counterPath, 'utf8')) + 1;
    writeFileSync(counterPath, String(written));
    if (written >= target) writeFileSync(donePath, '');
    if (!lock.holds()) heldFalse++;
  } catch (e) {
    errors[`holder: ${where(e)}`] = (errors[`holder: ${where(e)}`] ?? 0) + 1;
  }
  try {
    if (marked) unlinkSync(markerPath);
  } catch (e) {
    errors[`marker: ${where(e)}`] = (errors[`marker: ${where(e)}`] ?? 0) + 1;
  }
  if (mode === 'abandon' && taken === 3) {
    writeSync(1, report() + '\n');
    process.exit(0); // exits holding the lock, marker already removed
  }
  try {
    lock.release();
  } catch (e) {
    errors[`release: ${where(e)}`] = (errors[`release: ${where(e)}`] ?? 0) + 1;
  }
}
console.log(report());
