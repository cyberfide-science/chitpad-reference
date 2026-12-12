// Run-time trap for REQ-LED-08 (tooling, not core). Load it with `node --import <file URL of this file>`.
//
// It replaces every primitive that Node itself provides and that no core file may call, with a function that records the
// call and then throws:
//   - every function exported by `node:crypto`;
//   - `getRandomValues` and `randomUUID` of the global `crypto`, and every method of its `subtle`;
//   - `Math.random`;
//   - every function of `WebAssembly`;
//   - `process.getBuiltinModule`, `process.binding` and `process.dlopen`, through which any built-in module (`node:sqlite`
//     and its random function among them) could be reached without an import;
//   - (D-SLC-08) `URL.createObjectURL`, the `FormData` and `WebSocket` constructors, `formData` of `Response` and `Request`,
//     and every `mkdtemp*` function of `node:fs` and `node:fs.promises`;
//   - (D-SLC-19) the `CompressionStream` and `DecompressionStream` constructors, and the global `fetch` for every target whose
//     scheme is not `http:` (or that does not parse): it records `fetch:<scheme>` or `fetch:unparsable` and throws, and passes an
//     `http:` target to the original, which only this module's closure holds.
// On load, once everything is installed, the trap appends one line `LOADED <pid>` to the log: a run in which the trap was never
// loaded leaves none, and so can be told from a run that was loaded and called nothing.
// A replacement is an ordinary function made here (D-SLC-12), never a Proxy: the original is held only in this module's own
// map, so nothing in Node (`util.inspect`, `console`) can look inside a replacement and hand the original to a program.
// A function property that cannot be replaced makes the installation throw, unless it is on DELEGATING below.
// A call is recorded as one line, `<primitive> <calling file>`, appended to the file named by the environment variable
// CHITPAD_TRAP_LOG.
//
// There is no exemption for any caller (D-SLC-07); the trap works by phase. Before it replaces anything it makes Node do,
// once, the two things Node does on its own account with these primitives: it imports a TypeScript file of its own and makes
// one `fetch` to a throwaway loopback server (both in trap-warm.mts). A preload module is evaluated to the end before the
// program's first line, so no program code has run in that phase. After it, every call to a trapped primitive is recorded
// and throws, whoever makes it: a core file, a timer, an event handler, Node.
//
// `node:crypto` also reaches a program as a named ES-module import, so after the properties are replaced the module
// refreshes Node's view of the built-in with `syncBuiltinESMExports()`.
import { appendFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { warm } from './trap-warm.mts';

const LOG = process.env.CHITPAD_TRAP_LOG;
const SELF = import.meta.url;

// Phase 1: warm-up. Nothing is trapped yet.
await warm();

// Phase 2: trapped.

/**
 * The file of the nearest stack frame that is not this module, or an empty string when there is none. Rule 7 of REQ-LED-08
 * (D-SLC-12): a program may change `Error.prepareStackTrace`, `Error.stackTraceLimit` or `String.prototype.split` so that
 * this lookup throws or gives a non-string. Recording a call must not depend on that, so any failure gives an empty caller.
 * @returns {string}
 */
function callerFile() {
  try {
    const saved = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    let stack;
    try {
      stack = new Error().stack;
    } finally {
      Error.stackTraceLimit = saved;
    }
    if (typeof stack !== 'string') return '';
    for (const line of stack.split('\n').slice(1)) {
      let text = line.trim();
      if (!text.startsWith('at ')) continue;
      text = text.slice(3);
      if (text.startsWith('async ')) text = text.slice(6);
      const open = text.lastIndexOf('(');
      if (open !== -1 && text.endsWith(')')) text = text.slice(open + 1, -1);
      const file = text.replace(/:\d+:\d+$/, '');
      if (file === SELF || file.endsWith('trap-primitives.mjs')) continue;
      return text;
    }
    return '';
  } catch {
    return '';
  }
}

/** @param {string} name @param {string} caller */
function record(name, caller) {
  if (LOG === undefined || LOG === '') return;
  try {
    appendFileSync(LOG, `${name} ${caller}\n`);
  } catch {
    // The trap must never be the reason a program fails in a way the log cannot show.
  }
}

/**
 * The function-valued properties that cannot be replaced (not configurable) and need not be: each is named with the trapped
 * primitive it calls, which is recorded under that name. One entry today (REQ-LED-08, D-SLC-08).
 * @type {Readonly<Record<string, string>>}
 */
const DELEGATING = { 'node:crypto.getRandomValues': 'crypto.getRandomValues' };

/** @type {Map<Function, Function>} every original replaced so far, by the original (rule 4 of REQ-LED-08, D-SLC-10) */
const replacements = new Map();

/** @type {Map<Function, string>} the name each original was recorded under, for the messages of rule 6 */
const labels = new Map();

/** The own properties of a function that rule 3 leaves alone. */
const FUNCTION_OWN = new Set(['prototype', 'length', 'name', 'arguments', 'caller']);

/**
 * The one function that makes a replacement (REQ-LED-08, D-SLC-10, D-SLC-12). The replacement is an ordinary function, never
 * a Proxy: the original is held only in `replacements`, which nothing outside this module can read, so nothing in Node can
 * look inside a replacement and find the original. A call, or a construction where one is possible, records and throws. The
 * rules:
 *   1. a `function` expression with the original's `prototype` object when the original has one, a method otherwise; its
 *      `name` and `length` are the original's; its prototype is `Function.prototype`;
 *   2. when the original's `prototype` has an own `constructor`, that property is redefined to the replacement;
 *   3. every own property of the original other than prototype, length, name, arguments and caller: a function-valued one is
 *      itself replaced by these rules, as `<name>.<key>`, and defined on the original and on the replacement; any other data
 *      property is copied to the replacement; an accessor with a value that is not a function throws;
 *   4. an original is replaced once: meeting it again, under any name, gives the replacement already made;
 *   5. anything that cannot be redefined makes the installation throw, naming it;
 *   6. the properties of an original's `prototype` object that hold another original are redirected, by `redirectPrototypeCopies`,
 *      once every replacement exists;
 *   7. recording a call does not depend on anything the program can change (`callerFile`).
 * @param {string} name
 * @param {Function} original
 * @returns {Function}
 */
function trap(name, original) {
  const made = replacements.get(original);
  if (made !== undefined) return made;
  const refuse = () => {
    const caller = callerFile();
    record(name, caller);
    throw new Error(`chitpad trap: ${name} was called from ${caller === '' ? 'an unknown caller' : caller}`);
  };

  // Rule 1.
  const prototypeDescriptor = Object.getOwnPropertyDescriptor(original, 'prototype');
  const prototype = prototypeDescriptor?.value;
  const hasPrototype = (typeof prototype === 'object' && prototype !== null) || typeof prototype === 'function';
  /** @type {Function} */
  const replacement = hasPrototype
    ? function () {
        return refuse();
      }
    : {
        m() {
          return refuse();
        },
      }.m;
  for (const key of ['name', 'length']) {
    const held = Object.getOwnPropertyDescriptor(original, key);
    if (held !== undefined && 'value' in held) Object.defineProperty(replacement, key, { value: held.value, writable: false, enumerable: false, configurable: true });
  }
  if (hasPrototype) Object.defineProperty(replacement, 'prototype', { value: prototype, writable: prototypeDescriptor?.writable === true, enumerable: false, configurable: false });
  replacements.set(original, replacement);
  labels.set(original, name);

  // Rule 2: `prototype.constructor` is the replacement, whatever it held.
  if (hasPrototype) {
    const held = Object.getOwnPropertyDescriptor(prototype, 'constructor');
    if (held !== undefined) {
      if (held.configurable !== true) throw new Error(`chitpad trap: ${name}.prototype.constructor cannot be replaced`);
      Object.defineProperty(prototype, 'constructor', { value: replacement, writable: true, configurable: true, enumerable: held.enumerable === true });
    }
  }

  // Rule 3: every own property, by the same rules.
  for (const key of Reflect.ownKeys(original)) {
    if (typeof key === 'string' && FUNCTION_OWN.has(key)) continue;
    const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(original, key));
    const accessor = descriptor.get !== undefined || descriptor.set !== undefined;
    let value;
    try {
      value = accessor ? /** @type {Record<PropertyKey, unknown>} */ (/** @type {unknown} */ (original))[key] : descriptor.value;
    } catch {
      continue;
    }
    const label = `${name}.${String(key)}`;
    if (typeof value !== 'function') {
      if (accessor) throw new Error(`chitpad trap: ${label} is an accessor whose value is not a function, so it cannot be copied`);
      Object.defineProperty(replacement, key, { value, writable: descriptor.writable === true, enumerable: descriptor.enumerable === true, configurable: true });
      continue;
    }
    if (descriptor.configurable !== true) {
      if (!Object.hasOwn(DELEGATING, label)) throw new Error(`chitpad trap: ${label} is a function that cannot be replaced and is not on the delegating list`);
      continue;
    }
    const inner = trap(label, value);
    Object.defineProperty(original, key, { value: inner, writable: true, configurable: true, enumerable: descriptor.enumerable === true });
    Object.defineProperty(replacement, key, { value: inner, writable: true, configurable: true, enumerable: descriptor.enumerable === true });
  }
  return replacement;
}

