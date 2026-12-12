// Tests for tools/check-core.mjs. Each REQ-LED scenario (and the two REQ-SLC scenarios traced
// here) builds its probe in a temporary directory and runs the checker against it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const repo = join(import.meta.dirname, '..');
const checker = join(repo, 'tools', 'check-core.mjs');
const LEDGER = 'docs/specs/assumptions-ledger.md';
const PLACEHOLDER = 'packages/provision/src/sources/placeholder-os.ts';

/** @typedef {{ dir: string }} Fixture */

/**
 * A fresh repository skeleton: the real ledger and the real manifest, no core files.
 * The manifest's `files` map is emptied so the skeleton stays consistent with its empty
 * `packages/` directory once real core files are registered (from step B1 on). Every other
 * manifest field, including the pinned exception, is the real one.
 * @param {import('node:test').TestContext} t
 * @returns {Fixture}
 */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'docs', 'specs'), { recursive: true });
  cpSync(join(repo, LEDGER), join(dir, LEDGER));
  const manifest = JSON.parse(readFileSync(join(repo, 'core-manifest.json'), 'utf8'));
  manifest.files = {};
  writeFileSync(join(dir, 'core-manifest.json'), JSON.stringify(manifest, null, 2));
  mkdirSync(join(dir, 'packages'));
  return { dir };
}

/** @param {Fixture} fx */
const readManifest = (fx) => JSON.parse(readFileSync(join(fx.dir, 'core-manifest.json'), 'utf8'));
/** @param {Fixture} fx @param {any} manifest */
const writeManifest = (fx, manifest) => writeFileSync(join(fx.dir, 'core-manifest.json'), JSON.stringify(manifest, null, 2));

/**
 * Writes a core file and lists it in the manifest (unless `listed` is false).
 * @param {Fixture} fx
 * @param {string} path
 * @param {string} code
 * @param {{ listed?: boolean, ledger?: string }} [options]
 */
function addCore(fx, path, code, { listed = true, ledger = 'L-16' } = {}) {
  mkdirSync(dirname(join(fx.dir, path)), { recursive: true });
  writeFileSync(join(fx.dir, path), code);
  // A package with a src directory needs a package.json that makes it an ES module (D-SLC-08, D-SLC-09).
  const pkgDir = join(fx.dir, ...path.split('/').slice(0, 2));
  if (path.startsWith('packages/') && !existsSync(join(pkgDir, 'package.json'))) {
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: `@chitpad/${path.split('/')[1]}`, type: 'module' }));
  }
  if (listed) {
    const manifest = readManifest(fx);
    manifest.files[path] = ledger;
    writeManifest(fx, manifest);
  }
}

/**
 * Replaces one cell of one ledger row.
 * @param {Fixture} fx
 * @param {string} id
 * @param {number} column index of the cell in the row, ID being 0 (claims: Bound 2, Rests on 3, Depends on 4; components: Rests on 2)
 * @param {string} value
 */
function setLedgerCell(fx, id, column, value) {
  const file = join(fx.dir, LEDGER);
  let changed = 0;
  const lines = readFileSync(file, 'utf8').split('\n').map((line) => {
    if (!line.startsWith(`| ${id} |`)) return line;
    changed += 1;
    const cells = line.trim().slice(1, -1).split('|').map((c) => c.trim());
    cells[column] = value;
    return `| ${cells.join(' | ')} |`;
  });
  assert.equal(changed, 1, `ledger row ${id} should exist exactly once`);
  writeFileSync(file, lines.join('\n'));
}

