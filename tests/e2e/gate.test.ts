// REQ-SLC-01 "Tests run from source without a build", REQ-SLC-03 "Gate passes on a clean clone" and "Built binaries
// start", REQ-LED-07 "Lint fails when the core rule fails".
//
// The clone: every file git tracks or would track (not ignored) at the commit under test, copied to a temporary
// directory, then `npm ci` there. node_modules is installed, never copied or linked. The nested `npm test` runs this
// same suite, so it sets CHITPAD_NESTED_GATE=1 and this file skips itself there: that guard prevents infinite
// recursion and is the only reason any test here is skipped.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { REPO, runScript, runShell } from '../support/harness.ts';

const nested = process.env.CHITPAD_NESTED_GATE === '1';
const skip = nested ? 'nested gate run: this file is skipped inside the clone it created' : false;
// The nested run's reporter output is parsed, so its colors are switched off explicitly: FORCE_COLOR (which wins over NO_COLOR) in the
// user's own environment would otherwise wrap the lines of the spec reporter in ANSI escapes and hide the skip lines from the reader.
const NESTED = { CHITPAD_NESTED_GATE: '1', FORCE_COLOR: '0', NO_COLOR: '1', NODE_DISABLE_COLORS: '1' };
const LONG = 15 * 60_000;

let clone = '';
/** The output of the nested `npm test` that "Tests run from source" ran, for "No unexplained skips". */
let nestedTestOutput = '';

/** The two reasons a test may be skipped (D-SLC-09): it asserts something only POSIX shows, or the platform will not create a symbolic link. */
const KNOWN_SKIP_REASONS = [/^file modes exist only on POSIX$/, /^the platform refused to create a symbolic link( \([^)]*\))?$/];
/** The one suite the nested run skips on purpose: this file inside the clone it created. A suite, not a test, so `ℹ skipped` does not count it. */
const NESTED_GUARD = { suite: 'gate on a clean clone', reason: /^nested gate run: this file is skipped inside the clone it created$/ };

