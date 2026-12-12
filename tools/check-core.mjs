// The core-path checker (REQ-LED-01 to REQ-LED-06). Tooling, not core: it may use the
// TypeScript compiler API and any Node built-in.
//
//   node tools/check-core.mjs [--root <dir>]
//
// Exit 0: no finding. Exit 1: at least one finding (printed to stderr, one per line, as
// "<RULE-ID> <location> <message>"). Exit 2: the checker could not run (missing ledger).
// Every run prints the manifest exceptions with their reasons on stdout (REQ-LED-06).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/** @typedef {{ rule: string, where: string, message: string }} Finding */
/** @typedef {{ path: string, allow: string[], ledger: string, importable_from: string[], reason: string }} ExceptionEntry */
/** @typedef {{ id: string, cells: string[] }} Row */

const LEDGER_PATH = 'docs/specs/assumptions-ledger.md';
const MANIFEST_PATH = 'core-manifest.json';
const MANIFEST_FORMAT = 'chitpad-core-manifest/1';
const CORE_GLOB = 'packages/*/src/**/*.ts';
/**
 * The one permitted exception, pinned here (REQ-LED-06, D-SLC-19). `lint:core` fails unless the manifest's `exceptions` hold
 * exactly this entry; the `reason` text is not compared. A second entry, or a wider `allow`, is a spec amendment.
 */
const PINNED_EXCEPTION = {
  path: 'packages/provision/src/sources/placeholder-os.ts',
  allow: ['node:crypto'],
  ledger: 'L-09',
  importable_from: ['packages/provision/src/'],
};

const TAGS = ['THEOREM', 'THRESHOLD', 'CUSTODY', 'COMPUTATIONAL', 'NONE'];

/** Directories written to be portable to Workers (REQ-LED-05). */
const PORTABLE_DIRS = ['packages/link/src/', 'packages/witness/src/core/'];

const BANNED_GLOBALS = new Set([
  'crypto', 'Crypto', 'SubtleCrypto', 'CryptoKey', 'WebAssembly', 'eval', 'Function', 'require',
  'BigInt', 'globalThis', 'global', 'self', 'window', 'FormData', 'WebSocket', 'CompressionStream', 'DecompressionStream',
]);
const PORTABLE_BANNED_GLOBALS = new Set(['Buffer', 'process', '__dirname', '__filename']);

/**
 * `Math` and `process` may appear only as the object of a member access with a literal name from
 * these lists (REQ-LED-05, D-SLC-05). Adding a name is a spec amendment.
 * @type {Record<string, Set<string>>}
 */
const ALLOWED_MEMBERS = {
  Math: new Set(['abs', 'ceil', 'floor', 'max', 'min', 'round', 'trunc']),
  process: new Set(['argv', 'exitCode', 'kill', 'once', 'pid', 'platform', 'stderr', 'stdout']),
};

/**
 * Members whose call must stand alone as an expression statement: `process.once(...)` returns `process`, so a
 * used value would hand back the object itself (REQ-LED-05, D-SLC-07).
 */
const STATEMENT_ONLY_MEMBERS = new Set(['process.once', 'process.kill']);

/** Property names that may not be named on any object (REQ-LED-05, D-SLC-05). */
const BANNED_PROPERTY_NAMES = new Set(['constructor', 'getBuiltinModule', 'binding', 'dlopen', 'createObjectURL', 'formData', 'WebSocket', 'FormData', 'CompressionStream', 'DecompressionStream']);

/** Whether `name` may not be named on any object: the listed names and every `mkdtemp*` (D-SLC-08). */
const isBannedPropertyName = (/** @type {string} */ name) => BANNED_PROPERTY_NAMES.has(name) || name.startsWith('mkdtemp');

/**
 * Which @chitpad packages each package's source may import (REQ-SLC-02, REQ-LED-04, D-SLC-06).
 * @type {Record<string, string[]>}
 */
const ALLOWED_WORKSPACE_IMPORTS = {
  link: [],
  local: ['link'],
  padmgr: ['link', 'local'],
  provision: ['link', 'local'],
  witness: ['link', 'local'],
  client: ['link', 'local'],
};

/** @param {string} p */
const posix = (p) => p.split(sep).join('/');

/**
 * Cells of a markdown table row, outer pipes removed, each trimmed.
 * @param {string} line
 */