/**
 * Rule 6 of REQ-LED-08 (D-SLC-12). Once every replacement exists: a property of an original's `prototype` object, other than
 * `constructor`, whose value is another original in `replacements` (`Certificate.prototype.verifySpkac` is the very function
 * of `Certificate.verifySpkac`) is redefined to that original's replacement. One that cannot be redefined, or a getter or
 * setter that is an original, makes the installation throw (rule 5).
 */
function redirectPrototypeCopies() {
  for (const [original, name] of labels) {
    const prototype = Object.getOwnPropertyDescriptor(original, 'prototype')?.value;
    if (!((typeof prototype === 'object' && prototype !== null) || typeof prototype === 'function')) continue;
    for (const key of Reflect.ownKeys(prototype)) {
      if (key === 'constructor') continue;
      const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(prototype, key));
      const label = `${name}.prototype.${String(key)}`;
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        if ((descriptor.get !== undefined && replacements.has(descriptor.get)) || (descriptor.set !== undefined && replacements.has(descriptor.set))) {
          throw new Error(`chitpad trap: ${label} is a getter or setter that is a function the trap replaces, so it cannot be redirected`);
        }
        continue;
      }
      const replacement = typeof descriptor.value === 'function' ? replacements.get(descriptor.value) : undefined;
      if (replacement === undefined || replacement === descriptor.value) continue;
      if (descriptor.configurable !== true) throw new Error(`chitpad trap: ${label} is a function the trap replaces and cannot be redefined`);
      Object.defineProperty(prototype, key, { value: replacement, writable: descriptor.writable === true, configurable: true, enumerable: descriptor.enumerable === true });
    }
  }
}

