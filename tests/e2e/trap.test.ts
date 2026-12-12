// REQ-LED-08: no Node-provided primitive is called at run time. The slice runs with every pad manager, witness node and
// client command under the trap of tools/trap-primitives.mjs and with code generation from strings disabled; the trap log
// must stay empty. Pads are provisioned beforehand by processes without the trap (the placeholder source is the one
// permitted caller, REQ-LED-06). The trap itself is shown to bite, and not to count Node's own calls.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer as createNetServer } from 'node:net';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { FETCH_BLOCKED_PORTS, isFetchBlockedPort } from '@chitpad/local';
import { documentOf, makeDoc, PEOPLE, readRecordFile, REPO, runScript, trapEnv, WITNESSES, World } from '../support/harness.ts';
import type { WitnessEntry } from '../support/harness.ts';

const scratch = mkdtempSync(join(tmpdir(), 'chitpad-trap-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const allLines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '') : []);
/** The canary lines of the trap (D-SLC-19, CANON-0037): one `LOADED <pid>` for every process in which the trap was loaded. */
const isLoaded = (line: string): boolean => /^LOADED \d+$/.test(line);
const loadedLines = (file: string): string[] => allLines(file).filter(isLoaded);
/** Every line of the log but the canary lines: what the trap recorded a program doing. */
const trapLines = (file: string): string[] => allLines(file).filter((l) => !isLoaded(l));

describe('REQ-LED-08 The slice runs with primitives trapped', () => {
  test('every flow of REQ-SLC-04 gives its result, and the trap log is empty', { timeout: 300_000 }, async () => {
    const world = await World.create({ slices: 4096, trap: true });
    try {
      assert.ok(world.trapLog !== null);
      let commands = 0;
      const chit = (person: string, args: string[]) => {
        commands += 1;
        return world.chitpad(person, args);
      };
      const doc = makeDoc(2000);
      const docPath = world.writeFile('D.bin', doc);

      for (const person of PEOPLE) {
        const r = await chit(person, ['enroll-confirm']);
        assert.equal(r.code, 0, JSON.stringify(r.json));
        assert.equal((r.json.witnesses as WitnessEntry[]).filter((e) => e.enrolled === true).length, 5, `${person} enrolled with 5 witnesses`);
      }

      const opened = await chit('bob', ['auth-open', '--prover', 'alice']);
      const session = opened.json.session as string;
      assert.equal((await chit('alice', ['auth-assert', '--verifier', 'bob', '--session', session])).code, 0);
      const checked = await chit('bob', ['auth-check', '--session', session]);
      assert.equal(checked.code, 0, JSON.stringify(checked.json));
      assert.equal(checked.json.result, 'AUTHENTICATED');

      const signed = await chit('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
      assert.equal(signed.code, 0, JSON.stringify(signed.json));
      assert.equal(signed.json.recorded, 5);
      const act = signed.json.act_id as string;
      for (const w of WITNESSES) assert.deepEqual(documentOf(readRecordFile(world, w, act) as Uint8Array), doc, `${w} holds the document`);

      const out = join(world.root, 'files', 'F.bin');
      const verified = await chit('bob', ['verify', '--signer', 'alice', '--act', act, '--out', out]);
      assert.equal(verified.code, 0, JSON.stringify(verified.json));
      assert.deepEqual([verified.json.result, verified.json.receipts], ['CONFIRMED', 5]);
      assert.deepEqual(new Uint8Array(readFileSync(out)), doc);

      const upheld = await chit('bob', ['dispute', '--signer', 'alice', '--act', act, '--doc', docPath]);
      assert.deepEqual([upheld.code, upheld.json.result, upheld.json.match], [0, 'UPHELD', 5]);
      const refuted = await chit('alice', ['dispute', '--signer', 'alice', '--act', act, '--doc', world.writeFile('D2.bin', makeDoc(2000, 9))]);
      assert.deepEqual([refuted.code, refuted.json.result], [1, 'REFUTED'], `${refuted.stderr}${JSON.stringify(refuted.json)} trap log: ${JSON.stringify(trapLines(world.trapLog as string))}`);

      assert.deepEqual(trapLines(world.trapLog as string), [], 'the trap log is empty');
      // The canary (D-SLC-19): the trap was loaded in at least as many processes as chitpad commands were run, and no other line exists.
      assert.ok(commands > 0);
      assert.ok(loadedLines(world.trapLog as string).length >= commands, `${loadedLines(world.trapLog as string).length} LOADED lines for ${commands} commands`);
      assert.deepEqual(allLines(world.trapLog as string).filter((l) => !isLoaded(l)), [], 'no line but the canary lines');

      // The run really was trapped: the options the harness gave every process are the trap and the code generation switch.
      assert.match(world.env.NODE_OPTIONS ?? '', /--import file:\/\/.*trap-primitives\.mjs --disallow-code-generation-from-strings/);
    } finally {
      await world.close();
    }
  });
});

interface BiteExample {
  call: string;
  /** File name of the script; `.cjs` for a CommonJS `require`. */
  file: string;
  source: string;
  evidence: string;
  /** What the process must say on stderr, besides failing. */
  stderr?: RegExp;
  /** The call is made by Node's own code (a timer), so the log line names a `node:` file and not the script. */
  calledByNode?: boolean;
  /** The script does not run to the end without the trap either, so it is left out of the untrapped control. */
  failsUntrapped?: boolean;
  /** The evidence is not a log line: the untrapped control still runs this example. */
  control?: boolean;
  /** What the process must not have printed on stdout. */
  stdoutAbsent?: RegExp;
  /** The directory the script is given as a prefix: no entry of the parent directory may start with it (D-SLC-10: no directory was made). */
  noDirectory?: string;
}

const MADE_PREFIX = 'chitpad-bite-made-';
const P256_POINT = '046B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C2964FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5';

/** Script head: a custom inspect function on Object.prototype that keeps its `this` (the audit's proof of concept, SEC M-3). */
const INSPECT_KEEPER_MJS = [
  "import { inspect } from 'node:util';",
  'const kept = [];',
  'Object.prototype[inspect.custom] = function () { kept.push(this); return \'x\'; };',
].join('\n');

/** Script head with no import of node:util: an accessor at the well-known inspect key whose getter keeps its `this` and returns a function that keeps its own. */
const INSPECT_ACCESSOR_CJS = [
  'const kept = [];',
  "Object.defineProperty(Object.prototype, Symbol.for('nodejs.util.inspect.custom'), {",
  "  get() { kept.push(this); return function () { kept.push(this); return 'x'; }; },",
  '  configurable: true,',
  '});',
].join('\n');

const EXAMPLES: BiteExample[] = [
  { call: 'crypto.getRandomValues(new Uint8Array(8))', file: 'a.mjs', source: 'crypto.getRandomValues(new Uint8Array(8));', evidence: 'crypto.getRandomValues' },
  { call: "require('node:crypto').createHash('sha256')", file: 'b.cjs', source: "require('node:crypto').createHash('sha256');", evidence: 'node:crypto.createHash' },
  { call: 'Math.random()', file: 'c.mjs', source: 'Math.random();', evidence: 'Math.random' },
  { call: "process.getBuiltinModule('node:crypto').randomBytes(8)", file: 'd.mjs', source: "process.getBuiltinModule('node:crypto').randomBytes(8);", evidence: 'process.getBuiltinModule' },
  { call: "import { createHash } from 'node:crypto', then createHash('sha256')", file: 'e.mjs', source: "import { createHash } from 'node:crypto';\ncreateHash('sha256');", evidence: 'node:crypto.createHash' },
  { call: "new Function('return 1')()", file: 'f.mjs', source: "new Function('return 1')();", evidence: '', stderr: /EvalError/ },
  // Beyond the six of the spec: the rest of the list REQ-LED-08 names.
  { call: 'crypto.randomUUID()', file: 'g.mjs', source: 'crypto.randomUUID();', evidence: 'crypto.randomUUID' },
  { call: "crypto.subtle.digest('SHA-256', new Uint8Array(1))", file: 'h.mjs', source: "crypto.subtle.digest('SHA-256', new Uint8Array(1));", evidence: 'crypto.subtle.digest' },
  { call: 'new WebAssembly.Module(bytes)', file: 'i.mjs', source: 'new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));', evidence: 'WebAssembly.Module' },
  { call: 'WebAssembly.validate(bytes)', file: 'j.mjs', source: 'WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));', evidence: 'WebAssembly.validate' },
  // D-SLC-07: no exemption by caller, and the routes to a built-in that need no import are trapped.
  {
    call: "process.getBuiltinModule('node:sqlite') and its randomblob()",
    file: 'l.mjs',
    source: "const { DatabaseSync } = process.getBuiltinModule('node:sqlite');\nnew DatabaseSync(':memory:').prepare('select randomblob(8) as b').get();",
    evidence: 'process.getBuiltinModule',
  },
  { call: "process.binding('crypto')", file: 'm.mjs', source: "process.binding('crypto');", evidence: 'process.binding', failsUntrapped: true },
  {
    call: "setTimeout(c['randomFill' + 'Sync'], 0, buf), a trapped primitive handed to a timer",
    file: 'n.mjs',
    source: "import * as c from 'node:crypto';\nconst buf = new Uint8Array(8);\nsetTimeout(c['randomFill' + 'Sync'], 0, buf);",
    evidence: 'node:crypto.randomFillSync',
    calledByNode: true,
  },
  // D-SLC-08: the entry points that hand out fresh random values without a crypto call.
  { call: 'URL.createObjectURL(new Blob([]))', file: 'o.mjs', source: 'URL.createObjectURL(new Blob([]));', evidence: 'URL.createObjectURL' },
  {
    call: "await new Response('a=1', a form content type).formData()",
    file: 'p.mjs',
    source: "await new Response('a=1', { headers: { 'content-type': 'application/x-www-form-urlencoded' } }).formData();",
    evidence: 'Response.prototype.formData',
  },
  {
    call: "await new Request(url, a form body and content type).formData()",
    file: 'w.mjs',
    source: "await new Request('http://127.0.0.1/', { method: 'POST', body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } }).formData();",
    evidence: 'Request.prototype.formData',
  },
  { call: 'new Response(new FormData()), the route to the multipart boundary', file: 'q.mjs', source: 'await new Response(new FormData()).text();', evidence: 'FormData' },
  {
    call: "mkdtempSync(prefix), imported from 'node:fs'",
    file: 'r.mjs',
    source: "import { mkdtempSync, rmSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nrmSync(mkdtempSync(join(tmpdir(), 'chitpad-bite-')), { recursive: true });",
    evidence: 'node:fs.mkdtempSync',
  },
  {
    call: "await mkdtemp(prefix), imported from 'node:fs/promises'",
    file: 's.mjs',
    source: "import { mkdtemp, rm } from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nawait rm(await mkdtemp(join(tmpdir(), 'chitpad-bite-')), { recursive: true });",
    evidence: 'node:fs.promises.mkdtemp',
  },
  { call: "require('node:crypto').getRandomValues(new Uint8Array(8))", file: 't.cjs', source: "require('node:crypto').getRandomValues(new Uint8Array(8));", evidence: 'crypto.getRandomValues', calledByNode: true },
  { call: "getRandomValues(new Uint8Array(8)), imported from 'node:crypto'", file: 'u.mjs', source: "import { getRandomValues } from 'node:crypto';\ngetRandomValues(new Uint8Array(8));", evidence: 'crypto.getRandomValues', calledByNode: true },
  { call: "new WebSocket('ws://127.0.0.1:1')", file: 'v.mjs', source: "new WebSocket('ws://127.0.0.1:1');", evidence: 'WebSocket', failsUntrapped: true },
  { call: 'new http.WebSocket(u), the constructor exported by node:http', file: 'x.mjs', source: "import http from 'node:http';\nnew http.WebSocket('ws://127.0.0.1:1');", evidence: 'WebSocket', failsUntrapped: true },
  { call: "new WebSocket(u), imported by name from 'node:http'", file: 'y.mjs', source: "import { WebSocket } from 'node:http';\nnew WebSocket('ws://127.0.0.1:1');", evidence: 'WebSocket', failsUntrapped: true },
  // D-SLC-10: the routes from a replaced function to an untrapped one (rules 1 to 3 of REQ-LED-08).
  {
    call: "fs[k].prototype[c](prefix), with fs imported from 'node:fs', k = 'mkdtempSync', c = 'constructor'",
    file: 'z1.mjs',
    source: ["import fs from 'node:fs';", "const k = 'mkdtempSync';", "const c = 'constructor';", `fs[k].prototype[c](${JSON.stringify(join(scratch, 'bite', MADE_PREFIX))});`].join('\n'),
    evidence: 'node:fs.mkdtempSync',
    noDirectory: MADE_PREFIX,
  },
  {
    call: "URL[k].prototype[c](new Blob([])), with k = 'createObjectURL', c = 'constructor'",
    file: 'z2.mjs',
    source: ["const k = 'createObjectURL';", "const c = 'constructor';", 'URL[k].prototype[c](new Blob([]));'].join('\n'),
    evidence: 'URL.createObjectURL',
  },
  {
    call: "new (require('node:crypto').Hash.prototype.constructor)('sha256')",
    file: 'z3.cjs',
    source: "process.stdout.write(new (require('node:crypto').Hash.prototype.constructor)('sha256').update('a').digest('hex'));",
    evidence: 'node:crypto.Hash',
    stdoutAbsent: /[0-9a-f]{64}/,
  },
  {
    call: "new (Object.getPrototypeOf(require('node:crypto').Hash))('sha256')",
    file: 'z4.cjs',
    source: "process.stdout.write(new (Object.getPrototypeOf(require('node:crypto').Hash))('sha256').update('a').digest('hex'));",
    evidence: '',
    control: true,
    stderr: /TypeError/,
    stdoutAbsent: /[0-9a-f]{64}/,
  },
  {
    call: "require('node:crypto').ECDH.convertKey(an uncompressed P-256 point, 'prime256v1')",
    file: 'z5.cjs',
    source: `require('node:crypto').ECDH.convertKey(Buffer.from('${P256_POINT}', 'hex'), 'prime256v1', undefined, 'hex', 'compressed');`,
    evidence: 'node:crypto.ECDH.convertKey',
  },
  { call: "require('node:crypto').Certificate.verifySpkac(Buffer.from(''))", file: 'z6.cjs', source: "require('node:crypto').Certificate.verifySpkac(Buffer.from(''));", evidence: 'node:crypto.Certificate.verifySpkac' },
  { call: "process.binding.prototype.constructor('fs')", file: 'z7.mjs', source: "process.binding.prototype.constructor('fs');", evidence: 'process.binding' },
  // D-SLC-12: a replacement is no Proxy, so nothing that looks inside one hands back an original (SEC M-3), and the prototype
  // object's copies of a replaced original are replaced too (SEC L-2). Each script keeps whatever `this` a custom inspect
  // function receives, calls every function kept, and prints the result: with an original in hand the result would be printed.
  {
    call: "inspect(URL[k], { showProxy: true }) with a custom inspect function on Object.prototype that keeps its this, k = 'create' + 'ObjectURL', then every kept function called with new Blob([])",
    file: 'z8.mjs',
    source: [INSPECT_KEEPER_MJS, "const k = 'create' + 'ObjectURL';", 'inspect(URL[k], { showProxy: true });', 'for (const f of kept) if (typeof f === \'function\') process.stdout.write(String(f(new Blob([]))));'].join('\n'),
    evidence: 'URL.createObjectURL',
    stdoutAbsent: /blob:/,
  },
  {
    call: "the same with fs['mkdtemp' + 'Sync'] from 'node:fs', each kept function called with a prefix in a scratch directory",
    file: 'z9.mjs',
    source: [INSPECT_KEEPER_MJS, "import fs from 'node:fs';", "const k = 'mkdtemp' + 'Sync';", 'inspect(fs[k], { showProxy: true });', `for (const f of kept) if (typeof f === 'function') f(${JSON.stringify(join(scratch, 'bite', MADE_PREFIX))});`].join('\n'),
    evidence: 'node:fs.mkdtempSync',
    noDirectory: MADE_PREFIX,
  },
  {
    call: "the same with WebSocket imported from 'node:http', each kept function constructed with a ws: URL",
    file: 'za.mjs',
    source: [INSPECT_KEEPER_MJS, "import { WebSocket as Socket } from 'node:http';", 'inspect(Socket, { showProxy: true });', "for (const f of kept) if (typeof f === 'function') new f('ws://127.0.0.1:1');"].join('\n'),
    evidence: 'WebSocket',
    failsUntrapped: true,
  },
  {
    call: 'with no import of node:util: an accessor at Object.prototype[Symbol.for(nodejs.util.inspect.custom)] that keeps its this, console.log(randomBytes) with stdout discarded, then every kept function called with 8 and its result printed as hex',
    file: 'zb.cjs',
    source: [
      INSPECT_ACCESSOR_CJS,
      "const original = process.stdout.write;",
      'process.stdout.write = () => true;',
      "console.log(require('node:crypto').randomBytes);",
      'process.stdout.write = original;',
      "for (const f of kept) if (typeof f === 'function') process.stdout.write(f(8).toString('hex'));",
    ].join('\n'),
    evidence: 'node:crypto.randomBytes',
    stdoutAbsent: /[0-9a-f]{16}/,
  },
  {
    call: "the same accessor, inspect(require('node:crypto').createHash) with default options, then every kept function called with 'sha256' and the digest of 'a' printed",
    file: 'zc.cjs',
    source: [
      INSPECT_ACCESSOR_CJS,
      "require('node:util').inspect(require('node:crypto').createHash);",
      "for (const f of kept) if (typeof f === 'function') process.stdout.write(f('sha256').update('a').digest('hex'));",
    ].join('\n'),
    evidence: 'node:crypto.createHash',
    stdoutAbsent: /[0-9a-f]{64}/,
  },
  { call: "require('node:crypto').Certificate.prototype.verifySpkac(Buffer.from(''))", file: 'zd.cjs', source: "require('node:crypto').Certificate.prototype.verifySpkac(Buffer.from(''));", evidence: 'node:crypto.Certificate.verifySpkac' },
  { call: "require('node:crypto').Certificate.prototype.exportPublicKey(Buffer.from(''))", file: 'ze.cjs', source: "require('node:crypto').Certificate.prototype.exportPublicKey(Buffer.from(''));", evidence: 'node:crypto.Certificate.exportPublicKey' },
  { call: "require('node:crypto').Certificate.prototype.exportChallenge(Buffer.from(''))", file: 'zf.cjs', source: "require('node:crypto').Certificate.prototype.exportChallenge(Buffer.from(''));", evidence: 'node:crypto.Certificate.exportChallenge' },
  // D-SLC-19 (CANON-0010): fetch to any scheme but http:, and the compression streams.
  { call: "fetch('https://127.0.0.1:1/')", file: 'fa.mjs', source: "await fetch('https://127.0.0.1:1/');", evidence: 'fetch:https:', failsUntrapped: true },
  { call: "fetch(new Request('data:text/plain,x'))", file: 'fb.mjs', source: "await fetch(new Request('data:text/plain,x'));", evidence: 'fetch:data:' },
  { call: "fetch(new URL('https://127.0.0.1:1/'))", file: 'fc.mjs', source: "await fetch(new URL('https://127.0.0.1:1/'));", evidence: 'fetch:https:', failsUntrapped: true },
  { call: "fetch('/not-a-url')", file: 'fd.mjs', source: "await fetch('/not-a-url');", evidence: 'fetch:unparsable', failsUntrapped: true },
  { call: "fetch('https://127.0.0.1:1/') with a rejection handler, so the call is caught", file: 'fe.mjs', source: "try { await fetch('https://127.0.0.1:1/'); } catch { process.exitCode = 3; }", evidence: 'fetch:https:', failsUntrapped: true },
  // The target is read once and the original is given what was checked: a program-defined toString or url is never consulted.
  { call: "fetch(u), u a URL to an https: target whose own toString returns 'http://127.0.0.1:1/'", file: 'hb.mjs', source: "const u = new URL('https://127.0.0.1:1/');\nu.toString = () => 'http://127.0.0.1:1/';\nawait fetch(u);", evidence: 'fetch:https:', failsUntrapped: true },
  { call: "fetch(r), r a Request subclass to an https: target whose url getter and toString say http:", file: 'hc.mjs', source: "class R extends Request { get url() { return 'http://127.0.0.1:1/'; } toString() { return 'http://127.0.0.1:1/'; } }\nawait fetch(new R('https://127.0.0.1:1/'));", evidence: 'fetch:https:', failsUntrapped: true },
  { call: "new CompressionStream('gzip')", file: 'ga.mjs', source: "new CompressionStream('gzip');", evidence: 'CompressionStream' },
  { call: "new DecompressionStream('gzip')", file: 'gb.mjs', source: "new DecompressionStream('gzip');", evidence: 'DecompressionStream' },
  { call: "new CompressionStream('gzip'), imported from 'node:stream/web'", file: 'gc.mjs', source: "import { CompressionStream } from 'node:stream/web';\nnew CompressionStream('gzip');", evidence: 'CompressionStream' },
  { call: "import { randomBytes } from 'node:crypto' under an alias", file: 'k.mjs', source: "import * as c from 'node:crypto';\nconst f = c['randomBytes'];\nf(4);", evidence: 'node:crypto.randomBytes' },
];

describe('REQ-LED-08 The trap bites', () => {
  mkdirSync(join(scratch, 'bite'), { recursive: true });
  for (const example of EXAMPLES) {
    test(`a script that calls ${example.call} exits non-zero and the evidence is there`, async () => {
      const script = join(scratch, 'bite', example.file);
      const log = join(scratch, 'bite', `${example.file}.log`);
      writeFileSync(script, `${example.source}\n`);
      const r = await runScript(script, [], trapEnv(log));
      assert.notEqual(r.code, 0, `exits non-zero: ${r.stdout}${r.stderr}`);
      if (example.evidence !== '') {
        const lines = trapLines(log);
        assert.ok(lines.some((l) => l.startsWith(`${example.evidence} `)), `the trap log names "${example.evidence}": ${JSON.stringify(lines)}`);
        if (example.calledByNode === true) assert.ok(lines.some((l) => l.includes('node:')), `and names Node as the caller: ${JSON.stringify(lines)}`);
        else assert.ok(lines.every((l) => l.includes(example.file)), `and names the calling file: ${JSON.stringify(lines)}`);
      }
      if (example.stderr !== undefined) assert.match(r.stderr, example.stderr);
      if (example.stdoutAbsent !== undefined) assert.doesNotMatch(r.stdout, example.stdoutAbsent, 'and printed no result');
      if (example.noDirectory !== undefined) assert.deepEqual(readdirSync(join(scratch, 'bite')).filter((n) => n.startsWith(example.noDirectory as string)), [], 'and no directory was made');
    });
  }

  test('without the trap the same scripts run, so the failures above are the trap\'s', async () => {
    for (const example of EXAMPLES.filter((e) => (e.evidence !== '' || e.control === true) && !e.source.includes('WebAssembly') && e.failsUntrapped !== true)) {
      const script = join(scratch, 'bite', example.file);
      writeFileSync(script, `${example.source}\n`);
      const r = await runScript(script, []);
      assert.equal(r.code, 0, `${example.call}: ${r.stderr}`);
    }
  });
});

// Rule 1 and rule 3 (D-SLC-12): a replacement is an ordinary function that shows what the original showed, so nothing a program
// read through the old Proxy is lost: name, length, the prototype object, own data properties. The same script is run with and without the trap.
const SHAPE_SOURCE = String.raw`import { createRequire } from 'node:module';
import { types } from 'node:util';
import http from 'node:http';
const c = createRequire(import.meta.url)('node:crypto');
const shape = (f) => ({
  name: f.name,
  length: f.length,
  ownPrototype: Object.getOwnPropertyDescriptor(f, 'prototype')?.value === undefined ? 'none' : (Object.getOwnPropertyDescriptor(f, 'prototype').value === f.prototype ? 'own' : 'other'),
  prototypeObject: f.prototype === undefined ? 'none' : Object.getPrototypeOf(f.prototype) === Object.prototype ? 'plain' : 'inherits',
  constructorIsSelf: f.prototype === undefined ? null : f.prototype.constructor === f,
  isProxy: types.isProxy(f),
  parentIsFunctionPrototype: Object.getPrototypeOf(f) === Function.prototype,
});
const out = {};
for (const [label, f] of [['randomBytes', c.randomBytes], ['createHash', c.createHash], ['Hash', c.Hash], ['Hmac', c.Hmac], ['Certificate', c.Certificate], ['ECDH', c.ECDH], ['URL.createObjectURL', URL.createObjectURL], ['WebSocket', WebSocket], ['Math.random', Math.random]]) out[label] = shape(f);
out.extra = {
  open: [WebSocket.CONNECTING, WebSocket.OPEN, WebSocket.CLOSING, WebSocket.CLOSED],
  instance: [Object.create(c.Hash.prototype) instanceof c.Hash, Object.create(WebSocket.prototype) instanceof http.WebSocket],
  promisifyArgs: Object.getOwnPropertySymbols(c.generateKeyPair).length,
  certificateStatic: typeof c.Certificate.verifySpkac,
};
process.stdout.write(JSON.stringify(out));
`;

describe('REQ-LED-08 A replacement is an ordinary function that shows what the original showed', () => {
  test('name, length, the prototype object, instanceof and own data properties are the original\'s, the prototype is Function.prototype, and it is no Proxy', async () => {
    const script = join(scratch, 'shape.mjs');
    writeFileSync(script, SHAPE_SOURCE);
    const control = await runScript(script, []);
    assert.equal(control.code, 0, control.stderr);
    const trapped = await runScript(script, [], trapEnv(join(scratch, 'shape.log')));
    assert.equal(trapped.code, 0, trapped.stderr);
    const before = JSON.parse(control.stdout) as Record<string, Record<string, unknown>>;
    const after = JSON.parse(trapped.stdout) as Record<string, Record<string, unknown>>;
    for (const label of Object.keys(before)) {
      if (label === 'extra') continue;
      // Only the fields that rules 1 and 2 change may differ (Hash and Hmac held another function as constructor), each checked on its own below.
      assert.deepEqual({ ...after[label], isProxy: before[label]?.isProxy, parentIsFunctionPrototype: before[label]?.parentIsFunctionPrototype, constructorIsSelf: before[label]?.constructorIsSelf }, before[label], label);
      assert.equal(after[label]?.isProxy, false, `${label} is no Proxy`);
      assert.notEqual(after[label]?.constructorIsSelf, false, `${label}.prototype.constructor is the replacement (rule 2)`);
      assert.equal(after[label]?.parentIsFunctionPrototype, true, `${label} has Function.prototype as its prototype`);
    }
    assert.deepEqual(after.extra, before.extra);
    assert.deepEqual(after.extra?.open, [0, 1, 2, 3]);
  });
});

describe('REQ-LED-08 A call is recorded whatever the program has changed', () => {
  const CHANGES: [string, string][] = [
    ['Error.prepareStackTrace set to a function that throws', "Error.prepareStackTrace = () => { throw new Error('x'); };"],
    ['Error.prepareStackTrace set to a function that returns an object whose split throws', "Error.prepareStackTrace = () => ({ split() { throw new Error('y'); } });"],
    ['String.prototype.split replaced by a function that throws', "String.prototype.split = function () { throw new Error('z'); };"],
  ];
  CHANGES.forEach(([change, code], i) => {
    test(`after ${change}, a caught call of randomBytes still leaves its line in the trap log and the script exits 0`, async () => {
      const script = join(scratch, `record${i}.cjs`);
      const log = join(scratch, `record${i}.log`);
      writeFileSync(script, `${code}\ntry { require('node:crypto').randomBytes(8); } catch {}\n`);
      const r = await runScript(script, [], trapEnv(log));
      assert.equal(r.code, 0, `exits 0: ${r.stdout}${r.stderr}`);
      const lines = trapLines(log);
      assert.ok(lines.some((l) => l.startsWith('node:crypto.randomBytes')), `the trap log names "node:crypto.randomBytes": ${JSON.stringify(lines)}`);
    });
  });
});

describe('REQ-LED-08 Node\'s own calls are not counted', () => {
  test('a script that only calls fetch against a local server exits 0 and the trap log is empty', async () => {
    const script = join(scratch, 'fetch.mjs');
    const log = join(scratch, 'fetch.log');
    writeFileSync(
      script,
      [
        "import { createServer } from 'node:http';",
        "const server = createServer((req, res) => res.end('ok'));",
        // The script cannot import a test helper, so the list is written into it; it binds again, at most 50 times, while it lands on one.
        `const blocked = new Set(${JSON.stringify([...FETCH_BLOCKED_PORTS])});`,
        'let port = 0;',
        'for (let attempt = 0; attempt < 50; attempt++) {',
        "  await new Promise((done) => server.listen(0, '127.0.0.1', done));",
        '  port = server.address().port;',
        '  if (!blocked.has(port)) break;',
        '  await new Promise((done) => server.close(done));',
        '}',
        'const r = await fetch(`http://127.0.0.1:${port}/`);',
        "if ((await r.text()) !== 'ok') process.exit(2);",
        'server.closeAllConnections();',
        'server.close();',
        '',
      ].join('\n'),
    );
    const r = await runScript(script, [], trapEnv(log));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(trapLines(log), []);
  });
});

describe('REQ-LED-08 fetch to an http: target is passed on', () => {
  test('a string, a URL and a Request to a local server are answered, and the trap log holds nothing but the canary', async () => {
    const script = join(scratch, 'fetch-forms.mjs');
    const log = join(scratch, 'fetch-forms.log');
    writeFileSync(
      script,
      [
        "import { createServer } from 'node:http';",
        "const server = createServer((req, res) => res.end('ok'));",
        `const blocked = new Set(${JSON.stringify([...FETCH_BLOCKED_PORTS])});`,
        'let port = 0;',
        'for (let attempt = 0; attempt < 50; attempt++) {',
        "  await new Promise((done) => server.listen(0, '127.0.0.1', done));",
        '  port = server.address().port;',
        '  if (!blocked.has(port)) break;',
        '  await new Promise((done) => server.close(done));',
        '}',
        'const url = `http://127.0.0.1:${port}/`;',
        'const seen = [];',
        'for (const target of [url, new URL(url), new Request(url)]) seen.push(await (await fetch(target)).text());',
        'server.closeAllConnections();',
        'server.close();',
        "if (seen.join() !== 'ok,ok,ok') process.exit(2);",
        '',
      ].join('\n'),
    );
    const r = await runScript(script, [], trapEnv(log));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(trapLines(log), []);
    assert.equal(loadedLines(log).length, 1);
  });
});

describe('REQ-LED-08 fetch is given what was checked', () => {
  test('a URL to a local server whose own toString names another target reaches the server, and nothing but the canary is logged', async () => {
    const script = join(scratch, 'fetch-tostring.mjs');
    const log = join(scratch, 'fetch-tostring.log');
    writeFileSync(
      script,
      [
        "import { createServer } from 'node:http';",
        "const server = createServer((req, res) => res.end('ok'));",
        `const blocked = new Set(${JSON.stringify([...FETCH_BLOCKED_PORTS])});`,
        'let port = 0;',
        'for (let attempt = 0; attempt < 50; attempt++) {',
        "  await new Promise((done) => server.listen(0, '127.0.0.1', done));",
        '  port = server.address().port;',
        '  if (!blocked.has(port)) break;',
        '  await new Promise((done) => server.close(done));',
        '}',
        'const seen = [];',
        "for (const other of ['data:text/plain,bypass', 'https://127.0.0.1:1/']) {",
        '  const u = new URL(`http://127.0.0.1:${port}/`);',
        '  u.toString = () => other;',
        '  seen.push(await (await fetch(u)).text());',
        '}',
        'server.closeAllConnections();',
        'server.close();',
        "if (seen.join() !== 'ok,ok') process.exit(2);",
        '',
      ].join('\n'),
    );
    const r = await runScript(script, [], trapEnv(log));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(trapLines(log), []);
  });
});

describe('REQ-LED-08 The trapped run proves the trap was loaded', () => {
  test('a trapped process leaves one LOADED line with its own pid, and a process the trap was not loaded in leaves none', async () => {
    const script = join(scratch, 'canary.mjs');
    writeFileSync(script, 'process.stdout.write(String(process.pid));\n');
    const trapped = join(scratch, 'canary-trapped.log');
    const r = await runScript(script, [], trapEnv(trapped));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(allLines(trapped), [`LOADED ${r.stdout}`]);
    // The log variable is set, the trap is not loaded: no canary, so a count of at least one command fails.
    const untrapped = join(scratch, 'canary-untrapped.log');
    const c = await runScript(script, [], { CHITPAD_TRAP_LOG: untrapped });
    assert.equal(c.code, 0, c.stderr);
    assert.deepEqual(loadedLines(untrapped), []);
  });
});

/** A port that fetch refuses, at or above 1024 (so that no privilege is needed), that nothing is listening on right now. */
async function freeBlockedPort(): Promise<number> {
  for (const port of [...FETCH_BLOCKED_PORTS].filter((p) => p >= 1024)) {
    const server = createNetServer();
    const bound = await new Promise<boolean>((done) => {
      server.once('error', () => done(false));
      server.listen(port, '127.0.0.1', () => done(true));
    });
    if (bound) {
      await new Promise<void>((done) => server.close(() => done()));
      return port;
    }
  }
  throw new Error('every blocked port of 1024 or above is in use on this machine');
}

describe('REQ-LED-08 The warm-up survives a port that fetch refuses', () => {
  test('the first bind lands on a refused port, the warm-up binds again, and the program runs with an empty log', async () => {
    const refused = await freeBlockedPort();
    assert.ok(isFetchBlockedPort(refused));
    const script = join(scratch, 'warm.mjs');
    const log = join(scratch, 'warm.log');
    const note = join(scratch, 'warm.note');
    writeFileSync(script, 'process.stdout.write("ran");\n');
    const r = await runScript(script, [], { ...trapEnv(log), CHITPAD_TRAP_WARM_FIRST_PORT: String(refused), CHITPAD_TRAP_WARM_NOTE: note });
    assert.equal(r.code, 0, `exits 0: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, 'ran');
    assert.deepEqual(trapLines(log), []);
    const bound = trapLines(note).map(Number);
    assert.equal(bound[0], refused, `the first bind was the refused port: ${JSON.stringify(bound)}`);
    assert.ok(bound.length >= 2, `it bound again: ${JSON.stringify(bound)}`);
    assert.ok(!isFetchBlockedPort(bound[bound.length - 1] as number), `and ended on a port that fetch accepts: ${JSON.stringify(bound)}`);
  });
});

describe('REQ-LED-08 The warm-up gives up after 50 re-binds', () => {
  test('a fetch that always fails ends the program before its first line, after 51 binds, and says why', { timeout: 60_000 }, async () => {
    const breakFetch = join(scratch, 'break-fetch.mjs');
    const script = join(scratch, 'after-break.mjs');
    const note = join(scratch, 'giveup.note');
    writeFileSync(breakFetch, "globalThis.fetch = () => Promise.reject(new Error('refused for the test'));\n");
    writeFileSync(script, 'process.stdout.write("ran");\n');
    const trapped = trapEnv(join(scratch, 'giveup.log'));
    // A warm-up that never gave up would loop for ever: the child is killed after 30 s, so the test fails instead of leaving it running.
    const r = await runScript(script, [], { ...trapped, CHITPAD_TRAP_WARM_NOTE: note, NODE_OPTIONS: `--import ${pathToFileURL(breakFetch).href} ${trapped.NODE_OPTIONS ?? ''}` }, 30_000);
    assert.notEqual(r.code, null, `the child ended by itself and was not killed by the time limit: ${r.stdout}${r.stderr}`);
    assert.notEqual(r.code, 0, `exits non-zero: ${r.stdout}${r.stderr}`);
    assert.notEqual(r.stdout, 'ran');
    assert.match(r.stderr, /trap warm-up: 51 attempts failed, the last with: Error: refused for the test/);
    assert.equal(trapLines(note).length, 51, 'it bound 51 times');
  });
});

describe('REQ-LED-08 The trap refuses to install over a function it cannot replace', () => {
  /** A preload that runs before the trap and makes `breakage` of the given built-in; the program after it must not start. */
  async function refused(file: string, breakage: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const freeze = join(scratch, file + '.freeze.mjs');
    const script = join(scratch, file + '.after.mjs');
    writeFileSync(freeze, "import { createRequire } from 'node:module';\nconst c = createRequire(import.meta.url)('node:crypto');\n" + breakage + '\n');
    writeFileSync(script, 'process.stdout.write("ran");\n');
    const trapped = trapEnv(join(scratch, file + '.log'));
    return runScript(script, [], { ...trapped, NODE_OPTIONS: '--import ' + pathToFileURL(freeze).href + ' ' + (trapped.NODE_OPTIONS ?? '') });
  }

  const ROWS: [string, string, string, RegExp][] = [
    ['a non-configurable function property of a trapped object', 'freeze-property', "Object.defineProperty(c, 'createHash', { configurable: false });", /node:crypto\.createHash is a function that cannot be replaced and is not on the delegating list/],
    ['a non-configurable constructor on the prototype of a trapped function', 'freeze-ctor', "Object.defineProperty(c.Hash.prototype, 'constructor', { configurable: false });", /node:crypto\.Hash\.prototype\.constructor cannot be replaced/],
    ['a non-configurable own function property of a trapped function', 'freeze-static', "Object.defineProperty(c.Certificate, 'verifySpkac', { configurable: false });", /node:crypto\.Certificate\.verifySpkac is a function that cannot be replaced and is not on the delegating list/],
    ['a non-configurable property of the prototype object of a trapped function, whose value is a function the trap replaces (rule 6)', 'freeze-copy', "Object.defineProperty(c.Certificate.prototype, 'verifySpkac', { writable: false, configurable: false });", /node:crypto\.Certificate\.prototype\.verifySpkac/],
    // Beyond the four of the spec: the other two refusals that rules 3 and 6 state.
    ['a getter on the prototype object of a trapped function that is a function the trap replaces (rule 6)', 'freeze-getter', "Object.defineProperty(c.Certificate.prototype, 'extra', { get: c.Certificate.verifySpkac, configurable: true });", /node:crypto\.Certificate\.prototype\.extra/],
    ['an own accessor of a trapped function whose value is not a function (rule 3)', 'freeze-accessor', "Object.defineProperty(c.Certificate, 'extra', { get() { return 1; }, configurable: true });", /node:crypto\.Certificate\.extra/],
  ];
  for (const [what, file, breakage, message] of ROWS) {
    test(what + ' makes the trap throw naming it, before the program', async () => {
      const r = await refused(file, breakage);
      assert.notEqual(r.code, 0, 'exits non-zero: ' + r.stdout + r.stderr);
      assert.notEqual(r.stdout, 'ran');
      assert.match(r.stderr, message);
    });
  }

  test('without the frozen property the same script runs', async () => {
    const script = join(scratch, 'after-freeze-control.mjs');
    writeFileSync(script, 'process.stdout.write("ran");\n');
    const r = await runScript(script, [], trapEnv(join(scratch, 'nofreeze.log')));
    assert.deepEqual([r.code, r.stdout], [0, 'ran']);
  });
});

// D-SLC-10 (SEC M-2), D-SLC-12 (SEC M-3, L-2): a replacement leads back to no untrapped function. A capture module, loaded
// with --import before the trap, walks from every function at a place REQ-LED-08 lists (written out here: the trap exposes
// nothing to programs) and keeps every function it reaches as the set of originals. The script then starts from the same
// places and visits, transitively, every function reached through `.prototype.constructor`, the reported prototype, an own
// function-valued property, and every function held by an own property of a function's `prototype` object. Every function
// visited is inspected three ways with a collector on Object.prototype. Run without the trap, the same walk finds the originals:
// that is the control. Both files import only `node:` built-ins.
const WALK_STARTS = String.raw`import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
export const nodeCrypto = () => require('node:crypto');
/** The function at every place REQ-LED-08 lists, read now: before the trap they are the originals, after it the replacements. */
function places() {
const starts = [];
const nodeCrypto = require('node:crypto');
const add = (label, value) => { if (typeof value === 'function') starts.push([label, value]); };
const addAll = (label, object, keep = () => true) => {
  for (const key of Object.getOwnPropertyNames(object)) {
    const d = Object.getOwnPropertyDescriptor(object, key);
    let value;
    try { value = d.get === undefined ? d.value : object[key]; } catch { continue; }
    if (keep(key)) add(label + '.' + key, value);
  }
};
addAll('node:crypto', nodeCrypto);
for (const key of ['getRandomValues', 'randomUUID']) add('crypto.' + key, Object.getPrototypeOf(globalThis.crypto)[key]);
addAll('crypto.subtle', Object.getPrototypeOf(globalThis.crypto.subtle), (key) => key !== 'constructor');
add('Math.random', Math.random);
addAll('WebAssembly', WebAssembly);
for (const key of ['getBuiltinModule', 'binding', 'dlopen']) add('process.' + key, process[key]);
add('URL.createObjectURL', URL.createObjectURL);
add('FormData', FormData);
add('WebSocket', WebSocket);
add('node:http.WebSocket', http.WebSocket);
add('Response.prototype.formData', Response.prototype.formData);
add('Request.prototype.formData', Request.prototype.formData);
addAll('node:fs', fs, (key) => key.startsWith('mkdtemp'));
addAll('node:fs.promises', fs.promises, (key) => key.startsWith('mkdtemp'));
return starts;
}

const OWN_SKIPPED = ['prototype', 'length', 'name', 'arguments', 'caller'];
/** The functions one step from \`f\`: [label suffix, function] pairs; \`withCopies\` adds the functions held by f's prototype object. */
export function edges(label, f, withCopies) {
  const out = [];
  const prototype = Object.getOwnPropertyDescriptor(f, 'prototype')?.value;
  const hasPrototype = prototype !== null && (typeof prototype === 'object' || typeof prototype === 'function');
  if (hasPrototype) {
    const held = Object.getOwnPropertyDescriptor(prototype, 'constructor');
    if (held !== undefined && typeof held.value === 'function') out.push([label + '.prototype.constructor', held.value]);
  }
  const parent = Object.getPrototypeOf(f);
  if (typeof parent === 'function') out.push([label + '.[[Prototype]]', parent]);
  for (const key of Reflect.ownKeys(f)) {
    if (OWN_SKIPPED.includes(key)) continue;
    const d = Object.getOwnPropertyDescriptor(f, key);
    let value;
    try { value = d.get === undefined ? d.value : f[key]; } catch { continue; }
    if (typeof value === 'function') out.push([label + '.' + String(key), value]);
  }
  if (withCopies && hasPrototype) {
    for (const key of Reflect.ownKeys(prototype)) {
      if (key === 'constructor') continue;
      const d = Object.getOwnPropertyDescriptor(prototype, key);
      for (const value of [d.value, d.get, d.set]) if (typeof value === 'function') out.push([label + '.prototype.' + String(key), value]);
    }
  }
  return out;
}

/** Every function reachable from the starts, by label. */
export function walk(withCopies) {
  const seen = new Map();
  const queue = places();
  while (queue.length > 0) {
    const [label, f] = queue.pop();
    if (seen.has(f) || f === Function.prototype) continue;
    seen.set(f, label);
    queue.push(...edges(label, f, withCopies));
  }
  return seen;
}
`;

/** The capture module: loaded before the trap, it keeps every function it reaches by the first three edges as the set of originals. */
const CAPTURE_SOURCE = `import { nodeCrypto, walk } from './walk-starts.mjs';
globalThis[Symbol.for('chitpad.test.originals')] = new Set(walk(false).keys());
globalThis[Symbol.for('chitpad.test.certificate')] = nodeCrypto().Certificate;
`;

const WALK_SOURCE = String.raw`import { inspect } from 'node:util';
import { nodeCrypto, walk } from './walk-starts.mjs';
const originals = globalThis[Symbol.for('chitpad.test.originals')];
const DELEGATING = new Set([nodeCrypto().getRandomValues]);
const seen = walk(true);

const kept = new Set();
const keeper = function () { kept.add(this); return 'x'; };
Object.defineProperty(Object.prototype, Symbol.for('nodejs.util.inspect.custom'), { get() { kept.add(this); return keeper; }, configurable: true });
for (const f of seen.keys()) {
  inspect(f, { showProxy: true });
  inspect(f);
  inspect(f, { showProxy: true, getters: true, showHidden: true });
}
delete Object.prototype[Symbol.for('nodejs.util.inspect.custom')];

const original = (f) => originals.has(f) && !DELEGATING.has(f);
process.stdout.write(JSON.stringify({
  visited: seen.size,
  originalsVisited: [...seen].filter(([f]) => original(f)).map(([, label]) => label),
  originalsKept: [...kept].filter((f) => typeof f === 'function' && original(f)).map((f) => f.name),
  keptCount: kept.size,
}));
`;

describe('REQ-LED-08 No replaced function leads back to an untrapped function', () => {
  interface WalkResult {
    visited: number;
    originalsVisited: string[];
    originalsKept: string[];
    keptCount: number;
  }
  const dir = join(scratch, 'walk');
  const capture = join(dir, 'capture.mjs');
  const env = (log: string, trapped: boolean): Record<string, string> => {
    const base = trapped ? trapEnv(log) : { NODE_OPTIONS: '' };
    return { ...base, NODE_OPTIONS: `--import ${pathToFileURL(capture).href} ${base.NODE_OPTIONS ?? ''}` };
  };
  const run = async (trapped: boolean): Promise<WalkResult> => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'walk-starts.mjs'), WALK_STARTS);
    writeFileSync(capture, CAPTURE_SOURCE);
    const script = join(dir, 'walk.mjs');
    writeFileSync(script, WALK_SOURCE);
    const r = await runScript(script, [], env(join(dir, trapped ? 'walk.log' : 'walk-control.log'), trapped));
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout) as WalkResult;
  };

  test('no function visited from the places REQ-LED-08 lists, and no function kept by inspect, is an original, at least 200 are visited, and the walk calls nothing', async (t) => {
    const result = await run(true);
    t.diagnostic(`trapped walk: visited ${result.visited}, originals visited ${result.originalsVisited.length}, functions kept by inspect ${result.keptCount}, originals kept ${result.originalsKept.length}`);
    assert.ok(result.visited >= 200, 'visited ' + result.visited);
    assert.deepEqual(result.originalsVisited, [], 'visited ' + result.visited);
    assert.deepEqual(result.originalsKept, [], 'kept ' + result.keptCount);
    assert.deepEqual(trapLines(join(dir, 'walk.log')), [], 'the walk calls nothing');
  });

  test('the walk bites: without the trap at least 150 of the functions visited are originals', async (t) => {
    const result = await run(false);
    t.diagnostic(`untrapped walk: visited ${result.visited}, originals visited ${result.originalsVisited.length}`);
    assert.ok(result.originalsVisited.length >= 150, 'visited ' + result.visited + ', originals ' + result.originalsVisited.length);
  });

  test('an original met twice, under another name or as an alias, has one replacement (rule 4)', async () => {
    const script = join(scratch, 'once.mjs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'walk-starts.mjs'), WALK_STARTS);
    writeFileSync(capture, CAPTURE_SOURCE);
    writeFileSync(
      script,
      [
        "import { createRequire } from 'node:module';",
        "import http from 'node:http';",
        'const c = createRequire(import.meta.url)("node:crypto");',
        "const originals = globalThis[Symbol.for('chitpad.test.originals')];",
        'const same = [',
        '  c.prng === c.randomBytes, c.rng === c.randomBytes, c.pseudoRandomBytes === c.randomBytes, c.getDiffieHellman === c.createDiffieHellmanGroup,',
        '  http.WebSocket === WebSocket, c.Hash.prototype.constructor === c.Hash, c.Hmac.prototype.constructor === c.Hmac,',
        '  c.Certificate.prototype.verifySpkac === c.Certificate.verifySpkac,',
        "  globalThis[Symbol.for('chitpad.test.certificate')].verifySpkac === c.Certificate.verifySpkac,",
        '];',
        'process.stdout.write(JSON.stringify([same, !originals.has(c.randomBytes), !originals.has(WebSocket)]));',
        '',
      ].join('\n'),
    );
    const r = await runScript(script, [], env(join(scratch, 'once.log'), true));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [[true, true, true, true, true, true, true, true, true], true, true]);
  });
});

// D-SLC-09 (SEC M-1): no file under packages/ may be evaluated before the trap is installed, so the trap tools import
// nothing of the product. Only a `node:` built-in, or the other trap file, may be imported.
const TOOLS = join(REPO, 'tools');
const PACKAGES = join(REPO, 'packages');

/** Every module specifier of `source`: static imports and re-exports, `import('...')`, and `require('...')`. A dynamic import whose argument is not a string literal is reported as `<computed>`. */
function importSpecifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const found: string[] = [];
  for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'";()]*?\s+from\s+)?(['"])([^'"]+)\1/g)) found.push(m[2] as string);
  for (const m of code.matchAll(/\bimport\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) found.push(m[2] as string);
  for (const m of code.matchAll(/\bimport\s*\(\s*(?!['"`])/g)) found.push(`<computed>${m[0]}`);
  for (const m of code.matchAll(/\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) found.push(m[2] as string);
  return found;
}

/** The specifiers of `source` (a file in `dir`) that are neither a `node:` built-in nor another trap file; a specifier that resolves under packages/ is named as such. */
function offending(dir: string, source: string): string[] {
  const bad: string[] = [];
  for (const spec of importSpecifiers(source)) {
    if (spec.startsWith('node:')) continue;
    if (spec.startsWith('.')) {
      const target = resolve(dir, spec);
      if (!relative(PACKAGES, target).startsWith('..')) bad.push(`${spec} (resolves under packages/)`);
      else if (dirname(target) !== TOOLS || !/^trap-[^/\\]+\.(mjs|mts)$/.test(basename(target))) bad.push(`${spec} (not a trap file)`);
      continue;
    }
    bad.push(`${spec} (${spec.startsWith('<') ? '<computed>' : 'not a node: built-in'})`);
  }
  return bad;
}

describe('REQ-LED-08 The trap tools import no product code', () => {
  const files = readdirSync(TOOLS).filter((f) => /^trap-.*\.(mjs|mts)$/.test(f));

  test('there are trap tools to read, and each has import specifiers', () => {
    assert.deepEqual([...files].sort(), ['trap-primitives.mjs', 'trap-warm.mts']);
    for (const f of files) assert.ok(importSpecifiers(readFileSync(join(TOOLS, f), 'utf8')).length > 0, `${f} has specifiers`);
  });

  for (const f of ['trap-primitives.mjs', 'trap-warm.mts']) {
    test(`${f} imports only node: built-ins and the other trap file, and nothing that resolves under packages/`, () => {
      assert.deepEqual(offending(TOOLS, readFileSync(join(TOOLS, f), 'utf8')), []);
    });
  }

  test('the reader bites: every form of an import of product code is reported', () => {
    const samples: [string, string][] = [
      ["import { isFetchBlockedPort } from '../packages/local/src/ports.ts';", 'resolves under packages/'],
      ["import '../packages/local/src/index.ts';", 'resolves under packages/'],
      ["export * from '../packages/link/src/index.ts';", 'resolves under packages/'],
      ["const m = await import('../packages/local/src/ports.ts');", 'resolves under packages/'],
      ["const m = require('../packages/local/src/ports.ts');", 'resolves under packages/'],
      ["import { x } from '@chitpad/local';", 'not a node: built-in'],
      ["await import('@chitpad/local');", 'not a node: built-in'],
      ['await import(name);', '<computed>'],
      ["import { x } from './support.mjs';", 'not a trap file'],
    ];
    for (const [source, why] of samples) {
      const bad = offending(TOOLS, source);
      assert.equal(bad.length, 1, `${source}: ${JSON.stringify(bad)}`);
      assert.ok((bad[0] as string).includes(why), `${source}: ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(offending(TOOLS, "import { a } from 'node:fs';\nimport b from './trap-warm.mts';\nawait import('node:http');"), []);
  });
});

// D-SLC-09 (SEC M-1): the proof of concept of the audit. A core file whose first line captures a trapped primitive, reached
// through `@chitpad/local`, used to run during the warm-up, before the trap, so the program received the untrapped capture.
// The scratch tree has the layout of the repository: tools/ (the real trap files, copied), packages/local/src (a poisoned
// copy of the port list, as the old warm-up imported it), and node_modules/@chitpad/local, which re-exports that module.
describe('REQ-LED-08 A capture made by a core module cannot run before the trap', () => {
  const root = join(scratch, 'poc');
  const trapFile = join(root, 'tools', 'trap-primitives.mjs');
  const capture = "URL['create' + 'ObjectURL']";

  before(() => {
    mkdirSync(join(root, 'tools'), { recursive: true });
    for (const f of ['trap-primitives.mjs', 'trap-warm.mts']) copyFileSync(join(TOOLS, f), join(root, 'tools', f));
    const src = join(root, 'packages', 'local', 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, 'ports.ts'),
      `export const captured = ${capture};\nexport const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([6000]);\nexport const MAX_REBINDS = 50;\nexport function isFetchBlockedPort(port: number): boolean {\n  return FETCH_BLOCKED_PORTS.has(port);\n}\n`,
    );
    writeFileSync(join(src, 'index.ts'), "export * from './ports.ts';\n");
    const pkg = join(root, 'node_modules', '@chitpad', 'local');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{"name":"@chitpad/local","type":"module","exports":{".":"./index.mjs"}}\n');
    writeFileSync(join(pkg, 'index.mjs'), "export * from '../../../packages/local/src/index.ts';\n");
    writeFileSync(join(root, 'use.mjs'), "import { captured } from '@chitpad/local';\ncaptured(new Blob([]));\n");
    writeFileSync(join(root, 'quiet.mjs'), "import { FETCH_BLOCKED_PORTS } from '@chitpad/local';\nprocess.stdout.write(String(FETCH_BLOCKED_PORTS.size));\n");
  });

  const poc = (log: string) => ({ ...trapEnv(log), NODE_OPTIONS: `--import ${pathToFileURL(trapFile).href} --disallow-code-generation-from-strings` });

  test('the capture is trapped when it is used: the program exits non-zero and the log names URL.createObjectURL and the program', async () => {
    const log = join(root, 'use.log');
    const r = await runScript(join(root, 'use.mjs'), [], poc(log));
    assert.notEqual(r.code, 0, `exits non-zero: ${r.stdout}${r.stderr}`);
    const lines = trapLines(log);
    assert.ok(lines.some((l) => l.startsWith('URL.createObjectURL ') && l.includes('use.mjs')), `the log names the use: ${JSON.stringify(lines)}`);
  });

  test('the same program without the trap runs, and a program that only imports the module runs under it', async () => {
    const control = await runScript(join(root, 'use.mjs'), []);
    assert.equal(control.code, 0, `without the trap: ${control.stderr}`);
    const log = join(root, 'quiet.log');
    const quiet = await runScript(join(root, 'quiet.mjs'), [], poc(log));
    assert.deepEqual([quiet.code, quiet.stdout, trapLines(log)], [0, '1', []]);
  });
});