function splitRow(line) {
  const trimmed = line.trim();
  const inner = trimmed.slice(1, trimmed.endsWith('|') ? -1 : undefined);
  return inner.split('|').map((cell) => cell.trim());
}

/**
 * Data rows of the table between two ledger markers.
 * @param {string} text
 * @param {string} name
 * @returns {Row[]}
 */
function ledgerTable(text, name) {
  const start = `<!-- ledger:${name}:start -->`;
  const end = `<!-- ledger:${name}:end -->`;
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from < 0 || to < 0 || to < from) throw new Error(`ledger markers for "${name}" not found`);
  const lines = text.slice(from + start.length, to).split(/\r?\n/).filter((l) => l.trim().startsWith('|'));
  // The first line is the header, the second the separator.
  return lines.slice(2).map((line) => {
    const cells = splitRow(line);
    return { id: cells[0] ?? '', cells };
  });
}

/** @param {string} cell */
const hasTag = (cell) => TAGS.some((tag) => new RegExp(`\\b${tag}\\b`).test(cell));

/**
 * REQ-LED-01. Returns the component rows for later rules.
 * @param {string} root
 * @param {Finding[]} findings
 */
function checkLedger(root, findings) {
  const file = join(root, LEDGER_PATH);
  if (!existsSync(file)) throw new Error(`${LEDGER_PATH} not found under ${root}`);
  const text = readFileSync(file, 'utf8');
  for (const row of ledgerTable(text, 'claims')) {
    const [, , bound = '', restsOn = '', dependsOn = ''] = row.cells;
    if (bound === '' || restsOn === '' || dependsOn === '') {
      findings.push({ rule: 'LEDGER-BOUND', where: row.id, message: 'claim has an empty Bound, Rests on or Depends on cell' });
    } else if (!/\d/.test(bound)) {
      findings.push({ rule: 'LEDGER-BOUND', where: row.id, message: `Bound "${bound}" contains no digit` });
    }
    if (!hasTag(restsOn)) {
      findings.push({ rule: 'LEDGER-TAG', where: row.id, message: 'Rests on cell contains none of the five tags' });
    }
  }
  const components = ledgerTable(text, 'components');
  for (const row of components) {
    if (!hasTag(row.cells[2] ?? '')) {
      findings.push({ rule: 'LEDGER-TAG', where: row.id, message: 'Rests on cell contains none of the five tags' });
    }
  }
  return components;
}

/**
 * Every file matching packages/*\/src/**\/*.ts, as root-relative posix paths. Anything under a
 * `src` directory that is not a directory or a regular `.ts` file (a symbolic link, another
 * extension) is a `CORE-FILE` finding, and so is an entry directly under `packages/` that is not a real
 * directory (REQ-LED-02, D-SLC-05, D-SLC-07).
 * @param {string} root
 * @param {Finding[]} findings
 */
function listCoreFiles(root, findings) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(child);
      else findings.push({ rule: 'CORE-FILE', where: child, message: 'not a directory or a regular .ts file' });
    }
  };
  const packages = join(root, 'packages');
  if (existsSync(packages)) {
    for (const pkg of readdirSync(packages, { withFileTypes: true })) {
      // Every entry directly under packages/ is a real directory, `.gitkeep` excepted (D-SLC-07).
      if (!pkg.isDirectory()) {
        if (pkg.name !== '.gitkeep') findings.push({ rule: 'CORE-FILE', where: `packages/${pkg.name}`, message: 'not a real directory' });
        continue;
      }
      if (existsSync(join(packages, pkg.name, 'src'))) walk(`packages/${pkg.name}/src`);
    }
  }
  return out.sort();
}

/**
 * REQ-LED-03.
 * @param {string} root
 * @param {Finding[]} findings
 */
