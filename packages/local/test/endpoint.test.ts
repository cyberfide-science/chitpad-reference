// REQ-PAD-10: the endpoint file reader and the constant-time token comparison.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ENDPOINT_FILE, isDirectoryPrivate, readEndpoint, tokensEqual } from '../src/index.ts';

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'chitpad-endpoint-'));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const CALL = '00112233445566778899aabbccddeeff';
const REPLY = 'ffeeddccbbaa99887766554433221100';
const good = { format: 'chitpad-endpoint/1', party: 'alice', host: '127.0.0.1', port: 7001, call: CALL, reply: REPLY };

function write(obj: unknown): string {
  const dir = scratch();
  writeFileSync(join(dir, ENDPOINT_FILE), typeof obj === 'string' ? obj : JSON.stringify(obj), { mode: 0o600 });
  return dir;
}

test('a valid endpoint file is read', () => {
  assert.deepEqual(readEndpoint(write(good)), { party: 'alice', host: '127.0.0.1', port: 7001, call: CALL, reply: REPLY });
});

test('a missing endpoint file is null', () => {
  assert.equal(readEndpoint(scratch()), null);
});

test('every defect makes the endpoint file invalid', () => {
  const defects: Array<[string, unknown]> = [
    ['not JSON', 'nope'],
    ['an array', []],
    ['wrong format', { ...good, format: 'chitpad-endpoint/2' }],
    ['host localhost', { ...good, host: 'localhost' }],
    ['host 0.0.0.0', { ...good, host: '0.0.0.0' }],
    ['port 0', { ...good, port: 0 }],
    ['port 65536', { ...good, port: 65536 }],
    ['port a string', { ...good, port: '7001' }],
    ['port a fraction', { ...good, port: 7001.5 }],
    ['party uppercase', { ...good, party: 'Alice' }],
    ['call too short', { ...good, call: CALL.slice(1) }],
    ['call not hex', { ...good, call: 'z'.repeat(32) }],
    ['call uppercase', { ...good, call: CALL.toUpperCase() }],
    ['reply missing', { format: good.format, party: good.party, host: good.host, port: good.port, call: CALL }],
    ['an extra key', { ...good, extra: 1 }],
  ];
  for (const [name, obj] of defects) assert.equal(readEndpoint(write(obj)), null, name);
});

test('tokensEqual accepts equal tokens, in either case', () => {
  assert.equal(tokensEqual(CALL, CALL), true);
  assert.equal(tokensEqual(CALL, CALL.toUpperCase()), true);
});

test('tokensEqual refuses every single-character difference', () => {
  for (let i = 0; i < 32; i++) {
    const other = CALL.slice(0, i) + (CALL[i] === '0' ? '1' : '0') + CALL.slice(i + 1);
    assert.equal(tokensEqual(CALL, other), false, `position ${i}`);
  }
});

test('tokensEqual refuses a missing, short, long or non-hex value, even against itself', () => {
  for (const bad of [null, undefined, '', CALL.slice(1), `${CALL}0`, 'z'.repeat(32), '0'.repeat(32).replace('0', 'g')]) {
    assert.equal(tokensEqual(bad, CALL), false);
    assert.equal(tokensEqual(CALL, bad), false);
    assert.equal(tokensEqual(bad, bad), false);
  }
});

test('the reply token is not the call token', () => {
  assert.equal(tokensEqual(CALL, REPLY), false);
});

// D-SLC-07: on POSIX the file and its directory must be private. Where there are no modes the flow still runs.
const POSIX = process.platform !== 'win32';

// A test that can assert something only POSIX shows is declared skipped elsewhere, never an early return that counts as passed (D-SLC-08).
const POSIX_ONLY = { skip: POSIX ? false : 'file modes exist only on POSIX' };

test('REQ-PAD-10 an endpoint file with a group or other permission bit is no endpoint (POSIX)', POSIX_ONLY, () => {
  const dir = write(good);
  assert.notEqual(readEndpoint(dir), null);
  for (const mode of [0o640, 0o604, 0o660, 0o644, 0o666, 0o610, 0o601]) {
    chmodSync(join(dir, ENDPOINT_FILE), mode);
    assert.equal(readEndpoint(dir), null, mode.toString(8));
  }
  chmodSync(join(dir, ENDPOINT_FILE), 0o400);
  assert.notEqual(readEndpoint(dir), null, 'owner-only read is fine');
});

test('REQ-PAD-10 an endpoint file in a directory that group or others can write is no endpoint (POSIX)', POSIX_ONLY, () => {
  const dir = write(good);
  for (const mode of [0o770, 0o707, 0o777, 0o722]) {
    chmodSync(dir, mode);
    assert.equal(readEndpoint(dir), null, mode.toString(8));
  }
  chmodSync(dir, 0o755);
  assert.notEqual(readEndpoint(dir), null, 'readable by others is not writable by others');
});

test('isDirectoryPrivate: a directory that is there is private; one that is missing is not private on POSIX', () => {
  const dir = scratch();
  assert.equal(isDirectoryPrivate(dir), true);
  assert.equal(isDirectoryPrivate(join(dir, 'missing')), POSIX ? false : true);
});

test('isDirectoryPrivate: true unless group or others can write (POSIX)', POSIX_ONLY, () => {
  const dir = scratch();
  for (const [mode, want] of [[0o700, true], [0o755, true], [0o750, true], [0o770, false], [0o775, false], [0o757, false], [0o777, false], [0o702, false]] as const) {
    chmodSync(dir, mode);
    assert.equal(isDirectoryPrivate(dir), want, mode.toString(8));
  }
});
