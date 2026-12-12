// REQ-PAD-04 (D-SLC-13, D-SLC-16, D-SLC-17, D-SLC-19 lane F): many processes contend for one lock on the real file system. Never skipped, on any platform.
// The children stop on a count, not a clock: each loops until the file `done` exists (or 60 s have passed, a backstop), and the holder that
// writes a counter value of TARGET or more creates `done` while it still holds the lock. Safety is asserted first, progress last.
// Mutual exclusion is shown by a marker file `inside`, created with flag `wx` inside the critical section: a second holder fails on EEXIST.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

interface Report {
  pid: number;
  taken: number;
  heldFalse: number;
  overlaps: number;
  locked: number;
  errors: Record<string, number>;
}

interface Result {
  code: number | null;
  signal: string | null;
  out: string;
  err: string;
}

const PROCESSES = 8;
const TARGET = 500;
const ABANDON_TARGET = 150;
const ABANDON_SLOTS = 4;

function runChild(dir: string, target: number, mode: string): Promise<Result> {
  const child = join(import.meta.dirname, 'lock-race-child.ts');
  const args = [child, join(dir, 'lock'), join(dir, 'counter'), join(dir, 'done'), String(target), join(dir, 'inside'), mode];
  return new Promise((done) => {
    const c = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    c.stdout.on('data', (d: Buffer) => (out += d.toString()));
    c.stderr.on('data', (d: Buffer) => (err += d.toString()));
    c.once('close', (code, signal) => done({ code, signal, out, err }));
  });
}

/** The same checks for the plain run and the abandoning run: safety first, progress last. */
function check(dir: string, results: Result[], target: number): void {
  const counter = Number(readFileSync(join(dir, 'counter'), 'utf8'));
  const every = `counter ${counter}\n${results.map((r, i) => `child ${i}: exit ${String(r.code)} signal ${String(r.signal)} stdout ${r.out.trim()} stderr ${r.err.trim().slice(0, 600)}`).join('\n')}`;

  // 1. Safety: no crash.
  assert.ok(
    results.every((r) => r.code === 0),
    `every process exits 0\n${every}`,
  );
  const reports = results.map((r) => JSON.parse(r.out) as Report);
  // 2. Safety: no two holders at once. The marker is created exclusively inside the critical section.
  assert.equal(
    reports.reduce((n, r) => n + r.overlaps, 0),
    0,
    `no holder found the marker file already there, so no two processes held the lock at once\n${every}`,
  );
  // 3. Safety: nothing leaks but LockedError.
  assert.deepEqual(
    reports.map((r) => r.errors),
    reports.map(() => ({})),
    `no process saw any error other than LockedError, from taking the lock, holds, release, the marker or the counter\n${every}`,
  );
  // 4. Safety: a holder's `holds` is true, at entry and again just before leaving.
  assert.equal(
    reports.reduce((n, r) => n + r.heldFalse, 0),
    0,
    `holds returned true every time a holder checked it\n${every}`,
  );
  const total = reports.reduce((n, r) => n + r.taken, 0);
  assert.equal(counter, total, `the counter equals the number of times the lock was taken\n${every}`);
  // 5. Progress, read only once safety has held: not fairness (D-SLC-16), and not a count per clock (D-SLC-17).
  assert.ok(counter >= target, `the counter reached ${target} before the children's 60 s backstop\n${every}`);
}

test('REQ-PAD-04 many processes contend for one lock, on the real file system', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-lockrace-'));
  try {
    writeFileSync(join(dir, 'counter'), '0');
    const results = await Promise.all(Array.from({ length: PROCESSES }, () => runChild(dir, TARGET, 'plain')));
    check(dir, results, TARGET);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REQ-PAD-04 holders that exit while holding: every hold completes and no two overlap', { timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-lockrace-abandon-'));
  try {
    writeFileSync(join(dir, 'counter'), '0');
    const results: Result[] = [];
    const deadline = Date.now() + 120_000;
    // Every process exits without releasing on its third hold, so each slot keeps starting new ones until the counter is reached.
    const slot = async (): Promise<void> => {
      while (!existsSync(join(dir, 'done')) && Date.now() < deadline) results.push(await runChild(dir, ABANDON_TARGET, 'abandon'));
    };
    await Promise.all(Array.from({ length: ABANDON_SLOTS }, slot));
    check(dir, results, ABANDON_TARGET);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