/** @param {Fixture} fx */
function run(fx) {
  const result = spawnSync(process.execPath, [checker, '--root', fx.dir], { encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

/**
 * @param {ReturnType<typeof run>} result
 * @param {...string} needles
 */
function assertRejected(result, ...needles) {
  assert.notEqual(result.status, 0, `expected a non-zero exit, got:\n${result.out}`);
  for (const needle of needles) assert.ok(result.out.includes(needle), `output should contain "${needle}":\n${result.out}`);
}

/** @param {ReturnType<typeof run>} result */
function assertClean(result) {
  assert.equal(result.status, 0, `expected exit 0, got:\n${result.out}`);
}

// ---------------------------------------------------------------- REQ-LED-01

test('REQ-LED-01: the repository at HEAD passes', () => {
  const result = spawnSync(process.execPath, [checker], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

test('REQ-LED-01: a claim without a numeric bound is rejected', (t) => {
  const fx = fixture(t);
  assertClean(run(fx));
  setLedgerCell(fx, 'C-02', 2, 'negligible');
  assertRejected(run(fx), 'LEDGER-BOUND', 'C-02');
});

test('REQ-LED-01: a claim with an empty Depends on cell is rejected', (t) => {
  const fx = fixture(t);
  setLedgerCell(fx, 'C-05', 4, '');
  assertRejected(run(fx), 'LEDGER-BOUND', 'C-05');
});

test('REQ-LED-01: a claim without a rests-on tag is rejected', (t) => {
  const fx = fixture(t);
  setLedgerCell(fx, 'C-04', 3, 'trust me');
  assertRejected(run(fx), 'LEDGER-TAG', 'C-04');
});

test('REQ-LED-01: a component without a rests-on tag is rejected', (t) => {
  const fx = fixture(t);
  setLedgerCell(fx, 'L-05', 2, '');
  assertRejected(run(fx), 'LEDGER-TAG', 'L-05');
});

// ---------------------------------------------------------------- REQ-LED-02

test('REQ-LED-02: an unlisted core file is rejected', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/extra.ts', 'export const x = 1;\n', { listed: false });
  assertRejected(run(fx), 'CORE-MANIFEST', 'packages/link/src/extra.ts');
});

test('REQ-LED-02: a manifest entry with an unknown ledger id is rejected', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/poly1305.ts', 'export const x = 1;\n', { ledger: 'L-99' });
  assertRejected(run(fx), 'CORE-MANIFEST', 'L-99');
});

test('REQ-LED-02: a manifest entry for a file that does not exist is rejected', (t) => {
  const fx = fixture(t);
  const manifest = readManifest(fx);
  manifest.files['packages/link/src/ghost.ts'] = 'L-02';
  writeManifest(fx, manifest);
  assertRejected(run(fx), 'CORE-MANIFEST', 'packages/link/src/ghost.ts');
});

test('REQ-LED-02: a manifest that narrows the core glob is rejected', (t) => {
  const fx = fixture(t);
  const manifest = readManifest(fx);
  manifest.core = ['packages/link/src/**/*.ts'];
  writeManifest(fx, manifest);
  assertRejected(run(fx), 'CORE-MANIFEST');
});

test('REQ-LED-02: a missing manifest is rejected', (t) => {
  const fx = fixture(t);
  rmSync(join(fx.dir, 'core-manifest.json'));
  assertRejected(run(fx), 'CORE-MANIFEST');
});

test('REQ-LED-02: a clean listed core file passes (positive control)', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/constants.ts', 'export const FRAME_VERSION = 1;\nexport const xor = (a: number, b: number): number => a ^ b;\n');
  assertClean(run(fx));
});

// ---------------------------------------------------------------- REQ-LED-03

test('REQ-LED-03: a runtime dependency is rejected', (t) => {
  const fx = fixture(t);
  mkdirSync(join(fx.dir, 'packages', 'link'), { recursive: true });
  writeFileSync(join(fx.dir, 'packages', 'link', 'package.json'), JSON.stringify({ name: '@chitpad/link', dependencies: { tweetnacl: '1.0.3' } }));
  assertRejected(run(fx), 'CORE-DEP', 'tweetnacl');
});

for (const field of ['optionalDependencies', 'peerDependencies']) {
  test(`REQ-LED-03: a third-party ${field} entry is rejected`, (t) => {
    const fx = fixture(t);
    mkdirSync(join(fx.dir, 'packages', 'link'), { recursive: true });
    writeFileSync(join(fx.dir, 'packages', 'link', 'package.json'), JSON.stringify({ name: '@chitpad/link', [field]: { tweetnacl: '1.0.3' } }));
    assertRejected(run(fx), 'CORE-DEP', 'tweetnacl');
  });
}

test('REQ-LED-03: workspace dependencies and devDependencies pass', (t) => {
  const fx = fixture(t);
  mkdirSync(join(fx.dir, 'packages', 'padmgr'), { recursive: true });
  writeFileSync(
    join(fx.dir, 'packages', 'padmgr', 'package.json'),
    JSON.stringify({ name: '@chitpad/padmgr', dependencies: { '@chitpad/link': '*' }, devDependencies: { 'libsodium-wrappers-sumo': '0.7.15' } }),
  );
  assertClean(run(fx));
});

// ---------------------------------------------------------------- REQ-LED-04

/** @type {Array<[string, string]>} */
const forbiddenImports = [
  ['named import of node:crypto', "import { createHash } from 'node:crypto'"],
  ['bare crypto specifier', "import crypto from 'crypto'"],
  ['dynamic import of node:crypto', "const c = await import('node:crypto')"],
  ['computed dynamic import', "const c = await import('node:' + 'crypto')"],
  ['require', "const c = require('node:crypto')"],
  ['third-party package', "import sodium from 'libsodium-wrappers-sumo'"],
  ['node:https', "import https from 'node:https'"],
  ['relative import out of the core path', "import { helper } from '../test/helper.ts'"],
  ['node:fs where the list is empty', "import fs from 'node:fs'"],
  // Beyond the nine required examples: other routes to the same place.
  ['re-export from node:crypto', "export { createHash } from 'node:crypto'"],
  ['import type of node:crypto', "export type T = import('node:crypto').Hash"],
  ['import = require', "import c = require('node:crypto')"],
  ['node:child_process', "import { spawn } from 'node:child_process'"],
  ['node:worker_threads', "import { Worker } from 'node:worker_threads'"],
  ['node:vm', "import vm from 'node:vm'"],
  ['node:tls', "import tls from 'node:tls'"],
];
for (const [name, code] of forbiddenImports) {
  test(`REQ-LED-04: forbidden import is rejected: ${name}`, (t) => {
    const fx = fixture(t);
    addCore(fx, 'packages/link/src/probe.ts', `${code};\n`);
    assertRejected(run(fx), 'CORE-IMPORT');
  });
}

test('REQ-LED-04: node:crypto is rejected even where other built-ins are listed', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "import { createHash } from 'node:crypto';\n");
  assertRejected(run(fx), 'CORE-IMPORT');
});

test('REQ-LED-04: an allowed built-in passes where it is listed', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "import fs from 'node:fs';\nexport const f = fs;\n");
  assertClean(run(fx));
});

