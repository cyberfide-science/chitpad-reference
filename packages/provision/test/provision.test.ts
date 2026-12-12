// REQ-PAD-01 (provisioned directory), REQ-PRV-01 to REQ-PRV-04.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PLACEHOLDER_ENTROPY_WARNING, SLICE_BYTES } from '@chitpad/link';
import { HELP, run } from '../src/cli.ts';
import { FileSource, PlaceholderOsSource, ProvisionError, parseSources, provision, provisionCapability } from '../src/index.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'chitpad-provision-'));
  dirs.push(d);
  return d;
}

function seeded(len: number, seed: number): Uint8Array {
  let s = seed >>> 0;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  for (let i = 0; i < len; i += SLICE_BYTES) out[i] = (out[i] as number) | 1; // no all-zero block
  return out;
}

interface Ran {
  code: number;
  out: string;
  err: string;
  outA: string;
  outB: string;
}

function provisionCli(extra: string[], opts: { slices?: number; outA?: string; outB?: string; a?: string; epoch?: number } = {}): Ran {
  const root = scratch();
  const outA = opts.outA ?? join(root, 'out-a');
  const outB = opts.outB ?? join(root, 'out-b');
  let out = '';
  let err = '';
  const code = run(
    ['--a', opts.a ?? 'alice', '--b', 'w1', '--epoch', String(opts.epoch ?? 1), '--slices', String(opts.slices ?? 1024), '--out-a', outA, '--out-b', outB, ...extra],
    { out: (t) => (out += t), err: (t) => (err += t) },
  );
  return { code, out, err, outA, outB };
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;
const padFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.pad')) : []);
const read = (path: string): Buffer => readFileSync(path);

test('REQ-PAD-01 provisioned directory has the specified files and sizes', () => {
  const r = provisionCli(['--source', 'placeholder-os']);
  assert.equal(r.code, 0, r.err);
  for (const dir of [r.outA, r.outB]) {
    assert.deepEqual(readdirSync(dir).sort(), ['a2b.pad', 'b2a.pad', 'pad.json', 'state.json']);
    assert.equal(read(join(dir, 'a2b.pad')).length, 32768);
    assert.equal(read(join(dir, 'b2a.pad')).length, 32768);
  }
  const a = JSON.parse(read(join(r.outA, 'pad.json')).toString()) as Record<string, unknown>;
  const b = JSON.parse(read(join(r.outB, 'pad.json')).toString()) as Record<string, unknown>;
  assert.equal(a['owner'], 'a');
  assert.equal(b['owner'], 'b');
  assert.deepEqual({ ...a, owner: 'x' }, { ...b, owner: 'x' }, 'the copies differ only in owner');
  assert.equal(a['format'], 'chitpad-pad/1');
  assert.equal(a['link_id'], 'alice.w1.1');
  assert.equal(a['a'], 'alice');
  assert.equal(a['b'], 'w1');
  assert.equal(a['slice_bytes'], 32);
  assert.equal(a['slices_per_half'], 1024);
  assert.match(String(a['created_at']), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(a['entropy'], { class: 'PLACEHOLDER_COMPUTATIONAL', sources: [{ kind: 'placeholder-os', class: 'PLACEHOLDER_COMPUTATIONAL' }] });
});

test('REQ-PRV-01 pad is the XOR of its sources', () => {
  const root = scratch();
  const f1 = seeded(65536, 1);
  const f2 = seeded(65536, 2);
  const p1 = join(root, 'f1.bin');
  const p2 = join(root, 'f2.bin');
  writeFileSync(p1, f1);
  writeFileSync(p2, f2);
  const r = provisionCli(['--source', `file:${p1}`, '--source', `file:${p2}`]);
  assert.equal(r.code, 0, r.err);
  const want = (from: number, to: number): Uint8Array => f1.subarray(from, to).map((x, i) => x ^ (f2[from + i] as number));
  assert.deepEqual(new Uint8Array(read(join(r.outA, 'a2b.pad'))), want(0, 32768));
  assert.deepEqual(new Uint8Array(read(join(r.outA, 'b2a.pad'))), want(32768, 65536));
});

test('REQ-PRV-01 chunks and halves line up when a chunk straddles the middle of the pad', () => {
  const root = scratch();
  const slices = 20000; // each half 640,000 bytes; 1,280,000 in total, so the first 1 MiB chunk crosses the boundary
  const total = 2 * slices * SLICE_BYTES;
  const f1 = seeded(total, 3);
  const f2 = seeded(total, 4);
  writeFileSync(join(root, 'f1.bin'), f1);
  writeFileSync(join(root, 'f2.bin'), f2);
  const r = provisionCli(['--source', `file:${join(root, 'f1.bin')}`, '--source', `file:${join(root, 'f2.bin')}`], { slices });
  assert.equal(r.code, 0, r.err);
  const mixed = f1.map((x, i) => x ^ (f2[i] as number));
  const half = total / 2;
  assert.ok(Buffer.from(mixed.subarray(0, half)).equals(read(join(r.outB, 'a2b.pad'))));
  assert.ok(Buffer.from(mixed.subarray(half)).equals(read(join(r.outB, 'b2a.pad'))));
});

test('REQ-PRV-01 initial state is written', () => {
  const r = provisionCli(['--source', 'placeholder-os']);
  for (const dir of [r.outA, r.outB]) {
    assert.deepEqual(JSON.parse(read(join(dir, 'state.json')).toString()), {
      format: 'chitpad-state/1',
      status: 'ACTIVE',
      status_reason: null,
      tx: { next: 0, erased_to: 0, last: null },
      rx: { next: 0, erased_to: 0, last: null, rejects: 0, notice: null, after_notice: false },
    });
  }
});

test('REQ-PRV-01 option values are validated', () => {
  for (const [name, opts] of [
    ['slices 0', { slices: 0 }],
    ['epoch 0', { epoch: 0 }],
    ['epoch 10000', { epoch: 10000 }],
    ['bad party id', { a: 'Alice' }],
  ] as const) {
    const r = provisionCli(['--source', 'placeholder-os'], opts);
    assert.equal(r.code, 2, name);
    assert.equal(existsSync(r.outA), false, `${name}: nothing written`);
  }
  assert.equal(provisionCli(['--source', 'placeholder-os', '--slices', '4294967296']).code, 2, 'slices above the maximum');
  assert.equal(provisionCli(['--source', 'dev-urandom']).code, 2, 'unknown source spec');
  assert.equal(provisionCli(['--source', 'file:']).code, 2, 'empty file path');
});

test('REQ-PRV-02 no default source', () => {
  const r = provisionCli([]);
  assert.equal(r.code, 2);
  assert.equal(existsSync(r.outA), false);
  assert.equal(existsSync(r.outB), false);
});

test('REQ-PRV-02 placeholder pad is labelled at creation', () => {
  const r = provisionCli(['--source', 'placeholder-os']);
  assert.equal(r.code, 0, r.err);
  for (const dir of [r.outA, r.outB]) {
    assert.equal((JSON.parse(read(join(dir, 'pad.json')).toString()) as { entropy: { class: string } }).entropy.class, 'PLACEHOLDER_COMPUTATIONAL');
  }
  assert.equal(count(r.err, PLACEHOLDER_ENTROPY_WARNING), 2, 'before generating and again after the summary');
  assert.ok(r.err.indexOf(PLACEHOLDER_ENTROPY_WARNING) < r.err.lastIndexOf(PLACEHOLDER_ENTROPY_WARNING));
  assert.ok(r.out.includes('alice.w1.1') && r.out.includes('PLACEHOLDER_COMPUTATIONAL'));
});

test('REQ-PRV-02 placeholder mixed with a file source takes the better class', () => {
  const root = scratch();
  const file = join(root, 'f.bin');
  writeFileSync(file, seeded(65536, 8));
  const r = provisionCli(['--source', 'placeholder-os', '--source', `file:${file}`]);
  assert.equal(r.code, 0, r.err);
  for (const dir of [r.outA, r.outB]) {
    const j = JSON.parse(read(join(dir, 'pad.json')).toString()) as { entropy: unknown };
    assert.deepEqual(j.entropy, {
      class: 'OPERATOR_ASSERTED_PHYSICAL',
      sources: [
        { kind: 'placeholder-os', class: 'PLACEHOLDER_COMPUTATIONAL' },
        { kind: 'file', class: 'OPERATOR_ASSERTED_PHYSICAL' },
      ],
    });
  }
  assert.equal(r.err.includes(PLACEHOLDER_ENTROPY_WARNING), false);
  assert.match(r.err, /asserted by the operator and not verified/);
  assert.match(r.err, /cannot verify/);
});

test('REQ-PRV-02 placeholder given twice is refused', () => {
  const r = provisionCli(['--source', 'placeholder-os', '--source', 'placeholder-os']);
  assert.equal(r.code, 2);
  assert.equal(existsSync(r.outA), false);
});

test('REQ-PRV-02 a source returns exactly n bytes, and the sources parse', () => {
  assert.equal(new PlaceholderOsSource().read(1000).length, 1000);
  assert.equal(new PlaceholderOsSource().class, 'PLACEHOLDER_COMPUTATIONAL');
  assert.equal(new FileSource('x').class, 'OPERATOR_ASSERTED_PHYSICAL');
  assert.deepEqual(parseSources(['placeholder-os', 'file:/tmp/x']).map((s) => s.kind), ['placeholder-os', 'file']);
  assert.throws(() => parseSources([]), (e: unknown) => e instanceof ProvisionError && e.exitCode === 2);
});

test('REQ-PRV-03 short source aborts', () => {
  const root = scratch();
  const file = join(root, 'short.bin');
  writeFileSync(file, seeded(1000, 5));
  const r = provisionCli(['--source', `file:${file}`]);
  assert.equal(r.code, 3);
  assert.deepEqual(padFiles(r.outA), []);
  assert.deepEqual(padFiles(r.outB), []);
  assert.deepEqual(existsSync(r.outA) ? readdirSync(r.outA) : [], [], 'no file of any kind is left');
  assert.ok(read(file).every((b) => b === 0), 'the bytes it did read were zeroed');
});

test('REQ-PRV-03 missing source file', () => {
  const root = scratch();
  const r = provisionCli(['--source', `file:${join(root, 'nowhere.bin')}`]);
  assert.equal(r.code, 3);
  assert.deepEqual(padFiles(r.outA), []);
  assert.deepEqual(padFiles(r.outB), []);
});

test('REQ-PRV-03 a failed run leaves no file in either output directory', () => {
  const root = scratch();
  const file = join(root, 'short.bin');
  writeFileSync(file, seeded(40000, 12)); // enough for the first chunk's worth of output files to exist, not for the run
  const r = provisionCli(['--source', `file:${file}`]);
  assert.equal(r.code, 3);
  for (const dir of [r.outA, r.outB]) assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
});

test('REQ-PRV-03 file source is zeroed after use, and a consumed source is refused', () => {
  const root = scratch();
  const file = join(root, 'f.bin');
  const original = seeded(100000, 6);
  writeFileSync(file, original);
  const r = provisionCli(['--source', `file:${file}`]);
  assert.equal(r.code, 0, r.err);
  const after = read(file);
  assert.equal(after.length, 100000);
  assert.ok(after.subarray(0, 65536).every((b) => b === 0), 'bytes 0 to 65,535 are zero');
  assert.ok(after.subarray(65536).equals(Buffer.from(original.subarray(65536))), 'bytes 65,536 onward are unchanged');

  const again = provisionCli(['--source', `file:${file}`]);
  assert.equal(again.code, 3);
  assert.deepEqual(padFiles(again.outA), []);
  assert.deepEqual(padFiles(again.outB), []);
});

test('REQ-PRV-04 an unsafe output location is refused before any source byte is read', () => {
  const root = scratch();
  const file = join(root, 'f.bin');
  writeFileSync(file, seeded(65536, 11));
  const outA = join(root, 'a');
  mkdirSync(outA);
  writeFileSync(join(outA, 'junk'), 'x');
  const r = provisionCli(['--source', `file:${file}`], { outA });
  assert.equal(r.code, 5);
  assert.equal(read(file).some((b) => b !== 0), true, 'refused before reading: the source is untouched');
});

test('REQ-PRV-04 the two copies are identical', () => {
  const r = provisionCli(['--source', 'placeholder-os']);
  for (const name of ['a2b.pad', 'b2a.pad']) assert.ok(read(join(r.outA, name)).equals(read(join(r.outB, name))), name);
  assert.ok(r.out.includes('bytes per copy: 65536'));
  assert.equal(r.out.includes('PLACEHOLDER ENTROPY'), false, 'the summary goes to stdout and carries no warning');
});

test('REQ-PRV-04 unsafe output locations are refused', () => {
  const root = scratch();
  const same = join(root, 'same');
  const r1 = provisionCli(['--source', 'placeholder-os'], { outA: same, outB: same });
  assert.equal(r1.code, 5);
  assert.equal(existsSync(same), false, 'writes nothing');

  const a = join(root, 'full');
  mkdirSync(a);
  writeFileSync(join(a, 'keep.txt'), 'x');
  const b = join(root, 'other');
  const r2 = provisionCli(['--source', 'placeholder-os'], { outA: a, outB: b });
  assert.equal(r2.code, 5);
  assert.deepEqual(readdirSync(a), ['keep.txt']);
  assert.equal(existsSync(b), false);

  const nested = provisionCli(['--source', 'placeholder-os'], { outA: join(root, 'p'), outB: join(root, 'p', 'q') });
  assert.equal(nested.code, 5);
});

test('REQ-PRV-04 a write that does not verify is rejected', () => {
  const root = scratch();
  const outA = join(root, 'a');
  const outB = join(root, 'b');
  const hook = (dir: string, copy: 'a' | 'b'): void => {
    if (copy !== 'b') return;
    const fd = openSync(join(dir, 'b2a.pad'), 'r+');
    try {
      writeSync(fd, Uint8Array.of(((read(join(dir, 'b2a.pad'))[100] as number) ^ 0xff) & 0xff), 0, 1, 100);
    } finally {
      closeSync(fd);
    }
  };
  assert.throws(
    () => provision({ a: 'alice', b: 'w1', epoch: 1, slices: 64, outA, outB, sources: [new PlaceholderOsSource()] }, { afterCopyWritten: hook }),
    (e: unknown) => e instanceof ProvisionError && e.exitCode === 4,
  );
  assert.deepEqual(padFiles(outA), []);
  assert.deepEqual(padFiles(outB), []);
  assert.deepEqual(existsSync(outA) ? readdirSync(outA) : [], []);
});

test('REQ-PAD-03 help text carries the flash caveat and never claims secure erasure', () => {
  let out = '';
  assert.equal(run(['--help'], { out: (t) => (out += t), err: () => undefined }), 0);
  assert.equal(out, HELP);
  assert.ok(out.includes('flash'));
  assert.ok(out.includes('physically destroyed'));
  assert.equal(out.includes('securely erased'), false);
});

test('the built command runs as a process and prints the placeholder warning to stderr', () => {
  const root = scratch();
  const r = spawnSync(
    process.execPath,
    [join(import.meta.dirname, '..', 'src', 'cli.ts'), '--a', 'alice', '--b', 'w1', '--epoch', '2', '--slices', '16', '--out-a', join(root, 'a'), '--out-b', join(root, 'b'), '--source', 'placeholder-os'],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(count(r.stderr, PLACEHOLDER_ENTROPY_WARNING), 2);
  assert.ok(r.stdout.includes('alice.w1.2'));
  assert.equal(read(join(root, 'a', 'a2b.pad')).length, 512);
});

test('no entropy byte reaches any output', () => {
  const root = scratch();
  const file = join(root, 'f.bin');
  const bytes = seeded(65536, 21);
  writeFileSync(file, bytes);
  const r = provisionCli(['--source', `file:${file}`]);
  const text = r.out + r.err;
  for (let i = 0; i + 16 <= bytes.length; i += 16) {
    assert.equal(text.includes(Buffer.from(bytes.subarray(i, i + 16)).toString('hex')), false);
  }
});

// ---- D-SLC-05: the three refusals and the file modes ----

const nothingWritten = (r: Ran): void => {
  for (const dir of [r.outA, r.outB]) assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], 'no file of any kind is left');
};

test('REQ-PRV-03 the same file given twice is refused with exit 2 and nothing is written', () => {
  const root = scratch();
  const file = join(root, 'f.bin');
  const bytes = seeded(100000, 31);
  writeFileSync(file, bytes);
  const r = provisionCli(['--source', `file:${file}`, '--source', `file:${file}`]);
  assert.equal(r.code, 2, r.err);
  assert.equal(existsSync(r.outA), false);
  assert.equal(existsSync(r.outB), false);
  assert.ok(Buffer.from(bytes).equals(read(file)), 'the file is unchanged');
});

test('REQ-PRV-03 the same file under another spelling of its path is refused too', () => {
  const root = scratch();
  mkdirSync(join(root, 'sub'));
  const file = join(root, 'f.bin');
  writeFileSync(file, seeded(100000, 32));
  const other = join(root, 'sub', '..', 'f.bin');
  const r = provisionCli(['--source', `file:${file}`, '--source', `file:${other}`]);
  assert.equal(r.code, 2, r.err);
  assert.equal(existsSync(r.outA), false);
});

test('REQ-PRV-03 a copy of a source is refused with exit 3 and nothing is left', () => {
  const root = scratch();
  const f = join(root, 'f.bin');
  const g = join(root, 'g.bin');
  const bytes = seeded(100000, 33);
  writeFileSync(f, bytes);
  writeFileSync(g, bytes);
  const r = provisionCli(['--source', 'placeholder-os', '--source', `file:${f}`, '--source', `file:${g}`]);
  assert.equal(r.code, 3, r.err);
  nothingWritten(r);
});

test('REQ-PRV-03 an all-zero output block is refused with exit 3 and nothing is left', () => {
  const root = scratch();
  const f = join(root, 'f.bin');
  const g = join(root, 'g.bin');
  const fb = seeded(100000, 34);
  const gb = seeded(100000, 35);
  gb.set(fb.subarray(64, 96), 64);
  writeFileSync(f, fb);
  writeFileSync(g, gb);
  const r = provisionCli(['--source', `file:${f}`, '--source', `file:${g}`]);
  assert.equal(r.code, 3, r.err);
  nothingWritten(r);
});

test('REQ-PAD-09 provisioned files are private (POSIX)', { skip: process.platform === 'win32' ? 'file modes exist only on POSIX' : false }, () => {
  const r = provisionCli(['--source', 'placeholder-os']);
  assert.equal(r.code, 0, r.err);
  for (const dir of [r.outA, r.outB]) {
    assert.ok(readdirSync(dir).length > 0);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name);
  }
});