/** Output with its ANSI escape sequences (colors) removed, whatever environment colored it. */
function plain(output: string): string {
  return output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** The runner's own tally line `ℹ <label> <n>` of an output, or -1 when it has none. */
function tallyOf(output: string, label: string): number {
  return Number(new RegExp(`ℹ ${label} (\\d+)`).exec(plain(output))?.[1] ?? -1);
}

/** The skipped lines of a spec-reporter output, as `name # reason`, that give no known reason; and a line count that must match the runner's tally. */
function skipReport(output: string): { unexplained: string[]; skippedTests: number } {
  const unexplained: string[] = [];
  let skippedTests = 0;
  for (const line of plain(output).split(/\r?\n/)) {
    const m = /^\s*﹣ (.*?) \([\d.]+ms\)(?: # (.*))?$/.exec(line);
    if (m === null) continue;
    const [name, reason] = [m[1] as string, m[2] ?? ''];
    if (name === NESTED_GUARD.suite && NESTED_GUARD.reason.test(reason)) continue;
    skippedTests++;
    if (!KNOWN_SKIP_REASONS.some((known) => known.test(reason))) unexplained.push(`${name} # ${reason === '' ? '(no reason)' : reason}`);
  }
  return { unexplained, skippedTests };
}

before(() => {
  if (nested) return;
  clone = mkdtempSync(join(tmpdir(), 'chitpad-b4-gate-'));
  const listed = execFileSync('git', ['-C', REPO, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { maxBuffer: 64 * 1024 * 1024 })
    .toString('utf8')
    .split('\0')
    .filter((p) => p !== '');
  for (const rel of listed) {
    const from = join(REPO, rel);
    if (!existsSync(from)) continue; // tracked but deleted in the working tree
    mkdirSync(dirname(join(clone, rel)), { recursive: true });
    copyFileSync(from, join(clone, rel));
  }
});
after(() => {
  if (clone !== '') rmSync(clone, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

describe('the skip reader of "No unexplained skips"', () => {
  test('it names a skip with an unknown reason, a skip with none, and accepts the known ones', () => {
    const output = [
      '﹣ REQ-PAD-09 a lock file has mode 0600 (POSIX) (0.08ms) # file modes exist only on POSIX',
      '﹣ a symbolic link under src is rejected (164.4ms) # the platform refused to create a symbolic link (alias.ts)',
      '﹣ gate on a clean clone (0.178ms) # nested gate run: this file is skipped inside the clone it created',
      '﹣ flaky one (1.2ms) # flaky on CI',
      '﹣ lazy one (0.4ms)',
      '  ﹣ gate on a clean clone (0.1ms) # flaky again',
    ].join('\n');
    const { unexplained, skippedTests } = skipReport(output);
    assert.deepEqual(unexplained, ['flaky one # flaky on CI', 'lazy one # (no reason)', 'gate on a clean clone # flaky again']);
    assert.equal(skippedTests, 5);
  });

  test('it reads colored output (FORCE_COLOR in the user\'s environment) the same way, and still names an unknown reason', () => {
    const output = [
      '\u001b[90m﹣ a lock file has mode 0600 \u001b[90m(0.08ms)\u001b[39m # file modes exist only on POSIX\u001b[39m',
      '\u001b[90m﹣ flaky one \u001b[90m(1.2ms)\u001b[39m # flaky on CI\u001b[39m',
      '\u001b[34mℹ skipped 2\u001b[39m',
    ].join('\r\n');
    const { unexplained, skippedTests } = skipReport(output);
    assert.deepEqual(unexplained, ['flaky one # flaky on CI']);
    assert.equal(skippedTests, 2);
    assert.equal(tallyOf(output, 'skipped'), 2);
  });

  test('the nested environment yields uncolored output even when the parent forces colors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chitpad-skipread-'));
    const parentForceColor = process.env.FORCE_COLOR;
    try {
      writeFileSync(join(dir, 'a.test.mjs'), "import { test } from 'node:test';\ntest('lazy', { skip: 'file modes exist only on POSIX' }, () => {});\ntest('ok', () => {});\n");
      // runShell merges its override over the parent's environment: FORCE_COLOR=1 here plays what node's runner sets in a test file under a console.
      process.env.FORCE_COLOR = '1';
      const r = await runShell('node --test a.test.mjs', dir, NESTED);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.equal(r.stdout.includes('\u001b['), false, 'no escape sequence in the nested output');
      assert.deepEqual(skipReport(r.stdout), { unexplained: [], skippedTests: 1 });
      assert.equal(tallyOf(r.stdout, 'skipped'), 1);
    } finally {
      // Put the parent's own value back (the test file's environment may carry FORCE_COLOR under a console).
      if (parentForceColor === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = parentForceColor;
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  });
});

describe('gate on a clean clone', { skip }, () => {
  test('fresh clone: npm ci succeeds and there is no dist directory', { timeout: LONG }, async () => {
    const r = await runShell('npm ci --ignore-scripts', clone, NESTED);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    for (const pkg of ['link', 'local', 'padmgr', 'provision', 'witness', 'client']) {
      assert.equal(existsSync(join(clone, 'packages', pkg, 'dist')), false, `${pkg} has no dist before a build`);
    }
  });

  /** An exit code of 0 proves nothing if the runner ran nothing: require the runner's own tally. */
  function assertSuiteRan(output: string): void {
    output = plain(output);
    const tests = Math.max(tallyOf(output, 'tests'), 0);
    const pass = tallyOf(output, 'pass');
    assert.ok(tests >= 100, `the nested run executed ${tests} tests`);
    const skipped = tallyOf(output, 'skipped');
    // A test that can assert something only POSIX shows is declared skipped elsewhere (D-SLC-08): there every test passes.
    assert.equal(pass + skipped, tests, 'every nested test passed or was skipped');
    if (process.platform !== 'win32') assert.equal(skipped, 0, 'on POSIX nothing is skipped');
    assert.match(output, /ℹ fail 0\b/);
    assert.match(output, /ℹ cancelled 0\b/);
  }

  test('REQ-SLC-01 Tests run from source without a build: npm test exits 0', { timeout: LONG }, async () => {
    const r = await runShell('npm test', clone, NESTED);
    assert.equal(r.code, 0, r.stdout.slice(-4000) + r.stderr.slice(-2000));
    assertSuiteRan(r.stdout);
    nestedTestOutput = r.stdout;
  });

  test('REQ-SLC-03 No unexplained skips: every test the nested run skipped gives one of the two known reasons', () => {
    assert.notEqual(nestedTestOutput, '', 'the nested "npm test" of the test before this one produced no output');
    const tally = tallyOf(nestedTestOutput, 'skipped');
    const { unexplained, skippedTests } = skipReport(nestedTestOutput);
    assert.deepEqual(unexplained, [], 'a skip without a known reason');
    assert.equal(skippedTests, tally, 'every skipped test of the runner\'s tally was read from the output');
    if (process.platform !== 'win32') assert.equal(tally, 0, 'on POSIX nothing is skipped');
  });

  test('REQ-SLC-03 Gate passes on a clean clone: build, typecheck, lint, test each exit 0, in that order', { timeout: LONG }, async () => {
    for (const script of ['build', 'typecheck', 'lint', 'test']) {
      const r = await runShell(`npm run ${script}`, clone, NESTED);
      assert.equal(r.code, 0, `npm run ${script}:\n${r.stdout.slice(-4000)}${r.stderr.slice(-2000)}`);
      if (script === 'build') {
        // CANON-0016: the root build is npm's own workspace run; every package with a build script must have produced a dist/.
        let built = 0;
        for (const e of readdirSync(join(clone, 'packages'), { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          const manifest = JSON.parse(readFileSync(join(clone, 'packages', e.name, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
          if (manifest.scripts?.build === undefined) continue;
          built++;
          assert.ok(existsSync(join(clone, 'packages', e.name, 'dist')), `packages/${e.name} has a dist/ after npm run build`);
        }
        assert.ok(built >= 6, `${built} packages declare a build script`);
      }
      if (script === 'test') assertSuiteRan(r.stdout);
    }
  });

  test('REQ-SLC-03 Built binaries start: each of the four built binaries answers --help with exit 0 and its usage', { timeout: LONG }, async () => {
    const wanted: [string, RegExp][] = [
      ['packages/padmgr', /chitpad-padmgr/],
      ['packages/provision', /chitpad-provision/],
      ['packages/witness', /chitpad-witness/],
      ['packages/client', /chitpad/],
    ];
    for (const [dir, usage] of wanted) {
      const pkg = JSON.parse(readFileSync(join(clone, dir, 'package.json'), 'utf8')) as { bin: Record<string, string> };
      const entries = Object.values(pkg.bin);
      assert.equal(entries.length, 1, `${dir} declares one binary`);
      const entry = join(clone, dir, entries[0] as string);
      assert.ok(existsSync(entry), `${entry} was built`);
      const r = await runScript(entry, ['--help']);
      assert.equal(r.code, 0, `${dir}: ${r.stderr}`);
      assert.match(r.stdout, usage, `${dir} prints its usage`);
      assert.match(r.stdout, /Usage/i);
    }
  });

  test('REQ-LED-07 Lint fails when the core rule fails: a core file importing node:crypto makes npm run lint exit non-zero', { timeout: LONG }, async () => {
    const intruder = join(clone, 'packages', 'link', 'src', 'intruder.ts');
    writeFileSync(intruder, "import { randomBytes } from 'node:crypto';\nexport const x = randomBytes(1);\n");
    const r = await runShell('npm run lint', clone, NESTED);
    assert.notEqual(r.code, 0, 'lint exits non-zero');
    assert.match(r.stdout + r.stderr, /CORE-/, 'and names a core-path rule');
    rmSync(intruder);
    const clean = await runShell('npm run lint', clone, NESTED);
    assert.equal(clean.code, 0, 'the same tree passes again once the file is gone: ' + clean.stdout + clean.stderr);
  });
});