test('REQ-LED-04: a built-in without the node: prefix fails even when listed with it', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "import fs from 'fs';\n");
  assertRejected(run(fx), 'CORE-IMPORT');
});

test('REQ-LED-04: a relative import to another core file in the same package passes', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/a.ts', "import { b } from './b.ts';\nexport const a = b;\n");
  addCore(fx, 'packages/link/src/b.ts', 'export const b = 1;\n');
  assertClean(run(fx));
});

test('REQ-LED-04: an import in a comment or string is not an import', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/probe.ts', "// import { createHash } from 'node:crypto'\nexport const s = \"import('node:crypto')\";\n");
  assertClean(run(fx));
});

// REQ-SLC-02: package dependency direction, checked by the same tool.
/** @type {Array<[string, string, string]>} */
const directionCases = [
  ['link imports another workspace package', 'packages/link/src/probe.ts', "import { x } from '@chitpad/padmgr';"],
  ['witness imports padmgr', 'packages/witness/src/core/probe.ts', "import { x } from '@chitpad/padmgr';"],
  ['witness node imports provision', 'packages/witness/src/node/probe.ts', "import { x } from '@chitpad/provision';"],
  ['client imports padmgr', 'packages/client/src/probe.ts', "import { x } from '@chitpad/padmgr';"],
  ['relative import across packages', 'packages/client/src/probe.ts', "import { x } from '../../link/src/a.ts';"],
  // D-SLC-06: the shared package.
  ['witness core imports local', 'packages/witness/src/core/probe.ts', "import { x } from '@chitpad/local';"],
  ['local imports padmgr', 'packages/local/src/probe.ts', "import { x } from '@chitpad/padmgr';"],
  ['link imports local', 'packages/link/src/probe.ts', "import { x } from '@chitpad/local';"],
  ['local imports witness', 'packages/local/src/probe.ts', "import { x } from '@chitpad/witness';"],
];
for (const [name, path, code] of directionCases) {
  test(`REQ-SLC-02: package dependency direction: ${name}`, (t) => {
    const fx = fixture(t);
    addCore(fx, 'packages/link/src/a.ts', 'export const x = 1;\n');
    addCore(fx, path, `${code}\nexport const y = x;\n`);
    assertRejected(run(fx), 'CORE-IMPORT', path);
  });
}

test('REQ-LED-04: the shared package is importable where allowed', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/local/src/index.ts', 'export const acquireLock = 1;\n', { ledger: 'L-17' });
  for (const path of ['packages/client/src/probe.ts', 'packages/witness/src/node/probe.ts', 'packages/padmgr/src/probe.ts', 'packages/provision/src/probe.ts']) {
    addCore(fx, path, "import { acquireLock } from '@chitpad/local';\nexport const y = acquireLock;\n");
  }
  addCore(fx, 'packages/local/src/probe.ts', "import fs from 'node:fs';\nimport { join } from 'node:path';\nimport type { T } from '@chitpad/link';\nexport const z = [fs, join];\nexport type U = T;\n", { ledger: 'L-17' });
  assertClean(run(fx));
});

test('REQ-LED-04: the shared package may not use other built-ins', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/local/src/probe.ts', "import http from 'node:http';\nexport const z = http;\n", { ledger: 'L-17' });
  assertRejected(run(fx), 'CORE-IMPORT');
});

test('REQ-SLC-02: allowed workspace imports pass', (t) => {
  const fx = fixture(t);
  for (const pkg of ['padmgr', 'provision', 'client']) {
    addCore(fx, `packages/${pkg}/src/probe.ts`, "import { x } from '@chitpad/link';\nexport const y = x;\n");
  }
  addCore(fx, 'packages/witness/src/core/probe.ts', "import type { T } from '@chitpad/link';\nexport type U = T;\n");
  assertClean(run(fx));
});

// ---------------------------------------------------------------- REQ-LED-05