function checkDependencies(root, findings) {
  const packages = join(root, 'packages');
  if (!existsSync(packages)) return;
  for (const pkg of readdirSync(packages, { withFileTypes: true })) {
    const file = join(packages, pkg.name, 'package.json');
    if (!pkg.isDirectory()) continue;
    const where = `packages/${pkg.name}/package.json`;
    if (!existsSync(file)) {
      // Without it nothing declares the package an ES module or lists its dependencies (D-SLC-09).
      if (existsSync(join(packages, pkg.name, 'src'))) findings.push({ rule: 'CORE-DEP', where, message: 'a package with a src directory needs a package.json' });
      continue;
    }
    /** @type {Record<string, unknown>} */
    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      findings.push({ rule: 'CORE-DEP', where, message: 'package.json is not valid JSON' });
      continue;
    }
    // A core package is an ES module: with that, no core function is called with `this` set to the global object (D-SLC-08).
    if (existsSync(join(packages, pkg.name, 'src')) && json.type !== 'module') {
      findings.push({ rule: 'CORE-DEP', where, message: 'a core package must set "type": "module"' });
    }
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const block = json[field];
      if (block === undefined) continue;
      if (typeof block !== 'object' || block === null) {
        findings.push({ rule: 'CORE-DEP', where, message: `${field} is not an object` });
        continue;
      }
      for (const name of Object.keys(block)) {
        if (!name.startsWith('@chitpad/')) {
          findings.push({ rule: 'CORE-DEP', where, message: `${field} names third-party package "${name}"` });
        }
      }
    }
  }
}

/**
 * REQ-LED-04 (D-SLC-19): every entry point of a package leads into `src/` (a `.ts` file the manifest lists) or, for a `bin`,
 * into `dist/`. `imports` and `main` are not allowed. So no file outside the checked path enters a product binary through
 * a field the checker does not read.
 * @param {string} root
 * @param {Record<string, unknown>} files the manifest's `files` map
 * @param {Finding[]} findings
 */
function checkEntryPoints(root, files, findings) {
  const packages = join(root, 'packages');
  if (!existsSync(packages)) return;
  for (const pkg of readdirSync(packages, { withFileTypes: true })) {
    const file = join(packages, pkg.name, 'package.json');
    if (!pkg.isDirectory() || !existsSync(file)) continue;
    const where = `packages/${pkg.name}/package.json`;
    /** @type {Record<string, unknown>} */
    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue; // reported by checkDependencies
    }
    /** @param {string} message */
    const fail = (message) => findings.push({ rule: 'CORE-DEP', where, message });
    if (json.imports !== undefined) fail('"imports" is not allowed');
    if (json.main !== undefined) fail('"main" is not allowed');
    /** @param {unknown} value @param {string} at */
    const walkExports = (value, at) => {
      if (typeof value === 'string') {
        const m = /^\.\/(src\/.+\.ts)$/.exec(value);
        const listed = m !== null && !(m[1] ?? '').split('/').includes('..') && `packages/${pkg.name}/${m[1]}` in files;
        if (!listed) fail(`exports target at ${at} ("${value}") is not a ./src/<path>.ts file listed in the manifest`);
      } else if (Array.isArray(value)) {
        value.forEach((v, i) => walkExports(v, `${at}[${i}]`));
      } else if (typeof value === 'object' && value !== null) {
        for (const [key, v] of Object.entries(value)) walkExports(v, `${at}.${key}`);
      } else {
        fail(`exports target at ${at} is not a string, array or object`);
      }
    };
    if (json.exports !== undefined) walkExports(json.exports, 'exports');
    if (json.bin !== undefined) {
      const bins = typeof json.bin === 'string' ? [json.bin] : typeof json.bin === 'object' && json.bin !== null ? Object.values(json.bin) : [undefined];
      for (const value of bins) {
        const ok = typeof value === 'string' && /^\.\/dist\/.+\.js$/.test(value) && !value.includes('\\') && !value.split('/').includes('..');
        if (!ok) fail(`bin value ${JSON.stringify(value)} is not ./dist/<path>.js without a ".." segment or a backslash`);
      }
    }
  }
}

/**
 * Parses and validates the manifest. Returns null when it is unusable.
 * @param {string} root
 * @param {Finding[]} findings
 * @param {Row[]} components
 * @param {string[]} coreFiles
 */