/**
 * Replaces every function-valued property of `object` (own, and reached through a getter too) with a trap. A function
 * property that cannot be replaced makes the installation throw, unless it is on DELEGATING.
 * @param {string} prefix
 * @param {object} object
 * @param {(key: string) => boolean} [skip]
 */
function trapAll(prefix, object, skip = () => false) {
  const target = /** @type {Record<string, unknown>} */ (object);
  for (const key of Object.getOwnPropertyNames(object)) {
    if (key === 'constructor' || skip(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor === undefined) continue;
    let value;
    try {
      value = descriptor.get === undefined ? descriptor.value : target[key];
    } catch {
      continue;
    }
    if (typeof value !== 'function') continue;
    if (descriptor.configurable === false) {
      // A function that cannot be replaced is a hole, unless it is named on DELEGATING (D-SLC-08).
      if (!Object.hasOwn(DELEGATING, `${prefix}.${key}`)) {
        throw new Error(`chitpad trap: ${prefix}.${key} is a function that cannot be replaced and is not on the delegating list`);
      }
      continue;
    }
    Object.defineProperty(object, key, {
      value: trap(`${prefix}.${key}`, value),
      writable: true,
      configurable: true,
      enumerable: descriptor.enumerable === true,
    });
  }
}

/**
 * Replaces the global `fetch` (D-SLC-19, CANON-0010). An `https:` target would start a TLS handshake, with its key agreement
 * and signatures, drawn where no other trap reaches. The replacement is a plain function that reads the target from a string,
 * a `URL` or a `Request`; any scheme but `http:`, or a target that does not parse, records `fetch:<scheme>` or
 * `fetch:unparsable` and throws. Otherwise it calls the original, which only this closure holds (rules 1 and 7 of REQ-LED-08:
 * no Proxy, and nothing the program can change is read at call time: the accessors and `apply` are taken now).
 * A redirect from an `http:` target is followed inside Node's `fetch`, after this check; every core `fetch` sets `redirect: 'error'`.
 */
function trapFetch() {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return;
  const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis, 'fetch'));
  if (descriptor.configurable !== true) throw new Error('chitpad trap: fetch cannot be replaced');
  const apply = Reflect.apply;
  const URLConstructor = URL;
  /** @param {object} proto @param {string} key */
  const getterOf = (proto, key) => /** @type {(this: unknown) => string} */ (/** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(proto, key)).get);
  const protocolOf = getterOf(URL.prototype, 'protocol');
  const hrefOf = getterOf(URL.prototype, 'href');
  const requestUrlOf = getterOf(Request.prototype, 'url');
  /**
   * Reads the target once. `scheme` is the scheme with its colon, or an empty string when the target is none that parses.
   * `pass` is what the original receives: the very string that was checked (for a URL, its href as read here), or the Request
   * itself, whose url is internal state. The argument is never read again, so a `toString` or `url` the program defines is never consulted.
   * @param {unknown} target
   * @returns {{ scheme: string, pass: unknown }}
   */
  const read = (target) => {
    try {
      let text;
      let pass = target;
      if (typeof target === 'string') text = target;
      else {
        try {
          text = apply(requestUrlOf, target, []);
        } catch {
          text = apply(hrefOf, target, []);
          pass = text;
        }
      }
      return { scheme: apply(protocolOf, new URLConstructor(text), []), pass };
    } catch {
      return { scheme: '', pass: target };
    }
  };
  const replacement = {
    fetch(/** @type {unknown} */ input, /** @type {unknown} */ init) {
      const { scheme, pass } = read(input);
      if (scheme !== 'http:') {
        const name = scheme === '' ? 'fetch:unparsable' : `fetch:${scheme}`;
        const caller = callerFile();
        record(name, caller);
        throw new Error(`chitpad trap: ${name} was called from ${caller === '' ? 'an unknown caller' : caller}`);
      }
      return apply(original, this, [pass, init]);
    },
  }.fetch;
  Object.defineProperty(replacement, 'length', { value: original.length, writable: false, enumerable: false, configurable: true });
  Object.defineProperty(globalThis, 'fetch', { value: replacement, writable: descriptor.writable === true, configurable: true, enumerable: descriptor.enumerable === true });
}