/** @type {Array<[string, string]>} */
const bannedGlobals = [
  ['crypto.getRandomValues', 'crypto.getRandomValues(new Uint8Array(32))'],
  ['crypto.subtle', "await crypto.subtle.digest('SHA-256', data)"],
  ['globalThis indirection', "const g = globalThis; g['cry' + 'pto']"],
  ['Math.random', 'const x = Math.random()'],
  ['WebAssembly', 'new WebAssembly.Module(bytes)'],
  ['bigint literal', 'const n = 10n ** 3n'],
  ['BigInt call', 'const n = BigInt(x)'],
  ['eval', "eval('1 + 1')"],
  ['new Function', "new Function('return 1')"],
  ['process.binding', "process.binding('crypto')"],
  // Beyond the ten required examples.
  ['Math["random"]', "const x = Math['random']()"],
  ['process.dlopen', 'process.dlopen(m, f)'],
  ['global', 'const g = global'],
  ['self', 'const g = self'],
  ['window', 'const g = window'],
  ['Crypto type', 'let c: Crypto'],
  ['CryptoKey type', 'let k: CryptoKey'],
  ['SubtleCrypto type', 'let s: SubtleCrypto'],
  ['Function call', "Function('return 1')()"],
  // D-SLC-05: the allowlist forms and the banned property names.
  ['process.getBuiltinModule', "process.getBuiltinModule('node:crypto')"],
  ['process computed getBuiltinModule', "process['getBuiltin' + 'Module']('node:crypto')"],
  ['process.env', 'const e = process.env'],
  ['destructured Math member', 'const { random } = Math'],
  ['Math computed member', "Math['ran' + 'dom']()"],
  ['Math alias', 'const m = Math'],
  ['process alias', 'const p = process'],
  // D-SLC-08: other routes to fresh randomness through plain globals and an allowed built-in.
  ['FormData', 'const body = new FormData()'],
  ['FormData type', 'let body: FormData'],
  ['WebSocket', "const ws = new WebSocket('ws://127.0.0.1:1')"],
  ['createObjectURL', 'const u = URL.createObjectURL(x)'],
  ['formData method', 'const body = await x.formData()'],
  ['formData destructured', 'const { formData } = x'],
  // D-SLC-09: node:http exports the same WebSocket constructor.
  ['http.WebSocket', "const ws = new http.WebSocket('ws://127.0.0.1:1')"],
  ['FormData as a property', 'const F = http.FormData'],
  ['mkdtempSync', "const d = fs.mkdtempSync('a')"],
  ['mkdtemp on promises', "const d = await fs.promises.mkdtemp('a')"],
  ['mkdtempDisposableSync element access', "const d = fs['mkdtempDisposableSync']('a')"],
  ['constructor call on a function', "(() => 0).constructor('return 1')()"],
  ['destructured constructor', 'const { constructor: F } = () => 0'],
  ['constructor element access', "x['constructor']"],
  // D-SLC-19: a gzip stream computes a CRC-32 that no import is needed to reach.
  ['CompressionStream', "const s = new CompressionStream('gzip')"],
  ['DecompressionStream', "const s = new DecompressionStream('gzip')"],
  ['CompressionStream as a property', 'const C = streams.CompressionStream'],
  ['DecompressionStream destructured', 'const { DecompressionStream } = streams'],
  ['CompressionStream element access', "const C = streams['CompressionStream']"],
];
for (const [name, code] of bannedGlobals) {
  test(`REQ-LED-05: banned global is rejected: ${name}`, (t) => {
    const fx = fixture(t);
    // padmgr allows Node globals, so only the banned-global rule can fire here.
    addCore(fx, 'packages/padmgr/src/probe.ts', `async function probe(data: Uint8Array, bytes: Uint8Array, x: number, m: object, f: string) {\n  ${code};\n  return [data, bytes, x, m, f];\n}\nexport { probe };\n`);
    assertRejected(run(fx), 'CORE-GLOBAL');
  });
}

for (const name of ['Buffer.from(x)', 'process.env', '__dirname', '__filename']) {
  for (const dir of ['packages/witness/src/core', 'packages/link/src']) {
    test(`REQ-LED-05: ${name} is rejected in portable ${dir}`, (t) => {
      const fx = fixture(t);
      addCore(fx, `${dir}/probe.ts`, `export const v = ${name};\n`);
      assertRejected(run(fx), 'CORE-GLOBAL');
    });
  }
}

test('REQ-LED-05: Buffer and allow-listed process members are allowed outside the portable directories', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "export const v = Buffer.from('x');\nexport const e = process.platform;\n");
  addCore(fx, 'packages/witness/src/node/probe.ts', 'export const w = process.argv;\n');
  assertClean(run(fx));
});

test('REQ-LED-05: allowed Math and process members pass', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', 'export const n = Math.floor(process.argv.length / 2);\n');
  const members = ['abs', 'ceil', 'floor', 'max', 'min', 'round', 'trunc'].map((m) => `Math.${m}(1)`).join(' + ');
  const procs = ['argv', 'exitCode', 'pid', 'platform', 'stderr', 'stdout'].map((m) => `process.${m}`).join(', ');
  // once and kill are allowed as whole statements only (D-SLC-07).
  const statements = "process.once('SIGINT', () => undefined);\nprocess.kill(1, 0);\n";
  addCore(
    fx,
    'packages/padmgr/src/probe2.ts',
    `export const m = ${members};\nexport const p = [${procs}];\nexport const q = Math['floor'](1);\nexport function stop(): void {\n${statements}}\n`,
  );
  assertClean(run(fx));
});

test('REQ-LED-05: an arrow listener passes, and any other listener of process.once is rejected (D-SLC-08)', (t) => {
  const fx = fixture(t);
  addCore(
    fx,
    'packages/padmgr/src/probe.ts',
    "export function stop(): void {\n  process.once('SIGINT', () => undefined);\n  process.once('SIGTERM', (signal: string) => {\n    void signal;\n  });\n}\n",
  );
  assertClean(run(fx));
  const bad = [
    "process.once('SIGINT', function () { return 0; });",
    "process.once('SIGINT', handler);",
    "process.once('SIGINT', handlers.stop);",
    "process.once('SIGINT', handler.bind(null));",
    "process.once('SIGINT');",
    'process.once();',
    "process['once']('SIGINT', function () { return 0; });",
  ];
  for (const use of bad) {
    addCore(
      fx,
      'packages/padmgr/src/probe.ts',
      `declare const handler: () => void;\ndeclare const handlers: { stop: () => void };\nexport function stop(): void {\n  ${use}\n}\n`,
    );
    assertRejected(run(fx), 'CORE-GLOBAL');
  }
});

