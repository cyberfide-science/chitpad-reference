// B4 test harness: real processes only. Seven pad managers, five witness nodes (or scripted witnesses from
// byzantine-witness.ts), pads from the real provisioning tool, and the real `chitpad` client binary, in a temporary
// directory, on ports chosen by the operating system. Every pad manager gets a capability pad from the real provisioning
// tool (`--capability`, REQ-PRV-05); callers are given data directories, never URLs (REQ-PAD-10, D-SLC-06).
// Test code: not part of the core path (REQ-LED-02).
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CALL_HEADER, isProcessAlive, readEndpoint, REPLY_HEADER } from '@chitpad/local';
import type { Endpoint } from '@chitpad/local';
import { HttpPadPort } from '../../packages/witness/src/node/http-pad.ts';
import type { ByzMode } from './byzantine-witness.ts';

export const REPO = resolve(import.meta.dirname, '..', '..');
export const SCRIPT = {
  padmgr: join(REPO, 'packages', 'padmgr', 'src', 'cli.ts'),
  provision: join(REPO, 'packages', 'provision', 'src', 'cli.ts'),
  witness: join(REPO, 'packages', 'witness', 'src', 'node', 'bin.ts'),
  client: join(REPO, 'packages', 'client', 'src', 'bin.ts'),
  byzantine: join(REPO, 'tests', 'support', 'byzantine-witness.ts'),
  trap: join(REPO, 'tools', 'trap-primitives.mjs'),
};

export const WITNESSES = ['w1', 'w2', 'w3', 'w4', 'w5'] as const;
export const PEOPLE = ['alice', 'bob'] as const;

/** The environment of a trapped run (REQ-LED-08): the preload, and code generation from strings disabled. */
export function trapEnv(logFile: string): Record<string, string> {
  return {
    NODE_OPTIONS: `--import ${pathToFileURL(SCRIPT.trap).href} --disallow-code-generation-from-strings`,
    CHITPAD_TRAP_LOG: logFile,
  };
}

/** A long-running process that has printed its ready line. */
export interface Proc {
  name: string;
  child: ChildProcess;
  out: string;
  err: string;
  port: number;
  exited: Promise<number | null>;
}