// node:crypto: the CommonJS exports object is what `require`, `process.getBuiltinModule` and the ES-module view all read from.
// It is read before `process.getBuiltinModule` is trapped below.
const require = createRequire(import.meta.url);
const nodeCrypto = require('node:crypto');
trapAll('node:crypto', nodeCrypto);

// The global `crypto`: its methods live on the prototypes of the Crypto and SubtleCrypto instances.
const webcrypto = globalThis.crypto;
if (webcrypto !== undefined) {
  const cryptoProto = Object.getPrototypeOf(webcrypto);
  trapAll('crypto', cryptoProto, (key) => key !== 'getRandomValues' && key !== 'randomUUID');
  const subtle = webcrypto.subtle;
  if (subtle !== undefined) trapAll('crypto.subtle', Object.getPrototypeOf(subtle));
}

// Math.random
Object.defineProperty(Math, 'random', { value: trap('Math.random', Math.random), writable: true, configurable: true, enumerable: false });

// Every function of WebAssembly (compile, instantiate, validate, Module, Instance, Memory, Table, Global, Tag, ...).
const wasm = /** @type {object | undefined} */ (/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis)).WebAssembly);
if (typeof wasm === 'object' && wasm !== null) trapAll('WebAssembly', wasm);

// The routes to a built-in module, or to native code, that need no import.
trapAll('process', process, (key) => key !== 'getBuiltinModule' && key !== 'binding' && key !== 'dlopen');