test('REQ-LED-05: a property name that only contains mkdtemp is not rejected (D-SLC-08)', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', 'declare const x: any;\nexport const a = x.notmkdtemp;\n');
  assertClean(run(fx));
});

test('REQ-LED-03: a package with a src directory and no package.json is rejected (D-SLC-09)', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/real.ts', 'export const x = 1;\n');
  rmSync(join(fx.dir, 'packages', 'link', 'package.json'));
  assertRejected(run(fx), 'CORE-DEP', 'packages/link/package.json');
  writeFileSync(join(fx.dir, 'packages', 'link', 'package.json'), JSON.stringify({ name: '@chitpad/link', type: 'module' }));
  assertClean(run(fx));
  // A package directory with no src has nothing to declare.
  mkdirSync(join(fx.dir, 'packages', 'empty'), { recursive: true });
  assertClean(run(fx));
});

test('REQ-LED-03: a core package must be an ES module (D-SLC-08)', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/real.ts', 'export const x = 1;\n');
  const file = join(fx.dir, 'packages', 'link', 'package.json');
  writeFileSync(file, JSON.stringify({ name: '@chitpad/link', type: 'module' }));
  assertClean(run(fx));
  for (const pkg of [{ name: '@chitpad/link' }, { name: '@chitpad/link', type: 'commonjs' }]) {
    writeFileSync(file, JSON.stringify(pkg));
    assertRejected(run(fx), 'CORE-DEP', 'packages/link/package.json');
  }
});

test('REQ-LED-05: process.once and process.kill whose value is used are rejected', (t) => {
  const fx = fixture(t);
  const uses = [
    "const v = process.once('exit', () => undefined);",
    "process.once('exit', () => undefined)['getBuiltin' + 'Module']('node:crypto');",
    "return process.once('exit', () => undefined);",
    'const k = process.kill(1, 0);',
    'const o = process.once;',
    "await process.once('exit', () => undefined);",
  ];
  for (const use of uses) {
    addCore(fx, 'packages/padmgr/src/probe.ts', `export async function stop(): Promise<unknown> {\n  ${use}\n  return 0;\n}\n`);
    assertRejected(run(fx), 'CORE-GLOBAL');
  }
});

test('REQ-LED-02: an entry under packages/ that is not a real directory is rejected, and .gitkeep is not', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/real.ts', 'export const x = 1;\n');
  writeFileSync(join(fx.dir, 'packages', '.gitkeep'), '');
  assertClean(run(fx));
  writeFileSync(join(fx.dir, 'packages', 'stray.txt'), 'x');
  assertRejected(run(fx), 'CORE-FILE', 'packages/stray.txt');
  rmSync(join(fx.dir, 'packages', 'stray.txt'));
  mkdirSync(join(fx.dir, 'elsewhere', 'src'), { recursive: true });
  try {
    symlinkSync(join(fx.dir, 'elsewhere'), join(fx.dir, 'packages', 'linked'), 'junction');
  } catch {
    t.skip("the platform refused to create a symbolic link");
    return;
  }
  assertRejected(run(fx), 'CORE-FILE', 'packages/linked');
});

test('REQ-LED-05: the allowed process members are the listed ones only', (t) => {
  const fx = fixture(t);
  for (const member of ['env', 'exit', 'cwd', 'stdin', 'nextTick', 'on', 'hrtime', 'memoryUsage']) {
    addCore(fx, 'packages/padmgr/src/probe.ts', `export const v = process.${member};\n`);
    assertRejected(run(fx), 'CORE-GLOBAL');
  }
});

test('REQ-LED-05: a property name that reaches Function or a built-in is rejected on any object', (t) => {
  const fx = fixture(t);
  for (const code of ['x.getBuiltinModule', 'x.binding', 'x.dlopen', "x['binding']", 'const { binding } = x', "const { ['dlopen']: d } = x"]) {
    addCore(fx, 'packages/padmgr/src/probe.ts', `declare const x: any;\n${code};\n`);
    assertRejected(run(fx), 'CORE-GLOBAL');
  }
});

test("REQ-LED-05: a class's own constructor declaration is not a member access", (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', 'export class K {\n  readonly a: number;\n  constructor(a: number) {\n    this.a = a;\n  }\n}\n');
  assertClean(run(fx));
});

test('REQ-LED-04: node:process cannot be imported', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "import p from 'node:process';\nexport const x = p;\n");
  assertRejected(run(fx), 'CORE-IMPORT');
});

test('REQ-LED-04: node:process is on no built-in list in the real manifest', () => {
  const manifest = JSON.parse(readFileSync(join(repo, 'core-manifest.json'), 'utf8'));
  for (const [dir, list] of Object.entries(manifest.builtins)) {
    assert.ok(!list.includes('node:process'), dir);
  }
  assert.deepEqual(manifest.builtins['packages/local/src/'], ['node:fs', 'node:path']);
});

// ---------------------------------------------------------------- REQ-LED-02 (CORE-FILE)

