// REQ-PAD-04 and REQ-PAD-07: repository-wide source searches for the pad file names and for unsafe allocation.
// Separate from check-core.test.mjs, which tests the checker itself.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');

/** @param {string} dir @param {string} [base] @returns {string[]} */
function sourceFiles(dir, base = root) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(join(base, dir), { withFileTypes: true })) {
    const child = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') out.push(...sourceFiles(child, base));
    } else if (/\.(ts|mjs|js)$/.test(entry.name)) {
      out.push(child);
    }
  }
  return out;
}

/** @param {string[]} dirs @param {string[]} needles @param {string} [base] */
function matches(dirs, needles, base = root) {
  /** @type {string[]} */
  const found = [];
  for (const dir of dirs) {
    for (const file of sourceFiles(dir, base)) {
      const text = readFileSync(join(base, file), 'utf8');
      for (const needle of needles) if (text.includes(needle)) found.push(`${file}: ${needle}`);
    }
  }
  return found;
}

const PAD_NAMES = ['a2b.pad', 'b2a.pad', 'state.json'];

/**
 * The `src` directory of every package under `base/packages` except the two owners, found by listing the directory, so that
 * `local` is covered and so is a package added later (D-SLC-19, CANON-0031).
 * @param {string} [base]
 */
function searchedDirs(base = root) {
  return readdirSync(join(base, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== 'padmgr' && e.name !== 'provision' && existsDir(`packages/${e.name}/src`, base))
    .map((e) => `packages/${e.name}/src`)
    .sort();
}

test('REQ-PAD-04 pad file names stay inside the two owning packages', () => {
  const dirs = searchedDirs();
  assert.ok(dirs.includes('packages/local/src') && dirs.includes('packages/link/src'), JSON.stringify(dirs));
  const found = matches(dirs, PAD_NAMES);
  assert.deepEqual(found, []);
  // The search would be vacuous if the owners did not contain the names.
  assert.ok(matches(['packages/padmgr/src'], ['a2b.pad', 'b2a.pad', 'state.json']).length >= 3);
  assert.ok(matches(['packages/provision/src'], ['a2b.pad', 'b2a.pad', 'state.json']).length >= 3);
});

test('REQ-PAD-07 unsafe allocation is not used for pad bytes', () => {
  const found = matches(['packages/padmgr/src', 'packages/provision/src'], ['allocUnsafe']);
  assert.deepEqual(found, []);
});

/** @param {string} dir @param {string} [base] */
function existsDir(dir, base = root) {
  try {
    readdirSync(join(base, dir));
    return true;
  } catch {
    return false;
  }
}

test('REQ-PAD-04 the search finds a pad file name planted in a copy, in an existing package and in a new one', (t) => {
  const copy = mkdtempSync(join(tmpdir(), 'chitpad-pad-boundary-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(join(root, 'packages'), join(copy, 'packages'), { recursive: true, filter: (from) => !/[\\/](node_modules|dist)([\\/]|$)/.test(from) });
  assert.deepEqual(matches(searchedDirs(copy), PAD_NAMES, copy), [], 'the copy is clean before planting');
  for (const pkg of ['local', 'zz-new-package']) {
    mkdirSync(join(copy, 'packages', pkg, 'src'), { recursive: true });
    writeFileSync(join(copy, 'packages', pkg, 'src', 'planted.ts'), "export const f = 'a2b.pad';\n");
  }
  const found = matches(searchedDirs(copy), PAD_NAMES, copy);
  assert.deepEqual(found, ['packages/local/src/planted.ts: a2b.pad', 'packages/zz-new-package/src/planted.ts: a2b.pad']);
});