// The entry points through which Node hands out fresh random values without any of the above (D-SLC-08).
// URL.createObjectURL mints a random UUID per call.
trapAll('URL', URL, (key) => key !== 'createObjectURL');
// A FormData body gets a random multipart boundary, drawn where the trap cannot reach. What it can do is keep a core file
// from ever holding a FormData: no construction, and none parsed out of a Request or Response.
// A gzip stream computes a CRC-32 with no import (D-SLC-19, CANON-0010): the compression streams are trapped the same way.
for (const name of ['FormData', 'WebSocket', 'CompressionStream', 'DecompressionStream']) {
  const original = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis))[name];
  if (typeof original !== 'function') continue;
  Object.defineProperty(globalThis, name, { value: trap(name, original), writable: true, configurable: true, enumerable: false });
}
// A built-in a program may import also exports some of the objects replaced above under their own name (`node:http` exports the
// `WebSocket` constructor), and an export that is the very original would be a way round the replacement (D-SLC-09). Every
// export of those built-ins that is an original already replaced gets its replacement (rule 4), before the ES-module view is refreshed.
for (const id of ['node:fs', 'node:fs/promises', 'node:path', 'node:http', 'node:url', 'node:util', 'node:stream/web']) {
  const exported = /** @type {Record<string, unknown>} */ (require(id));
  for (const key of Object.getOwnPropertyNames(exported)) {
    let value;
    try {
      value = exported[key];
    } catch {
      continue;
    }
    const replacement = typeof value === 'function' ? replacements.get(value) : undefined;
    if (replacement === undefined) continue;
    const descriptor = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(exported, key));
    if (descriptor.configurable !== true) throw new Error(`chitpad trap: ${id}.${key} is the function ${replacement.name} and cannot be replaced`);
    Object.defineProperty(exported, key, { value: replacement, writable: true, configurable: true, enumerable: descriptor.enumerable === true });
  }
}
trapFetch();
trapAll('Response.prototype', Response.prototype, (key) => key !== 'formData');
trapAll('Request.prototype', Request.prototype, (key) => key !== 'formData');
// Every mkdtemp function of node:fs and of node:fs/promises (the same object as fs.promises).
const nodeFs = require('node:fs');
trapAll('node:fs', nodeFs, (key) => !key.startsWith('mkdtemp'));
trapAll('node:fs.promises', nodeFs.promises, (key) => !key.startsWith('mkdtemp'));

// Rule 6, last: every replacement exists now.
redirectPrototypeCopies();

syncBuiltinESMExports();

// The canary: the trap is installed. One line per process, so that a run can show the trap was loaded in every process it started.
if (LOG !== undefined && LOG !== '') appendFileSync(LOG, `LOADED ${process.pid}\n`);