test('REQ-LED-02: a file that is not .ts under src is rejected', (t) => {
  const fx = fixture(t);
  for (const name of ['helper.js', 'data.json', 'helper.mjs', 'x.node', 'x.wasm', 'x.mts']) {
    mkdirSync(join(fx.dir, 'packages', 'link', 'src'), { recursive: true });
    writeFileSync(join(fx.dir, 'packages', 'link', 'src', name), 'x');
    assertRejected(run(fx), 'CORE-FILE', `packages/link/src/${name}`);
    rmSync(join(fx.dir, 'packages', 'link', 'src', name));
  }
});

test('REQ-LED-02: a symbolic link under src is rejected', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/real.ts', 'export const x = 1;\n');
  mkdirSync(join(fx.dir, 'packages', 'other'), { recursive: true });
  /** @type {Array<[string, string, 'file' | 'dir' | 'junction']>} */
  const links = [
    ['alias.ts', join(fx.dir, 'packages', 'link', 'src', 'real.ts'), 'file'],
    ['dirlink', join(fx.dir, 'packages', 'other'), 'junction'],
  ];
  for (const [name, target, type] of links) {
    try {
      symlinkSync(target, join(fx.dir, 'packages', 'link', 'src', name), type);
    } catch {
      t.skip(`the platform refused to create a symbolic link (${name})`);
      continue;
    }
    assertRejected(run(fx), 'CORE-FILE', `packages/link/src/${name}`);
    rmSync(join(fx.dir, 'packages', 'link', 'src', name), { recursive: true, force: true });
  }
});

test('REQ-LED-05: property names that equal a banned global are not references', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/probe.ts', 'export const o = { crypto: 1, self: 2 };\nexport const a = o.crypto + o.self;\n');
  assertClean(run(fx));
});

test('REQ-LED-05: Function as a type annotation is not a constructor call', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/probe.ts', 'export type Callback = Function;\n');
  assertClean(run(fx));
});

// ---------------------------------------------------------------- REQ-LED-06

test('REQ-LED-06: the excepted file may import node:crypto (positive control)', (t) => {
  const fx = fixture(t);
  addCore(fx, PLACEHOLDER, "import { randomFillSync } from 'node:crypto';\nexport const fill = randomFillSync;\n", { ledger: 'L-09' });
  assertClean(run(fx));
});

test('REQ-LED-06: the excepted file may not use a specifier outside its allow list', (t) => {
  const fx = fixture(t);
  addCore(fx, PLACEHOLDER, "import https from 'node:https';\nexport const h = https;\n", { ledger: 'L-09' });
  assertRejected(run(fx), 'CORE-EXCEPTION');
});

test('REQ-LED-06: a sibling of the excepted file may not import node:crypto', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/provision/src/sources/file.ts', "import { randomFillSync } from 'node:crypto';\nexport const fill = randomFillSync;\n", { ledger: 'L-10' });
  assertRejected(run(fx), 'CORE-IMPORT');
});

test('REQ-LED-06: an exception with a non-computational ledger tag is rejected', (t) => {
  const fx = fixture(t);
  const manifest = readManifest(fx);
  manifest.exceptions[0].ledger = 'L-08';
  writeManifest(fx, manifest);
  assertRejected(run(fx), 'CORE-EXCEPTION');
});

test('REQ-LED-06: an exception naming an unknown ledger id is rejected', (t) => {
  const fx = fixture(t);
  const manifest = readManifest(fx);
  manifest.exceptions[0].ledger = 'L-99';
  writeManifest(fx, manifest);
  assertRejected(run(fx), 'CORE-EXCEPTION');
});

test('REQ-LED-06: an excepted file imported from outside its package is rejected', (t) => {
  const fx = fixture(t);
  addCore(fx, PLACEHOLDER, "import { randomFillSync } from 'node:crypto';\nexport const fill = randomFillSync;\n", { ledger: 'L-09' });
  addCore(fx, 'packages/link/src/probe.ts', "import { fill } from '../../provision/src/sources/placeholder-os.ts';\nexport const f = fill;\n");
  const result = run(fx);
  assert.ok(/CORE-EXCEPTION|CORE-IMPORT/.test(result.out), result.out);
  assertRejected(result, 'packages/link/src/probe.ts');
});

test('REQ-LED-06: an excepted file imported from inside its importable_from prefix passes', (t) => {
  const fx = fixture(t);
  addCore(fx, PLACEHOLDER, "import { randomFillSync } from 'node:crypto';\nexport const fill = randomFillSync;\n", { ledger: 'L-09' });
  addCore(fx, 'packages/provision/src/probe.ts', "import { fill } from './sources/placeholder-os.ts';\nexport const f = fill;\n");
  assertClean(run(fx));
});

test('REQ-LED-06: the exception list is pinned', () => {
  const manifest = JSON.parse(readFileSync(join(repo, 'core-manifest.json'), 'utf8'));
  assert.equal(manifest.exceptions.length, 1);
  assert.equal(manifest.exceptions[0].path, PLACEHOLDER);
  assert.equal(manifest.exceptions[0].ledger, 'L-09');
  assert.deepEqual(manifest.exceptions[0].allow, ['node:crypto']);
  assert.deepEqual(manifest.exceptions[0].importable_from, ['packages/provision/src/']);
});

