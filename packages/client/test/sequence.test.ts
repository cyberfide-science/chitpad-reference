// REQ-WIT-06 and REQ-WIT-09: sequences are persisted before use; the codec copy has not drifted.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ConfigError, FileState } from '../src/index.ts';

// Every directory a test makes is removed once the file's tests have run, whether they passed or failed (D-SLC-19, A5).
const made: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-seq-'));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('Act sequence is persisted before use', () => {
  const dir = scratch();
  writeFileSync(join(dir, 'seq.json'), JSON.stringify({ act: 4, session: 0 }));
  // The client crashed after persisting 4 and before sending anything: a new process takes 5.
  const state = new FileState(dir);
  const next = state.nextSequence('act');
  assert.equal(next, 5);
  assert.equal((JSON.parse(readFileSync(join(dir, 'seq.json'), 'utf8')) as { act: number }).act, 5, 'durable when it returns');
  assert.equal(existsSync(join(dir, 'seq.json.tmp')), false);
});

test('Sequences start at 1 and are independent', () => {
  const state = new FileState(scratch());
  assert.deepEqual([state.nextSequence('act'), state.nextSequence('act'), state.nextSequence('session')], [1, 2, 1]);
});

test('A damaged sequence file is an error, never a restart from zero', () => {
  const dir = scratch();
  writeFileSync(join(dir, 'seq.json'), '{"act": -1, "session": 0}');
  assert.throws(() => new FileState(dir).nextSequence('act'), ConfigError);
  writeFileSync(join(dir, 'seq.json'), 'not json');
  assert.throws(() => new FileState(dir).nextSequence('act'), ConfigError);
});

test('Sessions open once and close', () => {
  const dir = scratch();
  const state = new FileState(dir);
  assert.equal(state.openSessionProver('bob:1'), null);
  state.openSession('bob:1', 'alice');
  assert.equal(new FileState(dir).openSessionProver('bob:1'), 'alice');
  state.closeSession('bob:1');
  assert.equal(state.openSessionProver('bob:1'), null);
});

test('The HELLO value is persisted before use and never repeats', () => {
  const dir = scratch();
  const seqPath = join(dir, 'seq.json');
  // A file written before D-SLC-15 has no "hello": it reads as 1 (every earlier client sent n = 1), so the first value is 2.
  writeFileSync(seqPath, JSON.stringify({ act: 4, session: 2 }));
  const first = new FileState(dir).nextSequence('hello');
  assert.equal(first, 2);
  assert.deepEqual(JSON.parse(readFileSync(seqPath, 'utf8')), { act: 4, session: 2, hello: 2, req: 0 }, 'durable when it returns');
  assert.equal(existsSync(join(dir, 'seq.json.tmp')), false);
  // A new process (a crash after persisting, before any frame) never hands the value out again.
  const second = new FileState(dir).nextSequence('hello');
  assert.equal(second, 3);
  assert.ok(second > first);
  // Independent of act and session.
  assert.equal(new FileState(dir).nextSequence('act'), 5);
  assert.equal((JSON.parse(readFileSync(seqPath, 'utf8')) as { hello: number }).hello, 3);
});

test('A hello that is not a non-negative integer is a configuration error', () => {
  for (const bad of ['-1', '1.5', '"3"', 'null', '1e400']) {
    const dir = scratch();
    writeFileSync(join(dir, 'seq.json'), `{"act": 0, "session": 0, "hello": ${bad}}`);
    assert.throws(() => new FileState(dir).nextSequence('hello'), ConfigError, bad);
  }
  const dir = scratch();
  writeFileSync(join(dir, 'seq.json'), 'null');
  assert.throws(() => new FileState(dir).nextSequence('hello'), ConfigError);
});

test('A missing seq.json counts hello 1 as used: the first value is 2', () => {
  const dir = scratch();
  assert.equal(new FileState(dir).nextSequence('hello'), 2);
  assert.equal(new FileState(dir).nextSequence('act'), 1, 'act and session still start at 1');
  assert.equal(new FileState(scratch()).nextSequence('session'), 1);
});

test('A missing req reads as 0: the first value is 1, and a seq.json without req gets one', () => {
  const dir = scratch();
  assert.equal(new FileState(dir).nextSequence('req'), 1, 'no seq.json');
  const old = scratch();
  // A file written before D-SLC-19 has the keys act, session and hello only.
  writeFileSync(join(old, 'seq.json'), JSON.stringify({ act: 3, session: 2, hello: 5 }));
  assert.equal(new FileState(old).nextSequence('req'), 1);
  assert.deepEqual(JSON.parse(readFileSync(join(old, 'seq.json'), 'utf8')), { act: 3, session: 2, hello: 5, req: 1 });
});

test('The request value is persisted before use, never repeats, and is independent of the other kinds', () => {
  const dir = scratch();
  const seqPath = join(dir, 'seq.json');
  writeFileSync(seqPath, JSON.stringify({ act: 1, session: 1, hello: 2, req: 4 }));
  const first = new FileState(dir).nextSequence('req');
  assert.equal(first, 5);
  assert.equal((JSON.parse(readFileSync(seqPath, 'utf8')) as { req: number }).req, 5, 'durable when it returns');
  assert.equal(existsSync(join(dir, 'seq.json.tmp')), false);
  // A new process (a crash after persisting, before any frame) never hands the value out again.
  assert.equal(new FileState(dir).nextSequence('req'), 6);
  assert.equal(new FileState(dir).nextSequence('hello'), 3);
  assert.equal((JSON.parse(readFileSync(seqPath, 'utf8')) as { req: number }).req, 6);
});

test('A req that is not a non-negative integer is a configuration error', () => {
  for (const bad of ['-1', '1.5', '"x"', 'null', '1e400']) {
    const dir = scratch();
    writeFileSync(join(dir, 'seq.json'), `{"act": 0, "session": 0, "hello": 1, "req": ${bad}}`);
    assert.throws(() => new FileState(dir).nextSequence('req'), ConfigError, bad);
    assert.throws(() => new FileState(dir).nextSequence('act'), ConfigError, `${bad} blocks every kind`);
  }
});