function checkManifest(root, findings, components, coreFiles) {
  const file = join(root, MANIFEST_PATH);
  if (!existsSync(file)) {
    findings.push({ rule: 'CORE-MANIFEST', where: MANIFEST_PATH, message: 'core-manifest.json not found' });
    return null;
  }
  /** @type {any} */
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    findings.push({ rule: 'CORE-MANIFEST', where: MANIFEST_PATH, message: 'not valid JSON' });
    return null;
  }
  const shapeOk =
    manifest !== null &&
    typeof manifest === 'object' &&
    manifest.format === MANIFEST_FORMAT &&
    Array.isArray(manifest.core) &&
    manifest.core.length === 1 &&
    manifest.core[0] === CORE_GLOB &&
    manifest.builtins !== null && typeof manifest.builtins === 'object' &&
    manifest.files !== null && typeof manifest.files === 'object' &&
    Array.isArray(manifest.exceptions);
  if (!shapeOk) {
    findings.push({
      rule: 'CORE-MANIFEST',
      where: MANIFEST_PATH,
      message: `expected format "${MANIFEST_FORMAT}", core exactly ["${CORE_GLOB}"], and builtins, files and exceptions`,
    });
    return null;
  }
  /** @param {any} e */
  const entryOk = (e) =>
    e !== null && typeof e === 'object' &&
    typeof e.path === 'string' && typeof e.ledger === 'string' && typeof e.reason === 'string' &&
    Array.isArray(e.allow) && Array.isArray(e.importable_from);
  if (!manifest.exceptions.every(entryOk)) {
    findings.push({
      rule: 'CORE-MANIFEST',
      where: MANIFEST_PATH,
      message: 'every exception needs path, allow, ledger, importable_from and reason',
    });
    return null;
  }
  const ledgerIds = new Set(components.map((row) => row.id));
  /** @type {Record<string, unknown>} */
  const files = manifest.files;
  const coreSet = new Set(coreFiles);
  for (const path of coreFiles) {
    if (!(path in files)) {
      findings.push({ rule: 'CORE-MANIFEST', where: path, message: 'core file is not listed in core-manifest.json' });
    }
  }
  for (const [path, id] of Object.entries(files)) {
    if (!coreSet.has(path)) {
      findings.push({ rule: 'CORE-MANIFEST', where: path, message: 'manifest lists a file that is not an existing core file' });
    }
    if (typeof id !== 'string' || !ledgerIds.has(id)) {
      findings.push({ rule: 'CORE-MANIFEST', where: path, message: `ledger id "${String(id)}" is not a row of the component ledger` });
    }
  }
  return manifest;
}

/**
 * REQ-LED-06, the entry-level rule: the ledger row must be tagged COMPUTATIONAL.
 * @param {ExceptionEntry[]} exceptions
 * @param {Row[]} components
 * @param {Finding[]} findings
 */
function checkExceptionEntries(exceptions, components, findings) {
  for (const entry of exceptions) {
    const row = components.find((r) => r.id === entry.ledger);
    if (row === undefined || !/\bCOMPUTATIONAL\b/.test(row.cells[2] ?? '')) {
      findings.push({
        rule: 'CORE-EXCEPTION',
        where: entry.path,
        message: `ledger id "${entry.ledger}" is not a component row tagged COMPUTATIONAL`,
      });
    }
  }
}

/**
 * @param {Record<string, string[]>} builtins
 * @param {string} path
 * @returns {string[]}
 */
function allowedBuiltins(builtins, path) {
  let best = '';
  for (const prefix of Object.keys(builtins)) {
    if (path.startsWith(prefix) && prefix.length > best.length) best = prefix;
  }
  return best === '' ? [] : (builtins[best] ?? []);
}

/** @param {ts.Node} node @param {ts.SourceFile} sf */
const lineOf = (node, sf) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

/**
 * Whether an identifier is a name rather than a reference to a global.
 * @param {ts.Identifier} id
 */
function isNameOnly(id) {
  const parent = id.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return true;
  if (ts.isQualifiedName(parent) && parent.right === id) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === id) return true;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === id
  ) {
    return true;
  }
  return false;
}

/** @param {ts.Expression} e */
function stringKey(e) {
  return ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e.text : undefined;
}

/**
 * Whether `Math` or `process` here is the object of a member access whose name is a literal on
 * the allow list (REQ-LED-05). Anything else (a bare reference, an alias, a destructuring, a
 * computed key) is not.
 * @param {ts.Identifier} id
 */
function isAllowedMemberObject(id) {
  const parent = id.parent;
  const allowed = ALLOWED_MEMBERS[id.text];
  if (allowed === undefined) return false;
  /** @type {string | undefined} */
  let key;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === id) key = parent.name.text;
  else if (ts.isElementAccessExpression(parent) && parent.expression === id) key = stringKey(parent.argumentExpression);
  if (key === undefined || !allowed.has(key)) return false;
  if (STATEMENT_ONLY_MEMBERS.has(`${id.text}.${key}`)) {
    // The member must be called, and the call must be a whole statement: its value is never used. The listener of
    // process.once must be an arrow function written in place: it has no `this`, so it cannot reach `process` (D-SLC-08).
    const call = parent.parent;
    if (!ts.isCallExpression(call) || call.expression !== parent || !ts.isExpressionStatement(call.parent)) return false;
    return key !== 'once' || (call.arguments.length === 2 && ts.isArrowFunction(/** @type {ts.Expression} */ (call.arguments[1])));
  }
  return true;
}