test('REQ-LED-06: lint:core fails unless the exceptions are exactly the pinned entry (D-SLC-19)', (t) => {
  const fx = fixture(t);
  const pinned = readManifest(fx).exceptions[0];
  /** @type {Array<[string, (e: any[]) => any[]]>} */
  const changes = [
    ['a wider allow list', (e) => [{ ...e[0], allow: ['node:crypto', 'node:tls'] }]],
    ['another allow entry instead', (e) => [{ ...e[0], allow: ['node:tls'] }]],
    ['a second entry', (e) => [e[0], { ...e[0], path: 'packages/provision/src/sources/other.ts' }]],
    ['a wider importable_from', (e) => [{ ...e[0], importable_from: ['packages/'] }]],
    ['another ledger id', (e) => [{ ...e[0], ledger: 'L-10' }]],
    ['another path', (e) => [{ ...e[0], path: 'packages/provision/src/sources/file.ts' }]],
    ['an extra key', (e) => [{ ...e[0], extra: 1 }]],
    ['no entry', () => []],
  ];
  for (const [name, change] of changes) {
    const manifest = readManifest(fx);
    manifest.exceptions = change([pinned]);
    writeManifest(fx, manifest);
    const result = run(fx);
    assert.ok(result.status !== 0 && result.out.includes('CORE-EXCEPTION'), `${name} should be rejected with CORE-EXCEPTION:\n${result.out}`);
  }
  // The reason text is not compared.
  const manifest = readManifest(fx);
  manifest.exceptions = [{ ...pinned, reason: 'another reason' }];
  writeManifest(fx, manifest);
  assertClean(run(fx));
});

test('REQ-LED-06: the exception is reported on every run', () => {
  const result = spawnSync(process.execPath, [checker], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.ok(result.stdout.includes(PLACEHOLDER), result.stdout);
  assert.ok(result.stdout.includes('L-09'), result.stdout);
});

// ---------------------------------------------------------------- REQ-LED-07

test('REQ-LED-07: lint runs ESLint and then the core check, and the core check is in the gate', () => {
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['lint:core'], 'node tools/check-core.mjs');
  assert.match(pkg.scripts.lint, /^eslint .* && npm run lint:core$/);
  for (const script of ['build', 'typecheck', 'lint', 'lint:core', 'test']) assert.ok(pkg.scripts[script], script);
});

// ---------------------------------------------------------------- REQ-SLC-01