// ---- REQ-PRV-05: the capability pad ----

interface CapRan {
  code: number;
  err: string;
  out: string;
  dir: string;
}

function capabilityCli(extra: string[], opts: { dir?: string; starts?: number; skip?: string[] } = {}): CapRan {
  const dir = opts.dir ?? join(scratch(), 'padmgr');
  const base: Array<[string, string]> = [
    ['--capability', ''],
    ['--party', 'alice'],
    ['--starts', String(opts.starts ?? 64)],
    ['--out', dir],
  ];
  const args = base.flatMap(([k, v]) => (opts.skip?.includes(k) ? [] : v === '' ? [k] : [k, v]));
  let out = '';
  let err = '';
  const code = run([...args, ...extra], { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, out, err, dir };
}

test('REQ-PRV-05 a capability pad is written once, private, and labelled', () => {
  const r = capabilityCli(['--source', 'placeholder-os']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readdirSync(r.dir).sort(), ['capability.json', 'capability.pad']);
  assert.equal(read(join(r.dir, 'capability.pad')).length, 2048);
  assert.deepEqual(JSON.parse(read(join(r.dir, 'capability.json')).toString()), {
    format: 'chitpad-capability/1',
    starts_total: 64,
    next: 0,
    entropy: { class: 'PLACEHOLDER_COMPUTATIONAL', sources: [{ kind: 'placeholder-os', class: 'PLACEHOLDER_COMPUTATIONAL' }] },
  });
  assert.equal(count(r.err, PLACEHOLDER_ENTROPY_WARNING), 2);
  if (process.platform !== 'win32') {
    assert.equal(statSync(r.dir).mode & 0o777, 0o700);
    for (const name of readdirSync(r.dir)) assert.equal(statSync(join(r.dir, name)).mode & 0o777, 0o600, name);
  }
  // Every start slice is non-zero, and the output names no entropy byte.
  const pad = read(join(r.dir, 'capability.pad'));
  for (let i = 0; i < 64; i++) assert.ok(pad.subarray(i * 32, (i + 1) * 32).some((b) => b !== 0));
  assert.equal((r.out + r.err).includes(pad.subarray(0, 16).toString('hex')), false);
});

test('REQ-PRV-05 an existing capability pad is not overwritten', () => {
  const first = capabilityCli(['--source', 'placeholder-os']);
  assert.equal(first.code, 0, first.err);
  const padBefore = read(join(first.dir, 'capability.pad'));
  const jsonBefore = read(join(first.dir, 'capability.json'));
  const again = capabilityCli(['--source', 'placeholder-os'], { dir: first.dir });
  assert.equal(again.code, 5, again.err);
  assert.ok(padBefore.equals(read(join(first.dir, 'capability.pad'))));
  assert.ok(jsonBefore.equals(read(join(first.dir, 'capability.json'))));
  // Either file alone is enough to refuse.
  const dir = join(scratch(), 'half');
  mkdirSync(dir);
  writeFileSync(join(dir, 'capability.json'), 'x');
  assert.equal(capabilityCli(['--source', 'placeholder-os'], { dir }).code, 5);
  assert.deepEqual(readdirSync(dir), ['capability.json']);
});

test('REQ-PRV-05 a capability pad is the XOR of its sources, and the file sources are zeroed', () => {
  const root = scratch();
  const f1 = seeded(2048, 41);
  const f2 = seeded(2048, 42);
  const p1 = join(root, 'f1.bin');
  const p2 = join(root, 'f2.bin');
  writeFileSync(p1, f1);
  writeFileSync(p2, f2);
  const r = capabilityCli(['--source', `file:${p1}`, '--source', `file:${p2}`]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(new Uint8Array(read(join(r.dir, 'capability.pad'))), f1.map((x, i) => x ^ (f2[i] as number)));
  assert.ok(read(p1).every((b) => b === 0) && read(p2).every((b) => b === 0));
  assert.equal(JSON.parse(read(join(r.dir, 'capability.json')).toString()).entropy.class, 'OPERATOR_ASSERTED_PHYSICAL');
  assert.equal(r.err.includes(PLACEHOLDER_ENTROPY_WARNING), false);
});

test('REQ-PRV-05 link options are refused with --capability, and nothing is written', () => {
  for (const extra of [['--slices', '1024'], ['--a', 'alice'], ['--b', 'w1'], ['--epoch', '1'], ['--out-a', 'x'], ['--out-b', 'y']]) {
    const r = capabilityCli(['--source', 'placeholder-os', ...(extra as string[])]);
    assert.equal(r.code, 2, `${extra.join(' ')}: ${r.err}`);
    assert.equal(existsSync(r.dir), false);
  }
});

test('REQ-PRV-05 usage errors: missing options, bad starts, link-only runs with capability options', () => {
  for (const skip of ['--party', '--starts', '--out']) {
    const r = capabilityCli(['--source', 'placeholder-os'], { skip: [skip] });
    assert.equal(r.code, 2, skip);
  }
  for (const starts of [0, 65537]) {
    const r = capabilityCli(['--source', 'placeholder-os'], { starts });
    assert.equal(r.code, 2, String(starts));
    assert.equal(existsSync(r.dir), false);
  }
  assert.equal(capabilityCli(['--source', 'placeholder-os'], { skip: ['--capability'] }).code, 2);
  const noSource = capabilityCli([]);
  assert.equal(noSource.code, 2);
  assert.equal(existsSync(noSource.dir), false);
  assert.equal(capabilityCli(['--source', 'placeholder-os'], { starts: 65536 }).code, 0);
});

test('REQ-PRV-05 the three refusals of REQ-PRV-03 apply to the capability pad', () => {
  const root = scratch();
  const f = join(root, 'f.bin');
  const g = join(root, 'g.bin');
  const bytes = seeded(4096, 51);
  writeFileSync(f, bytes);
  writeFileSync(g, bytes);
  const same = capabilityCli(['--source', `file:${f}`, '--source', `file:${f}`]);
  assert.equal(same.code, 2, same.err);
  assert.equal(existsSync(same.dir), false);
  const copy = capabilityCli(['--source', `file:${f}`, '--source', `file:${g}`]);
  assert.equal(copy.code, 3, copy.err);
  assert.deepEqual(readdirSync(copy.dir), []);
  const fb = seeded(4096, 52);
  const gb = seeded(4096, 53);
  gb.set(fb.subarray(64, 96), 64);
  writeFileSync(join(root, 'h.bin'), fb);
  writeFileSync(join(root, 'i.bin'), gb);
  const zero = capabilityCli(['--source', `file:${join(root, 'h.bin')}`, '--source', `file:${join(root, 'i.bin')}`]);
  assert.equal(zero.code, 3, zero.err);
  assert.deepEqual(readdirSync(zero.dir), []);
});

test('REQ-PRV-05 a short source aborts and leaves no file', () => {
  const root = scratch();
  const f = join(root, 'short.bin');
  writeFileSync(f, seeded(1000, 54));
  const r = capabilityCli(['--source', `file:${f}`]);
  assert.equal(r.code, 3, r.err);
  assert.deepEqual(readdirSync(r.dir), []);
});

test('REQ-PRV-05 a write that does not verify is rejected with exit 4 and the files are deleted', () => {
  const dir = join(scratch(), 'padmgr');
  const hook = (d: string): void => {
    const fd = openSync(join(d, 'capability.pad'), 'r+');
    try {
      writeSync(fd, Uint8Array.of(((read(join(d, 'capability.pad'))[100] as number) ^ 0xff) & 0xff), 0, 1, 100);
    } finally {
      closeSync(fd);
    }
  };
  assert.throws(
    () => provisionCapability({ party: 'alice', starts: 8, out: dir, sources: [new PlaceholderOsSource()] }, { afterWritten: hook }),
    (e: unknown) => e instanceof ProvisionError && e.exitCode === 4,
  );
  assert.deepEqual(readdirSync(dir), []);
});

test('REQ-PRV-05 the help text names the capability mode and keeps the flash caveat', () => {
  assert.ok(HELP.includes('--capability'));
  assert.ok(HELP.includes('physically destroyed'));
});

test('REQ-PRV-03 (D-SLC-19) a file source in use by another run is refused with exit 3', () => {
  const file = join(scratch(), 'busy.bin');
  writeFileSync(file, seeded(4 * SLICE_BYTES, 31));
  const first = new FileSource(file);
  const second = new FileSource(file);
  try {
    assert.equal(first.read(SLICE_BYTES).length, SLICE_BYTES);
    assert.throws(
      () => second.read(SLICE_BYTES),
      (e: unknown) => e instanceof ProvisionError && e.exitCode === 3 && e.message.includes('is in use by another run'),
    );
  } finally {
    second.close();
    first.close();
  }
  assert.equal(existsSync(`${file}.chitpad.lock`), false, 'close releases the lock');
  const again = new FileSource(file); // the lock is free again; the bytes already read are zero, so the refusal is the zero block
  try {
    assert.throws(() => again.read(SLICE_BYTES), (e: unknown) => e instanceof ProvisionError && e.exitCode === 3 && !e.message.includes('in use'));
  } finally {
    again.close();
  }
});

test('REQ-PRV-03 (D-SLC-19) a killed run has already zeroed what it read, and the next run is refused', () => {
  const file = join(scratch(), 'killed.bin');
  const original = seeded(4 * SLICE_BYTES, 32);
  writeFileSync(file, original);
  const sourceUrl = new URL('../src/sources/file.ts', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { FileSource } from ${JSON.stringify(sourceUrl)};
       const s = new FileSource(process.argv[1]);
       s.read(${SLICE_BYTES});
       process.kill(process.pid, 'SIGKILL');`,
      file,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(child.status, 0, 'the child was killed, not closed');
  assert.ok(existsSync(`${file}.chitpad.lock`), 'the killed run left its lock');
  const after = read(file);
  assert.ok(after.subarray(0, SLICE_BYTES).every((b) => b === 0), 'the first slice is zero on disk');
  assert.ok(after.subarray(SLICE_BYTES).equals(Buffer.from(original.subarray(SLICE_BYTES))), 'the rest is untouched');

  const next = new FileSource(file);
  try {
    assert.throws(
      () => next.read(SLICE_BYTES),
      (e: unknown) => e instanceof ProvisionError && e.exitCode === 3 && e.message.includes('all-zero block'),
    );
  } finally {
    next.close();
  }
});