function track(name: string, child: ChildProcess): Proc {
  const proc: Proc = {
    name,
    child,
    out: '',
    err: '',
    port: 0,
    exited: new Promise((done) => child.once('exit', (code) => done(code))),
  };
  child.stdout?.on('data', (chunk: Buffer) => (proc.out += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (proc.err += chunk.toString('utf8')));
  return proc;
}

/** Ports that Node's fetch refuses to connect to ("bad port"): a server the operating system put there is unreachable by fetch. */
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117,
  119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * When a start failed because a lock is "held by process N" (witness) or a data directory is "in use by process N" (pad manager), what N is now (read only: tasklist on Windows, ps elsewhere), so a
 * recurrence of a reused process id names the process that has it. Empty when stderr names no holder.
 */
function describeLockHolder(stderr: string): string {
  const m = /(?:held by|in use by) process ([0-9]+)/.exec(stderr);
  if (m === null) return '';
  const pid = m[1] as string;
  const r =
    process.platform === 'win32'
      ? spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      : spawnSync('ps', ['-p', pid, '-o', 'pid=,lstart=,command='], { encoding: 'utf8', timeout: 5000 });
  const text = typeof r.stdout === 'string' ? r.stdout.trim() : '';
  return `lock holder ${pid} now: ${text === '' || /^INFO:/.test(text) ? 'no such process' : text}\n`;
}

/**
 * A process that was stopped (or killed) has exited, but on Windows a plain kill is TerminateProcess and its lock file stays
 * behind. The operating system may give that process id to another process before the data directory is used again, which
 * makes the dead lock look held (ledger R-15). Removes `lockFile` only when it still names the process that has just exited.
 */
function removeLockOf(proc: Proc | undefined, lockFile: string): void {
  const pid = proc?.child.pid;
  if (pid === undefined) return;
  try {
    if (readFileSync(lockFile, 'utf8').trim() !== String(pid)) return;
  } catch {
    return;
  }
  rmSync(lockFile, { force: true });
}

/**
 * Starts a server program and resolves once it has printed `{"listening":{...}}`. When the operating system picks one of
 * the ports that fetch refuses, the server is stopped and started again (the choice is the OS's, the drill is not about it).
 */
export async function startServer(name: string, script: string, args: string[], env: Record<string, string> = {}): Promise<Proc> {
  for (let attempt = 0; ; attempt++) {
    const proc = await startServerOnce(name, script, args, env);
    if (!FETCH_BAD_PORTS.has(proc.port) || attempt >= 20) return proc;
    proc.child.kill();
    await proc.exited;
  }
}

function startServerOnce(name: string, script: string, args: string[], env: Record<string, string>): Promise<Proc> {
  const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...env } });
  const proc = track(name, child);
  return new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not become ready\n${proc.err}`)), 30_000);
    const check = (): void => {
      const line = proc.out.split('\n').find((l) => l.startsWith('{"listening"'));
      if (line === undefined) return;
      clearTimeout(timer);
      proc.port = (JSON.parse(line) as { listening: { port: number } }).listening.port;
      resolveReady(proc);
    };
    child.stdout?.on('data', check);
    void proc.exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`${name} exited with ${String(code)} before it was ready\n${proc.err}${describeLockHolder(proc.err)}`));
    });
  });
}

/**
 * Starts a server program that is expected to refuse to start, and resolves with how it ended. A program that
 * does print a ready line is stopped again and reported as `ready: true`.
 */
export function startExpectingExit(script: string, args: string[], env: Record<string, string> = {}): Promise<RunResult & { ready: boolean }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    let ready = false;
    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
      if (stdout.includes('{"listening"')) {
        ready = true;
        child.kill();
      }
    });
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => done({ code, stdout, stderr, ready }));
  });
}

export async function stopProc(proc: Proc | undefined, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (proc === undefined || proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  proc.child.kill(signal);
  await proc.exited;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a program to completion; with timeoutMs the child is killed after that long, so a program that never ends cannot hang the caller. */
export function runScript(script: string, args: string[], env: Record<string, string> = {}, timeoutMs?: number): Promise<RunResult> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...env }, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }) });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => done({ code, stdout, stderr }));
  });
}

/** Runs a shell command such as `npm run lint:core` in `cwd`. */
export function runShell(command: string, cwd: string, env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((done, reject) => {
    // NODE_TEST_CONTEXT marks "inside a node:test file"; inherited, it makes a nested `node --test` refuse to run anything and exit 0.
    const inherited = { ...process.env };
    delete inherited.NODE_TEST_CONTEXT;
    const child = spawn(command, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...inherited, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => done({ code, stdout, stderr }));
  });
}

/** Writes a capability pad for a pad manager's data directory with the real provisioning tool (REQ-PRV-05). */
export async function provisionCapability(dataDir: string, party: string, starts = 64): Promise<RunResult> {
  const r = await runScript(SCRIPT.provision, ['--capability', '--party', party, '--starts', String(starts), '--out', dataDir, '--source', 'placeholder-os']);
  if (r.code !== 0) throw new Error(`provision --capability for ${party} failed (${String(r.code)}): ${r.stderr}`);
  return r;
}

/** Starts a pad manager. A data directory without a capability pad gets one first, from the real tool, without the trap. */
export async function startPadmgr(party: string, dataDir: string, port = 0, env: Record<string, string> = {}): Promise<Proc> {
  if (!existsSync(join(dataDir, 'capability.json'))) await provisionCapability(dataDir, party);
  return startServer(`padmgr-${party}`, SCRIPT.padmgr, ['--party', party, '--data-dir', dataDir, '--port', String(port)], env);
}

export interface Provisioned {
  outA: string;
  outB: string;
  result: RunResult;
}

/** Runs the real provisioning tool with the placeholder source. `a` takes `outA`, `b` takes `outB`. */
export async function provisionPad(root: string, a: string, b: string, epoch: number, slices: number): Promise<Provisioned> {
  const outA = join(root, 'pads', `${a}.${b}.${epoch}`, 'a');
  const outB = join(root, 'pads', `${a}.${b}.${epoch}`, 'b');
  const result = await runScript(SCRIPT.provision, [
    '--a', a, '--b', b, '--epoch', String(epoch), '--slices', String(slices),
    '--out-a', outA, '--out-b', outB, '--source', 'placeholder-os',
  ]);
  if (result.code !== 0) throw new Error(`provision ${a}.${b}.${epoch} failed: ${result.stderr}`);
  return { outA, outB, result };
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  text: () => string;
  json: () => Record<string, unknown>;
}

/**
 * One HTTP request with every header under the caller's control (Node's `fetch` does not let a test choose `Host`,
 * and adds headers of its own). Nothing is added except what `headers` names, `Host` (unless given) and `Content-Length`.
 */
export function rawRequest(
  port: number,
  opts: { method: string; path: string; headers?: Record<string, string>; body?: Uint8Array | string },
): Promise<RawResponse> {
  return new Promise((done, reject) => {
    const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? Buffer.from(opts.body) : Buffer.from(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (body !== undefined) headers['Content-Length'] = String(body.length);
    const req = request({ host: '127.0.0.1', port, method: opts.method, path: opts.path, headers, agent: false, timeout: 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const bytes = new Uint8Array(Buffer.concat(chunks));
        done({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: bytes,
          text: () => new TextDecoder().decode(bytes),
          json: () => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>,
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.end(body);
  });
}

export interface PadCallOptions {
  /** The call token to send. `undefined`: the right one from `endpoint.json`. `null`: none. */
  call?: string | null;
  /** The content type to send with a body. `undefined`: the one the route expects. `null`: none. */
  contentType?: string | null;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
}

/** The endpoint file of a pad manager, which the test is entitled to read like any caller of the owner's. */
export function endpointOf(padmgrDataDir: string): Endpoint {
  const endpoint = readEndpoint(padmgrDataDir);
  if (endpoint === null) throw new Error(`no valid endpoint.json in ${padmgrDataDir}`);
  return endpoint;
}

/** A direct request to a pad manager, as its owner makes it: the call token from the endpoint file, the route's content type. */
export function padCall(padmgrDataDir: string, method: string, path: string, opts: PadCallOptions = {}): Promise<RawResponse> {
  const endpoint = endpointOf(padmgrDataDir);
  const headers: Record<string, string> = {};
  const call = opts.call === undefined ? endpoint.call : opts.call;
  if (call !== null) headers[CALL_HEADER] = call;
  if (opts.body !== undefined) {
    const type = opts.contentType === undefined ? (typeof opts.body === 'string' ? 'application/json' : 'application/octet-stream') : opts.contentType;
    if (type !== null) headers['Content-Type'] = type;
  }
  return rawRequest(endpoint.port, { method, path, headers: { ...headers, ...(opts.headers ?? {}) }, ...(opts.body === undefined ? {} : { body: opts.body }) });
}

/** True when the response carries the reply token of the pad manager that wrote `padmgrDataDir`'s endpoint file. */
export function hasReplyToken(padmgrDataDir: string, r: RawResponse): boolean {
  return r.headers[REPLY_HEADER] === endpointOf(padmgrDataDir).reply;
}

/** POST /v1/links by the owner's rules. */
export function registerPad(padmgrDataDir: string, padDir: string): Promise<RawResponse> {
  return padCall(padmgrDataDir, 'POST', '/v1/links', { body: JSON.stringify({ pad_dir: padDir }) });
}

export interface LinkView {
  link_id: string;
  peer: string;
  status: string;
  status_reason: string | null;
  tx_next: number | null;
  rx_next: number | null;
  tx_remaining: number | null;
  rx_remaining: number | null;
  rejects: number | null;
  entropy_class: string;
  warning: string | null;
}

export async function listLinks(padmgrDataDir: string): Promise<LinkView[]> {
  const r = await padCall(padmgrDataDir, 'GET', '/v1/links');
  if (r.status !== 200 || !hasReplyToken(padmgrDataDir, r)) throw new Error(`GET /v1/links at ${padmgrDataDir}: ${r.status} ${r.text()}`);
  return (r.json() as { links: LinkView[] }).links;
}

export async function linkOf(padmgrDataDir: string, linkId: string): Promise<LinkView> {
  const found = (await listLinks(padmgrDataDir)).find((l) => l.link_id === linkId);
  if (found === undefined) throw new Error(`link ${linkId} is not registered at ${padmgrDataDir}`);
  return found;
}

/** POSTs one frame to a witness node, as a client would. */
export async function postFrame(witnessUrl: string, frame: Uint8Array): Promise<{ status: number; body: Uint8Array; json: { error?: string; detail?: unknown } | null }> {
  const response = await fetch(`${witnessUrl}/v1/frames`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: frame as Uint8Array<ArrayBuffer>,
    signal: AbortSignal.timeout(15_000),
  });
  const body = new Uint8Array(await response.arrayBuffer());
  let json: { error?: string; detail?: unknown } | null = null;
  if ((response.headers.get('content-type') ?? '').includes('json')) json = JSON.parse(new TextDecoder().decode(body)) as { error?: string; detail?: unknown };
  return { status: response.status, body, json };
}

export interface ClientResult {
  code: number | null;
  json: Record<string, unknown>;
  stderr: string;
}

export interface WitnessEntry {
  id: string;
  outcome?: string;
  result?: string;
  enrolled?: boolean;
  hint?: string;
  link_status?: string;
  reason?: string;
}

export type WitnessSpec = 'honest' | 'offline' | { byz: ByzMode; act?: string; doc?: Uint8Array };

export interface WorldOptions {
  slices?: number;
  /** Per witness; the default is `honest`. */
  witnesses?: Partial<Record<(typeof WITNESSES)[number], WitnessSpec>>;
  /** Runs after the ten pads exist and before any is registered. */
  afterProvision?: (world: World) => void | Promise<void>;
  /** The trapped run of REQ-LED-08: every pad manager, witness node and client command runs under the trap. */
  trap?: boolean;
}

/** Everything one test needs: the processes, the directories and the client commands. */
export class World {
  readonly root: string;
  readonly padmgrs = new Map<string, Proc>();
  readonly witnessProcs = new Map<string, Proc>();
  readonly witnessUrls = new Map<string, string>();
  readonly extra: Proc[] = [];
  /** Environment given to every pad manager, witness node and client command (provisioning never gets it). */
  readonly env: Record<string, string> = {};
  /** The trap log of a trapped run, or null. */
  trapLog: string | null = null;

  private constructor(root: string) {
    this.root = root;
  }

  static async create(options: WorldOptions = {}): Promise<World> {
    const world = new World(mkdtempSync(join(tmpdir(), 'chitpad-b4-')));
    try {
      if (options.trap === true) {
        world.trapLog = join(world.root, 'trap.log');
        Object.assign(world.env, trapEnv(world.trapLog));
      }
      await world.build(options);
    } catch (error) {
      await world.close();
      throw error;
    }
    return world;
  }

  padmgrDataDir(party: string): string {
    return join(this.root, `padmgr-${party}`);
  }
  /** The base URL of a running pad manager, read from its endpoint file like any caller does. */
  padmgrUrl(party: string): string {
    return `http://127.0.0.1:${endpointOf(this.padmgrDataDir(party)).port}`;
  }
  witnessDataDir(w: string): string {
    return join(this.root, `witness-${w}`);
  }
  clientDir(person: string): string {
    return join(this.root, `client-${person}`);
  }
  /** `side` person: the person's copy (owner a). `witness`: the witness's copy (owner b). */
  padDir(person: string, w: string, side: 'person' | 'witness'): string {
    return join(this.root, 'pads', `${person}.${w}.1`, side === 'person' ? 'a' : 'b');
  }
  linkId(person: string, w: string): string {
    return `${person}.${w}.1`;
  }
  padPort(party: string): HttpPadPort {
    return new HttpPadPort(this.padmgrDataDir(party));
  }
  link(party: string, linkId: string): Promise<LinkView> {
    return linkOf(this.padmgrDataDir(party), linkId);
  }
  writeFile(name: string, bytes: Uint8Array): string {
    mkdirSync(join(this.root, 'files'), { recursive: true });
    const path = join(this.root, 'files', name);
    writeFileSync(path, bytes);
    return path;
  }
  /** Starts another pad manager (a clone, for example) under this world's environment; it is stopped by `close`. */
  async startExtraPadmgr(party: string, dataDir: string): Promise<Proc> {
    const proc = await startPadmgr(party, dataDir, 0, this.env);
    this.extra.push(proc);
    return proc;
  }

  private async build(options: WorldOptions): Promise<void> {
    const slices = options.slices ?? 512;
    const parties = ['alice', 'bob', ...WITNESSES];
    // Every start is waited for, so that a manager that comes up after another one failed is still registered and `close` stops it:
    // with Promise.all the failure ended `create` first, `close` ran, and the late managers were left running (a test process
    // that never exits, seen in the nested run of the gate while the machine was loaded).
    const started = await Promise.allSettled(parties.map((p) => startPadmgr(p, this.padmgrDataDir(p), 0, this.env)));
    started.forEach((r, i) => {
      if (r.status === 'fulfilled') this.padmgrs.set(parties[i] as string, r.value);
    });
    const failed = started.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed !== undefined) throw failed.reason as Error;

    for (const w of WITNESSES) {
      const spec = options.witnesses?.[w] ?? 'honest';
      const common = ['--id', w, '--port', '0', '--padmgr-dir', this.padmgrDataDir(w)];
      let proc: Proc;
      if (typeof spec === 'object') {
        const args = [...common, '--mode', spec.byz];
        if (spec.act !== undefined) args.push('--act', spec.act);
        if (spec.doc !== undefined) args.push('--doc', this.writeFile(`byz-${w}.bin`, spec.doc));
        proc = await startServer(`byz-${w}`, SCRIPT.byzantine, args);
      } else {
        proc = await startServer(`witness-${w}`, SCRIPT.witness, ['serve', '--data-dir', this.witnessDataDir(w), ...common], this.env);
      }
      this.witnessProcs.set(w, proc);
      this.witnessUrls.set(w, `http://127.0.0.1:${proc.port}`);
    }

    await Promise.all(PEOPLE.flatMap((person) => WITNESSES.map((w) => provisionPadDirs(this, person, w, slices))));
    await options.afterProvision?.(this);

    for (const person of PEOPLE) {
      mkdirSync(this.clientDir(person), { recursive: true });
      writeFileSync(join(this.clientDir(person), 'client.json'), JSON.stringify({ party: person, padmgr_dir: this.padmgrDataDir(person), witnesses: [] }));
    }
    // Witness side: one enroll stream per witness (its enrollment.json is written by each call). Client side: one per person.
    await Promise.all([
      ...WITNESSES.map(async (w) => {
        for (const person of PEOPLE) {
          const r = await runScript(
            SCRIPT.witness,
            ['enroll', '--data-dir', this.witnessDataDir(w), '--padmgr-dir', this.padmgrDataDir(w), '--pad-dir', this.padDir(person, w, 'witness')],
            this.env,
          );
          if (r.code !== 0) throw new Error(`witness enroll ${person} at ${w} failed: ${r.stderr}`);
        }
      }),
      ...PEOPLE.map(async (person) => {
        for (const w of WITNESSES) {
          const r = await this.chitpad(person, ['link', 'add', '--pad-dir', this.padDir(person, w, 'person'), '--url', this.witnessUrls.get(w) as string]);
          if (r.code !== 0) throw new Error(`link add ${person} ${w} failed: ${JSON.stringify(r.json)} ${r.stderr}`);
        }
      }),
    ]);

    for (const w of WITNESSES) {
      if ((options.witnesses?.[w] ?? 'honest') === 'offline') await this.stopWitness(w, true);
    }
  }

  /** Runs one `chitpad` command for `person` and parses its single JSON line. */
  async chitpad(person: string, args: string[]): Promise<ClientResult> {
    const r = await runScript(SCRIPT.client, [...args, '--data-dir', this.clientDir(person)], this.env);
    const line = r.stdout.split('\n').find((l) => l.startsWith('{'));
    return { code: r.code, json: line === undefined ? {} : (JSON.parse(line) as Record<string, unknown>), stderr: r.stderr };
  }

  /** Kills the witness node (and, with `withPadmgr`, its pad manager): the witness is simply not running. */
  async stopWitness(w: string, withPadmgr = false): Promise<void> {
    const witness = this.witnessProcs.get(w);
    await stopProc(witness);
    removeLockOf(witness, join(this.witnessDataDir(w), 'witness.lock'));
    if (withPadmgr) {
      const padmgr = this.padmgrs.get(w);
      await stopProc(padmgr);
      removeLockOf(padmgr, join(this.padmgrDataDir(w), 'padmgr.lock'));
    }
  }

  /**
   * Starts a stopped witness again on the port it first had (the clients' configuration holds that URL): its pad manager
   * too, with `withPadmgr`. The node is honest, or the scripted witness in `byz` mode, on the same pad manager data directory
   * (REQ-DRL-14: a witness "turns" when its node is stopped and the liar is started on its pad manager and port).
   */
  async startWitness(w: string, options: { withPadmgr?: boolean; byz?: ByzMode } = {}): Promise<void> {
    if (options.withPadmgr === true) await this.restartPadmgr(w);
    const port = String(new URL(this.witnessUrls.get(w) as string).port);
    const common = ['--id', w, '--port', port, '--padmgr-dir', this.padmgrDataDir(w)];
    const proc =
      options.byz === undefined
        ? await startServer(`witness-${w}`, SCRIPT.witness, ['serve', '--data-dir', this.witnessDataDir(w), ...common], this.env)
        : await startServer(`byz-${w}`, SCRIPT.byzantine, [...common, '--mode', options.byz]);
    this.witnessProcs.set(w, proc);
  }

  /** Kills a pad manager without warning. Its endpoint file stays behind, as after a crash. */
  async killPadmgr(party: string): Promise<void> {
    // SIGKILL: on POSIX a plain kill is SIGTERM, which the manager answers with an orderly stop that deletes endpoint.json.
    const padmgr = this.padmgrs.get(party);
    await stopProc(padmgr, 'SIGKILL');
    removeLockOf(padmgr, join(this.padmgrDataDir(party), 'padmgr.lock'));
  }

  /**
   * Starts a pad manager again on its data directory. It takes the next start slice of its capability pad, so it has
   * new tokens, and it listens on a port of the operating system's choosing: callers find both through its endpoint file.
   */
  async restartPadmgr(party: string): Promise<Proc> {
    const old = this.padmgrs.get(party);
    await stopProc(old);
    removeLockOf(old, join(this.padmgrDataDir(party), 'padmgr.lock'));
    const proc = await startPadmgr(party, this.padmgrDataDir(party), 0, this.env);
    this.padmgrs.set(party, proc);
    return proc;
  }

  async close(): Promise<void> {
    await Promise.all([...this.padmgrs.values(), ...this.witnessProcs.values(), ...this.extra].map((p) => stopProc(p)));
    rmSync(this.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** The part of a pad directory's state.json that the drills edit on a clone. */
export interface EditableState {
  tx: { next: number };
  [key: string]: unknown;
}

export interface Clone {
  /** The clone's own pad manager, reached through its data directory. */
  port: HttpPadPort;
  dataDir: string;
  /** The byte-for-byte copy that the clone's pad manager registered. */
  padDir: string;
}

/** What `cloneLink` knows about one pad directory's `lock` (D-SLC-12, D2). */
export interface LockView {
  pad_dir: string;
  /** The text of `lock`, or null when there is none. */
  lock: string | null;
  /** The process id the lock names, or null when it names none. */
  pid: number | null;
  /** Whether that process is alive now. */
  alive: boolean | null;
  /** Whether `lock.takeover` exists. */
  takeover: boolean;
}

/** The record of one `cloneLink` call (D-SLC-12, D2): the process ids and the locks just before the restart. */
export interface CloneRecord {
  at: string;
  party: string;
  name: string;
  killed_pid: number | null;
  clone_pid: number | null;
  restarted_pid: number | null;
  locks_before_restart: LockView[];
  /** Every `link unavailable at startup` line the restarted manager had written when the check was made (D-SLC-13: D4's precondition). */
  startup_lines: string[];
}

/** What a hook of `cloneLink` is given, just before the restarted manager starts. */
export interface BeforeRestart {
  killedPid: number | null;
  clonePid: number | null;
  /** Each pad directory of `party`'s `links.json`. */
  padDirs: string[];
}

/** The pad directories listed in `party`'s `links.json`, and what each one's `lock` says. */
function lockViews(world: World, party: string): LockView[] {
  let dirs: string[] = [];
  try {
    const json = JSON.parse(readFileSync(join(world.padmgrDataDir(party), 'links.json'), 'utf8')) as { links: { pad_dir: string }[] };
    dirs = json.links.map((l) => l.pad_dir);
  } catch {
    // No links.json to read: there is nothing to show, and the failure says so by listing no directory.
  }
  return dirs.map((pad_dir) => {
    let lock: string | null = null;
    try {
      lock = readFileSync(join(pad_dir, 'lock'), 'utf8');
    } catch {
      // No lock, or one that cannot be read now.
    }
    const pid = lock !== null && /^[0-9]{1,10}$/.test(lock.trim()) ? Number(lock.trim()) : null;
    return { pad_dir, lock, pid, alive: pid === null ? null : isProcessAlive(pid), takeover: existsSync(join(pad_dir, 'lock.takeover')) };
  });
}

/** Resolves once `proc` has written nothing to stderr for `quietMs`, or after `maxMs`. */
async function stderrQuiet(proc: Proc, quietMs: number, maxMs: number): Promise<void> {
  const start = Date.now();
  let seen = proc.err.length;
  let since = Date.now();
  while (Date.now() - start < maxMs && Date.now() - since < quietMs) {
    await new Promise<void>((done) => setTimeout(done, 50));
    if (proc.err.length !== seen) {
      seen = proc.err.length;
      since = Date.now();
    }
  }
}

/**
 * The adversary's copy. Stops `party`'s pad manager, copies `padDir` byte for byte, optionally edits the copy's
 * `state.json` (the clone is the adversary's, so the drill may), starts a second pad manager for the same party on its
 * own data directory and registers the copy, then starts the genuine pad manager again.
 *
 * D-SLC-12: the links `party`'s manager serves are read before the kill and again from the restarted manager. A link that
 * is missing there makes this throw, once the restarted manager's stderr has been quiet for 1 s (10 s at most), with the
 * missing ids, that stderr, the record of this call and what each pad directory's `lock` says. It never retries, restarts
 * or registers again. Each call appends its record, as one JSON line, to the file named by CHITPAD_DRILL_PIDLOG, if set.
 * `beforeRestart` runs just before the restarted manager starts (the reproduction of a reused process id uses it).
 */
export async function cloneLink(
  world: World,
  party: string,
  padDir: string,
  name: string,
  editState?: (state: EditableState) => void,
  beforeRestart?: (info: BeforeRestart) => void | Promise<void>,
): Promise<Clone> {
  const record: CloneRecord = { at: new Date().toISOString(), party, name, killed_pid: null, clone_pid: null, restarted_pid: null, locks_before_restart: [], startup_lines: [] };
  let restartedProc: Proc | null = null;
  const logRecord = (): void => {
    record.startup_lines = (restartedProc?.err ?? '').split('\n').filter((l) => l.includes('link unavailable at startup'));
    const file = process.env.CHITPAD_DRILL_PIDLOG;
    if (file !== undefined && file !== '') appendFileSync(file, `${JSON.stringify(record)}\n`);
  };
  const wanted = (await listLinks(world.padmgrDataDir(party))).map((l) => l.link_id);
  record.killed_pid = world.padmgrs.get(party)?.child.pid ?? null;
  await world.killPadmgr(party);
  // A killed manager leaves padmgr.lock naming a dead process; if the operating system has already given that number to
  // another process the lock looks held (ledger R-15). Taking over a stale lock is not what this helper is about.
  rmSync(join(world.padmgrDataDir(party), 'padmgr.lock'), { force: true });
  const copy = join(world.root, `clone-${name}`);
  // The lock files name a process, they are not pad material, and a process id that the operating system has reused would
  // make the copy's lock look held (ledger R-15): a copied stick is registered with a manager that takes its own lock.
  cpSync(padDir, copy, { recursive: true, filter: (from) => basename(from) !== 'lock' && basename(from) !== 'lock.takeover' });
  if (editState !== undefined) {
    const file = join(copy, 'state.json');
    const state = JSON.parse(readFileSync(file, 'utf8')) as EditableState;
    editState(state);
    writeFileSync(file, JSON.stringify(state, null, 2));
  }
  const dataDir = join(world.root, `padmgr-clone-${name}`);
  const cloneProc = await world.startExtraPadmgr(party, dataDir);
  record.clone_pid = cloneProc.child.pid ?? null;
  const registered = await registerPad(dataDir, copy);
  if (registered.status !== 201) {
    logRecord();
    throw new Error(`the clone's pad manager did not register the copy: ${registered.status} ${registered.text()}`);
  }
  if (beforeRestart !== undefined) await beforeRestart({ killedPid: record.killed_pid, clonePid: record.clone_pid, padDirs: lockViews(world, party).map((v) => v.pad_dir) });
  record.locks_before_restart = lockViews(world, party);
  const restarted = await world.restartPadmgr(party);
  restartedProc = restarted;
  record.restarted_pid = restarted.child.pid ?? null;
  let missing: string[];
  let listFailure = '';
  try {
    const have = new Set((await listLinks(world.padmgrDataDir(party))).map((l) => l.link_id));
    missing = wanted.filter((id) => !have.has(id));
  } catch (e) {
    missing = wanted;
    listFailure = `listing the restarted manager's links failed: ${(e as Error).message}\n`;
  }
  if (missing.length > 0) {
    await stderrQuiet(restarted, 1_000, 10_000);
    logRecord();
    throw new Error(
      `the restarted pad manager of ${party} did not take back ${missing.join(', ')} (links before the kill: ${wanted.join(', ')})\n${listFailure}` +
        `its stderr:\n${restarted.err}\nrecord of this cloneLink call: ${JSON.stringify(record)}\n` +
        `pad directories now: ${JSON.stringify(lockViews(world, party))}`,
    );
  }
  logRecord();
  return { port: new HttpPadPort(dataDir), dataDir, padDir: copy };
}

async function provisionPadDirs(world: World, person: string, w: string, slices: number): Promise<void> {
  const outA = world.padDir(person, w, 'person');
  const outB = world.padDir(person, w, 'witness');
  const r = await runScript(SCRIPT.provision, [
    '--a', person, '--b', w, '--epoch', '1', '--slices', String(slices),
    '--out-a', outA, '--out-b', outB, '--source', 'placeholder-os',
  ]);
  if (r.code !== 0) throw new Error(`provision ${person}.${w}.1 failed: ${r.stderr}`);
}

/** Every record file a witness holds for an act: the whole file is `meta_len || meta || document`. */
export function readRecordFile(world: World, w: string, actId: string): Uint8Array | null {
  try {
    return new Uint8Array(readFileSync(join(world.witnessDataDir(w), 'records', 'act', encodeURIComponent(actId))));
  } catch {
    return null;
  }
}

export function documentOf(recordFile: Uint8Array): Uint8Array {
  const metaLen = new DataView(recordFile.buffer, recordFile.byteOffset, recordFile.byteLength).getUint32(0, false);
  return recordFile.slice(4 + metaLen);
}

/** A repeatable test document of `n` bytes. */
export function makeDoc(n: number, salt = 0): Uint8Array {
  return new Uint8Array(n).map((_, i) => (i * 31 + 5 + salt * 77) & 0xff);
}

export function byOutcome(entries: unknown, id: string): WitnessEntry {
  const found = (entries as WitnessEntry[]).find((e) => e.id === id);
  if (found === undefined) throw new Error(`no witness entry for ${id}`);
  return found;
}