test('REQ-SLC-01: no third-party runtime dependency anywhere in the repository', () => {
  const rootPkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(rootPkg[field], undefined, `root ${field}`);
  }
  assert.equal(rootPkg.engines.node, '>=24');
  const result = spawnSync(process.execPath, [checker], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

// REQ-LED-04 (D-SLC-12): node:util gives parseArgs and nothing else.
// Each example also has a bite: the same probe is run against a copy of the checker with the
// narrowing removed, and must then pass, which shows the example rejects because of the narrowing.
const NARROWING = "spec === 'node:util' && !parseArgsOnly";

/**
 * Runs a copy of the checker with one text replaced (D-SLC-19, CANON-0066). The copy is written into a directory made with
 * mkdtempSync under the OS temp directory and removed when the test ends; nothing is written under tools/. Its `typescript`
 * import is rewritten to the file URL the repository resolves it to.
 * @param {import('node:test').TestContext} t
 * @param {Fixture} fx
 * @param {string} from the text to replace; it must occur exactly once in the checker
 * @param {string} to
 */
function runMutant(t, fx, from, to) {
  const source = readFileSync(checker, 'utf8');
  assert.equal(source.split(from).length, 2, `"${from}" should occur exactly once in the checker`);
  const IMPORT = "import ts from 'typescript';";
  assert.equal(source.split(IMPORT).length, 2, 'the typescript import should occur exactly once in the checker');
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-mutant-'));
  try {
    const mutant = join(dir, 'check-core.mjs');
    writeFileSync(mutant, source.replace(IMPORT, () => `import ts from ${JSON.stringify(import.meta.resolve('typescript'))};`).replace(from, () => to));
    const result = spawnSync(process.execPath, [mutant, '--root', fx.dir], { encoding: 'utf8' });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs a copy of the checker with the node:util narrowing removed. */
const runWithoutNarrowing = (/** @type {import('node:test').TestContext} */ t, /** @type {Fixture} */ fx) => runMutant(t, fx, NARROWING, 'false');

/** @type {Array<[string, string]>} */
const utilNarrowing = [
  ['another named import', "import { inspect } from 'node:util'"],
  ['parseArgs with another name', "import { parseArgs, types } from 'node:util'"],
  ['default import', "import util from 'node:util'"],
  ['namespace import', "import * as util from 'node:util'"],
  ['bare import', "import 'node:util'"],
  ['type-only import of another name', "import type { InspectOptions } from 'node:util'"],
  ['re-export of another name', "export { inspect } from 'node:util'"],
  ['export star', "export * from 'node:util'"],
  ['dynamic import', "const u = await import('node:util')"],
  ['import type', "type T = import('node:util').InspectOptions"],
];
for (const [name, code] of utilNarrowing) {
  test(`REQ-LED-04: node:util gives parseArgs and nothing else: ${name}`, (t) => {
    const fx = fixture(t);
    addCore(fx, 'packages/padmgr/src/probe.ts', `${code};\n`);
    assertRejected(run(fx), 'CORE-IMPORT');
    // Bite: without the narrowing the same probe passes.
    assertClean(runWithoutNarrowing(t, fx));
  });
}

test('REQ-LED-04: parseArgs from node:util passes', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "import { parseArgs } from 'node:util'; import { parseArgs as p } from 'node:util'; export const f = [parseArgs, p];\n");
  assertClean(run(fx));
});

test('REQ-LED-04: a name imported under the name parseArgs is still rejected', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/padmgr/src/probe.ts', "import { inspect as parseArgs } from 'node:util'; export const f = parseArgs;\n");
  assertRejected(run(fx), 'CORE-IMPORT');
});

// REQ-LED-04 (D-SLC-19, lane B, CANON-0004): entry points of a package, and subpath imports.
/**
 * A link package with one listed core file, and the given fields in its package.json.
 * @param {Fixture} fx
 * @param {Record<string, unknown>} fields
 * @param {Record<string, string>} [extraFiles] more core files, path to ledger id
 */
function packageWith(fx, fields, extraFiles = {}) {
  addCore(fx, 'packages/link/src/index.ts', 'export const a = 1;\n');
  for (const path of Object.keys(extraFiles)) addCore(fx, path, 'export const b = 1;\n');
  writeFileSync(join(fx.dir, 'packages', 'link', 'package.json'), JSON.stringify({ name: '@chitpad/link', type: 'module', ...fields }));
}

/** @type {Array<[string, Record<string, unknown>]>} */
const badEntryPoints = [
  ['exports outside src', { exports: { './x': './vendor/x.js' } }],
  ['exports in a condition outside src', { exports: { '.': { node: './lib/index.js' } } }],
  ['imports', { imports: { '#x': './src/index.ts' } }],
  ['main', { main: './src/index.ts' }],
  ['bin with a ".." segment', { bin: { x: './dist/../vendor/x.js' } }],
  // Beyond the five of the spec.
  ['exports as a string outside src', { exports: './index.js' }],
  ['exports to a src file that is not listed', { exports: { '.': './src/index.ts', './y': './src/unlisted.ts' } }],
  ['exports to a src file that is not .ts', { exports: { '.': './src/index.js' } }],
  ['exports with a ".." segment', { exports: { '.': './src/../src/index.ts' } }],
  ['exports deep in nested conditions', { exports: { '.': { import: { node: { default: './src/index.ts' }, browser: './vendor/b.js' } } } }],
  ['exports in an array', { exports: { '.': ['./src/index.ts', './vendor/b.js'] } }],
  ['exports with a null target', { exports: { '.': './src/index.ts', './x': null } }],
  ['bin outside dist', { bin: { x: './src/bin.js' } }],
  ['bin with a backslash ".." segment', { bin: { x: './dist/..\\..\\x.js' } }],
  ['bin with a backslash in place of a slash (also fails the ./dist/ prefix)', { bin: { x: './dist\\bin.js' } }],
  ['bin that is not .js', { bin: { x: './dist/bin.ts' } }],
  ['bin as a string outside dist', { bin: './bin.js' }],
];
for (const [name, fields] of badEntryPoints) {
  test(`REQ-LED-04: an entry point outside the core path is rejected: ${name}`, (t) => {
    const fx = fixture(t);
    packageWith(fx, fields);
    assertRejected(run(fx), 'CORE-DEP');
  });
}

test('REQ-LED-04: entry points inside the core path pass', (t) => {
  const fx = fixture(t);
  packageWith(
    fx,
    { exports: { '.': './src/index.ts', './sub': { import: './src/sub/a.ts', default: ['./src/sub/a.ts'] } }, bin: { x: './dist/bin.js', y: './dist/node/bin.js' } },
    { 'packages/link/src/sub/a.ts': 'L-16' },
  );
  assertClean(run(fx));
});

test('REQ-LED-04: the exports check bites (D-SLC-19)', (t) => {
  const fx = fixture(t);
  packageWith(fx, { exports: { './x': './vendor/x.js' } });
  assertRejected(run(fx), 'CORE-DEP');
  // Bite: without the walk of "exports" the same package passes.
  assertClean(runMutant(t, fx, 'if (json.exports !== undefined) walkExports(json.exports', 'if (false) walkExports(json.exports'));
});

test('REQ-LED-04: a workspace subpath import is rejected', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/engine.ts', 'export const x = 1;\n');
  addCore(fx, 'packages/client/src/probe.ts', "import { x } from '@chitpad/link/src/engine.ts';\nexport const y = x;\n");
  assertRejected(run(fx), 'CORE-IMPORT', 'packages/client/src/probe.ts');
  // Bite: with the subpath term of the workspace regex restored the same probe passes.
  assertClean(runMutant(t, fx, '/^@chitpad\\/([a-z0-9-]+)$/.exec(spec)', '/^@chitpad\\/([a-z0-9-]+)(\\/.*)?$/.exec(spec)'));
});

test('REQ-LED-04: the bare workspace import still passes', (t) => {
  const fx = fixture(t);
  addCore(fx, 'packages/link/src/index.ts', 'export const x = 1;\n');
  addCore(fx, 'packages/client/src/probe.ts', "import { x } from '@chitpad/link';\nexport const y = x;\n");
  assertClean(run(fx));
});