/**
 * True for a named import whose every imported name is parseArgs (a local alias is fine).
 * @param {ts.ImportDeclaration} node
 */
function importsOnlyParseArgs(node) {
  const clause = node.importClause;
  if (clause === undefined || clause.name !== undefined) return false;
  const bindings = clause.namedBindings;
  if (bindings === undefined || !ts.isNamedImports(bindings) || bindings.elements.length === 0) return false;
  return bindings.elements.every((e) => (e.propertyName ?? e.name).text === 'parseArgs');
}

/**
 * Checks one core file: imports (REQ-LED-04, REQ-LED-06) and globals (REQ-LED-05).
 * @param {{ root: string, path: string, manifest: any, coreSet: Set<string>, findings: Finding[] }} ctx
 */
function checkFile(ctx) {
  const { root, path, manifest, coreSet, findings } = ctx;
  const text = readFileSync(join(root, path), 'utf8');
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** @type {ExceptionEntry[]} */
  const exceptions = manifest.exceptions;
  const own = exceptions.find((e) => e.path === path);
  const portable = PORTABLE_DIRS.some((dir) => path.startsWith(dir));
  const builtinList = allowedBuiltins(manifest.builtins, path);
  const packageName = path.split('/')[1] ?? '';

  /** @param {string} rule @param {ts.Node} node @param {string} message */
  const report = (rule, node, message) => findings.push({ rule, where: `${path}:${lineOf(node, sf)}`, message });

  /**
   * @param {ts.Node} node
   * @param {string} spec
   * @param {boolean} [parseArgsOnly] the reference is an import declaration whose every name is parseArgs (REQ-LED-04, D-SLC-12)
   */
  const checkSpecifier = (node, spec, parseArgsOnly = false) => {
    if (spec.startsWith('.')) {
      const target = posix(relative(root, resolve(root, dirname(path), spec)));
      const excepted = exceptions.find((e) => e.path === target);
      if (excepted !== undefined) {
        if (!excepted.importable_from.some((prefix) => path.startsWith(prefix))) {
          report('CORE-EXCEPTION', node, `"${spec}" is an excepted file and may not be imported from here`);
        }
        return;
      }
      if (!coreSet.has(target)) {
        report('CORE-IMPORT', node, `relative import "${spec}" does not resolve to a core file`);
      } else if (target.split('/')[1] !== packageName) {
        report('CORE-IMPORT', node, `relative import "${spec}" crosses a package boundary`);
      }
      return;
    }
    // Only the bare package name is a workspace import: a subpath reaches a file through an entry point the checker does not read (D-SLC-19).
    const workspace = /^@chitpad\/([a-z0-9-]+)$/.exec(spec);
    if (workspace !== null) {
      const target = workspace[1] ?? '';
      // The portable directories import no workspace package but @chitpad/link.
      const allowed = portable ? ['link'] : (ALLOWED_WORKSPACE_IMPORTS[packageName] ?? []);
      if (target !== packageName && !allowed.includes(target)) {
        report('CORE-IMPORT', node, `"${spec}" violates the package dependency direction`);
      }
      return;
    }
    if (spec.startsWith('@chitpad/')) {
      report('CORE-IMPORT', node, `"${spec}" names a subpath; only the bare @chitpad/<package> may be imported`);
      return;
    }
    if (builtinList.includes(spec)) {
      // node:util gives parseArgs and nothing else (REQ-LED-04, D-SLC-12).
      if (spec === 'node:util' && !parseArgsOnly) {
        report('CORE-IMPORT', node, 'node:util may be imported only as { parseArgs }');
      }
      return;
    }
    if (own?.allow.includes(spec)) return;
    if (own !== undefined) {
      report('CORE-EXCEPTION', node, `"${spec}" is not in the allow list of this excepted file`);
    } else {
      report('CORE-IMPORT', node, `"${spec}" is not allowed in this directory`);
    }
  };

  /** @param {ts.Node} node */
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      if (ts.isStringLiteral(node.moduleSpecifier)) checkSpecifier(node, node.moduleSpecifier.text, ts.isImportDeclaration(node) && importsOnlyParseArgs(node));
      else report('CORE-IMPORT', node, 'module specifier is not a string literal');
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      report('CORE-IMPORT', node, '"import x = require()" is not allowed');
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg) && ts.isStringLiteral(arg.literal)) checkSpecifier(node, arg.literal.text);
      else report('CORE-IMPORT', node, 'import type specifier is not a string literal');
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteral(arg)) checkSpecifier(node, arg.text);
      else report('CORE-IMPORT', node, 'dynamic import() specifier is not a string literal');
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      report('CORE-IMPORT', node, 'require() is not allowed');
    }

    if (node.kind === ts.SyntaxKind.BigIntLiteral) {
      report('CORE-GLOBAL', node, 'bigint literal');
    } else if (ts.isIdentifier(node) && !isNameOnly(node)) {
      const name = node.text;
      const typePosition = ts.isTypeReferenceNode(node.parent);
      if (BANNED_GLOBALS.has(name) && !(name === 'Function' && typePosition)) {
        report('CORE-GLOBAL', node, `reference to "${name}"`);
      } else if (portable && PORTABLE_BANNED_GLOBALS.has(name)) {
        report('CORE-GLOBAL', node, `reference to "${name}" in a portable directory`);
      } else if (Object.hasOwn(ALLOWED_MEMBERS, name) && !isAllowedMemberObject(node)) {
        report('CORE-GLOBAL', node, `"${name}" is allowed only as the object of an allow-listed member`);
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      if (isBannedPropertyName(node.name.text)) report('CORE-GLOBAL', node, `property name "${node.name.text}"`);
    } else if (ts.isElementAccessExpression(node)) {
      const key = stringKey(node.argumentExpression);
      if (key !== undefined && isBannedPropertyName(key)) report('CORE-GLOBAL', node, `property name "${key}"`);
    } else if (ts.isBindingElement(node)) {
      // A destructuring pattern names the property it reads: `{ constructor: F }`, `{ constructor }`.
      const named = node.propertyName ?? node.name;
      const key = ts.isIdentifier(named)
        ? named.text
        : ts.isComputedPropertyName(named)
          ? stringKey(named.expression)
          : ts.isStringLiteral(named)
            ? named.text
            : undefined;
      if (key !== undefined && isBannedPropertyName(key)) report('CORE-GLOBAL', node, `property name "${key}"`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/**
 * Runs every rule against the repository at `root`.
 * @param {string} root
 * @returns {{ findings: Finding[], exceptions: ExceptionEntry[] }}
 */
export function checkCore(root) {
  /** @type {Finding[]} */
  const findings = [];
  const components = checkLedger(root, findings);
  checkDependencies(root, findings);
  const coreFiles = listCoreFiles(root, findings);
  const manifest = checkManifest(root, findings, components, coreFiles);
  if (manifest === null) return { findings, exceptions: [] };
  /** @type {ExceptionEntry[]} */
  const exceptions = manifest.exceptions;
  checkExceptionEntries(exceptions, components, findings);
  const held = exceptions.map((entry) => ({ ...entry, reason: undefined }));
  if (!isDeepStrictEqual(held, [{ ...PINNED_EXCEPTION, reason: undefined }])) {
    findings.push({ rule: 'CORE-EXCEPTION', where: MANIFEST_PATH, message: `exceptions must hold exactly the one pinned entry for ${PINNED_EXCEPTION.path}` });
  }
  checkEntryPoints(root, manifest.files, findings);
  const coreSet = new Set(coreFiles);
  for (const path of coreFiles) checkFile({ root, path, manifest, coreSet, findings });
  return { findings, exceptions };
}

/** @param {string[]} argv */
function main(argv) {
  const at = argv.indexOf('--root');
  const root = resolve(at >= 0 ? (argv[at + 1] ?? '') : join(import.meta.dirname, '..'));
  let result;
  try {
    result = checkCore(root);
  } catch (error) {
    console.error(`check-core: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  for (const e of result.exceptions) {
    console.log(`exception: ${e.path} [${e.ledger}] allow=${e.allow.join(',')} importable_from=${e.importable_from.join(',')}: ${e.reason}`);
  }
  for (const f of result.findings) console.error(`${f.rule} ${f.where} ${f.message}`);
  if (result.findings.length > 0) {
    console.error(`check-core: ${result.findings.length} finding(s)`);
    return 1;
  }
  console.log('check-core: ok');
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
