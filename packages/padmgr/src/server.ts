// The pad manager: registry of pad directories, the local HTTP API (REQ-PAD-04 to REQ-PAD-06).
//
// Loopback only. Request bodies are buffered, then each request runs to completion in one synchronous step, so
// requests for one link are processed one at a time, in arrival order. No response, log line or error carries pad bytes.
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import {
  createEngine,
  InvalidStateError,
  MAX_AUTH_BYTES,
  MAX_BODY_BYTES,
  PLACEHOLDER_ENTROPY_WARNING,
  peekHeader,
} from '@chitpad/link';
import type { LinkEngine, ReceiveResult, SendResult } from '@chitpad/link';
import { FileStorage, inspectPadDir, InvalidPadError, PAD_LOCK } from './fs-storage.ts';
import type { EntropyClass } from './fs-storage.ts';
import { acquireLock, bindUnblocked, CALL_HEADER, LockedError, REPLY_HEADER, tokensEqual, writeFileDurable, type LockFs } from '@chitpad/local';
import type { Lock } from '@chitpad/local';
import { removeEndpoint, takeStartTokens, writeEndpoint } from './capability.ts';
import type { StartTokens } from './capability.ts';

export const API_VERSION = 1;
export const HOST = '127.0.0.1';
export const DATA_LOCK = 'padmgr.lock';
export const LINKS_FILE = 'links.json';
const LINKS_FORMAT = 'chitpad-links/1';
/** Largest request body read: a maximal frame plus headroom. Anything above it is refused. */
const MAX_REQUEST_BYTES = MAX_AUTH_BYTES + 4096;
const OCTET_STREAM = 'application/octet-stream';
const JSON_TYPE = 'application/json';

export interface PadManagerOptions {
  party: string;
  dataDir: string;
  /** 0 picks a free port. */
  port: number;
  /** Receives one line (without newline) of operator-facing log text. Defaults to a no-op. */
  log?: (line: string) => void;
  /**
   * Test seam: the port to bind on the given attempt (0 is the first), given the one requested. A test uses it to make the
   * first bind land on a port that fetch refuses. Absent in every real run.
   */
  portForBind?: (requested: number, attempt: number) => number;
  /** Test seam: the file operations of every lock the manager takes (D-SLC-13). Absent in every real run. */
  lockFs?: LockFs;
}

/** Thrown by `PadManager.start` when another live manager owns the data directory (exit code 3 in the CLI). */
export class DataDirLockedError extends Error {
  readonly code = 'DATA_DIR_LOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'DataDirLockedError';
  }
}

class ApiError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly detail: Record<string, unknown>;
  constructor(status: number, errorCode: string, detail: Record<string, unknown> = {}) {
    super(errorCode);
    this.status = status;
    this.errorCode = errorCode;
    this.detail = detail;
  }
}

interface LinkEntry {
  linkId: string;
  padDir: string;
  peer: string;
  owner: 'a' | 'b';
  slices: number;
  entropyClass: EntropyClass;
  storage: FileStorage;
  engine: LinkEngine;
  lock: Lock;
  /** Set when the pad directory's lock stopped naming this manager: the link is no longer served (REQ-PAD-04). */
  lost: boolean;
}

const SEND_STATUS: Record<string, number> = {
  LINK_NOT_ACTIVE: 423,
  BODY_TOO_LARGE: 413,
  PAD_EXHAUSTED: 507,
  ERASED_SLICE: 423,
  INVALID_STATE: 500,
};

const RECEIVE_STATUS: Record<string, number> = {
  MALFORMED: 400,
  WRONG_DIRECTION: 400,
  OUT_OF_RANGE: 400,
  BAD_TAG: 401,
  STALE_COUNTER: 409,
  CLONE_DETECTED: 409,
  PEER_ALARM: 409,
  STALE_NOTICE: 409,
  NOTICE_REFUSED: 409,
  LINK_NOT_ACTIVE: 423,
  ERASED_SLICE: 423,
  INVALID_STATE: 500,
};

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export class PadManager {
  readonly party: string;
  readonly dataDir: string;
  private readonly log: (line: string) => void;
  private readonly portForBind: ((requested: number, attempt: number) => number) | undefined;
  private readonly lockFs: LockFs | undefined;
  private readonly links = new Map<string, LinkEntry>();
  /** Directories listed in links.json that could not be loaded at startup. They stay listed so a later start can load them. */
  private readonly skipped: string[] = [];
  private readonly dataLock: Lock;
  private readonly tokens: StartTokens;
  private server: Server | null = null;
  private listeningPort = 0;

  private constructor(opts: PadManagerOptions, dataLock: Lock, tokens: StartTokens) {
    this.party = opts.party;
    this.portForBind = opts.portForBind;
    this.lockFs = opts.lockFs;
    this.dataDir = resolve(opts.dataDir);
    this.log = opts.log ?? (() => undefined);
    this.dataLock = dataLock;
    this.tokens = tokens;
  }

  /**
   * Locks the data directory, takes this start's capability tokens (REQ-PAD-10; throws CapabilityError when there is no
   * usable capability pad), loads the registered links (running recovery on each), starts listening, and publishes
   * `endpoint.json`.
   */
  static async start(opts: PadManagerOptions): Promise<PadManager> {
    const dataDir = resolve(opts.dataDir);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const log = opts.log ?? (() => undefined);
    let lock: Lock;
    try {
      lock = acquireLock(join(dataDir, DATA_LOCK), process.pid, (stale) =>
        log(`taking over stale lock ${DATA_LOCK} (process ${stale} is not running)`),
        opts.lockFs,
      );
    } catch (e) {
      if (e instanceof LockedError) {
        throw new DataDirLockedError(
          e.osCode !== null
            ? `data directory lock could not be read or created (${e.osCode})`
            : e.pid === 0
              ? 'data directory lock is held and names no process'
              : `data directory is in use by process ${e.pid}`,
        );
      }
      throw e;
    }
    let tokens: StartTokens;
    try {
      // An endpoint.json left by a run that did not stop cleanly is deleted as soon as this process holds the lock, so
      // that no caller reads it while this start is under way (REQ-PAD-10, D-SLC-07).
      removeEndpoint(dataDir);
      tokens = takeStartTokens(dataDir);
    } catch (e) {
      lock.release();
      throw e;
    }
    if (tokens.entropyClass === 'PLACEHOLDER_COMPUTATIONAL') log(PLACEHOLDER_ENTROPY_WARNING);
    const mgr = new PadManager(opts, lock, tokens);
    try {
      mgr.loadLinks();
      await mgr.listen(opts.port);
      writeEndpoint(dataDir, opts.party, mgr.port, tokens);
    } catch (e) {
      await mgr.close();
      throw e;
    }
    return mgr;
  }

  get port(): number {
    return this.listeningPort;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    }
    removeEndpoint(this.dataDir);
    this.releaseAll();
  }

  // ---- registry ----

  private linksPath(): string {
    return join(this.dataDir, LINKS_FILE);
  }

  private loadLinks(): void {
    let text: string;
    try {
      text = readFileSync(this.linksPath(), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const json = JSON.parse(text) as { format?: unknown; links?: unknown };
    if (json.format !== LINKS_FORMAT || !Array.isArray(json.links)) throw new Error(`${LINKS_FILE} is malformed`);
    for (const item of json.links as unknown[]) {
      const padDir = typeof item === 'object' && item !== null ? (item as { pad_dir?: unknown }).pad_dir : undefined;
      if (typeof padDir !== 'string') throw new Error(`${LINKS_FILE} is malformed`);
      try {
        // A missing or damaged state file does not stop startup: the link answers INVALID_STATE (REQ-PAD-02).
        this.register(padDir, false);
      } catch (e) {
        const why =
          e instanceof ApiError
            ? typeof e.detail.os_code === 'string'
              ? `${e.errorCode}, ${e.detail.os_code}`
              : e.errorCode
            : e instanceof Error
              ? e.name
              : 'ERROR';
        this.log(`link unavailable at startup (${why}): ${padDir}`);
        this.skipped.push(resolve(padDir));
      }
    }
  }

  private saveLinks(): void {
    const dirs = [...this.links.values()].map((l) => l.padDir);
    for (const dir of this.skipped) if (!dirs.some((d) => sameDir(d, dir))) dirs.push(dir);
    const body = { format: LINKS_FORMAT, links: dirs.map((pad_dir) => ({ pad_dir })) };
    writeFileDurable(this.linksPath(), new TextEncoder().encode(`${JSON.stringify(body, null, 2)}\n`));
  }

  /** Registers a pad directory in place. Throws ApiError. */
  private register(padDirArg: string, requireState: boolean): { entry: LinkEntry; existed: boolean } {
    const padDir = resolve(padDirArg);
    // The same directory again is the same link: nothing changes (D-SLC-04, W8).
    for (const known of this.links.values()) if (sameDir(known.padDir, padDir)) return { entry: known, existed: true };
    let info;
    try {
      info = inspectPadDir(padDir, this.party, { requireState });
    } catch (e) {
      if (e instanceof InvalidPadError) throw new ApiError(400, 'INVALID_PAD', { reason: e.message });
      throw e;
    }
    if (this.links.has(info.meta.linkId)) throw new ApiError(409, 'LINK_EXISTS', { link_id: info.meta.linkId });
    let lock: Lock;
    try {
      lock = acquireLock(join(padDir, PAD_LOCK), process.pid, (stale) =>
        this.log(`taking over stale pad lock for ${info.meta.linkId} (process ${stale} is not running)`),
        this.lockFs,
      );
    } catch (e) {
      if (e instanceof LockedError) {
        throw new ApiError(423, 'PAD_LOCKED', { link_id: info.meta.linkId, ...(e.osCode !== null && { os_code: e.osCode }) });
      }
      throw e;
    }
    let entry: LinkEntry;
    try {
      const storage = new FileStorage(padDir, info);
      // Creating the engine runs recovery: every slice below a persisted counter is zero before any request is served.
      // The engine also runs recovery itself before the operation that follows a storage fault (REQ-LNK-12).
      const engine = createEngine(storage);
      entry = {
        linkId: info.meta.linkId,
        padDir,
        peer: info.peer,
        owner: info.meta.owner,
        slices: info.meta.slicesPerHalf,
        entropyClass: info.entropyClass,
        storage,
        engine,
        lock,
        lost: false,
      };
    } catch (e) {
      lock.release();
      throw e;
    }
    this.links.set(entry.linkId, entry);
    if (entry.entropyClass === 'PLACEHOLDER_COMPUTATIONAL') {
      this.log(`link ${entry.linkId} uses a placeholder pad`);
      this.log(PLACEHOLDER_ENTROPY_WARNING);
    }
    return { entry, existed: false };
  }

  private releaseAll(): void {
    for (const l of this.links.values()) l.lock.release();
    this.links.clear();
    this.dataLock.release();
  }

  private linkJson(l: LinkEntry): Record<string, unknown> {
    let state;
    try {
      state = l.storage.readState();
    } catch (e) {
      if (!(e instanceof InvalidStateError)) throw e;
      state = null;
    }
    const warning = l.entropyClass === 'PLACEHOLDER_COMPUTATIONAL' ? PLACEHOLDER_ENTROPY_WARNING : null;
    const common = { link_id: l.linkId, peer: l.peer, owner: l.owner, slices_per_half: l.slices };
    if (state === null) {
      return {
        ...common,
        status: 'INVALID_STATE',
        status_reason: 'state.json is missing or invalid',
        tx_next: null,
        rx_next: null,
        tx_remaining: null,
        rx_remaining: null,
        rejects: null,
        low: false,
        entropy_class: l.entropyClass,
        warning,
      };
    }
    const txRemaining = l.slices - state.tx.next;
    return {
      ...common,
      status: state.status,
      status_reason: state.status_reason,
      tx_next: state.tx.next,
      rx_next: state.rx.next,
      tx_remaining: txRemaining,
      rx_remaining: l.slices - state.rx.next,
      rejects: state.rx.rejects,
      low: txRemaining * 10 < l.slices,
      entropy_class: l.entropyClass,
      warning,
    };
  }

  // ---- HTTP ----

  /** Binds the port (REQ-PAD-04): never one that fetch refuses, so with port 0 a bind that lands on one is undone and repeated. */
  private async listen(port: number): Promise<void> {
    let attempt = 0;
    const bind = (requested: number): Promise<number> => {
      const wanted = this.portForBind?.(requested, attempt++) ?? requested;
      const server = createServer((req, res) => {
        this.handle(req, res).catch((e: unknown) => {
          this.log(`internal error: ${e instanceof Error ? e.name : 'unknown'}`);
          if (!res.headersSent) sendJson(res, 500, { error: 'INTERNAL', detail: {} });
          else res.destroy();
        });
      });
      this.server = server;
      return new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(wanted, HOST, () => {
          server.off('error', reject);
          this.listeningPort = (server.address() as { port: number }).port;
          resolveListen(this.listeningPort);
        });
      });
    };
    const release = (): Promise<void> =>
      new Promise((done) => {
        const server = this.server;
        this.server = null;
        if (server === null) done();
        else server.close(() => done());
      });
    await bindUnblocked(port, bind, release);
  }

  /**
   * REQ-PAD-08 and REQ-PAD-10: the checks every request passes before routing and before its body is used. In order:
   * Host, Origin, Sec-Fetch-Site (403, no reply token); the call token, except for GET /health (403, no reply token);
   * then the content type of a POST (415). Every answer from here on carries the reply token.
   */
  private admit(req: IncomingMessage, res: ServerResponse): void {
    const h = req.headers;
    const forbidden = new ApiError(403, 'FORBIDDEN');
    if (h.host !== `${HOST}:${this.listeningPort}`) throw forbidden;
    if (h.origin !== undefined) throw forbidden;
    const site = h['sec-fetch-site'];
    if (site !== undefined && site !== 'none') throw forbidden;
    const method = req.method ?? 'GET';
    const pathname = new URL(req.url ?? '/', `http://${HOST}`).pathname;
    const parts = pathname.split('/').filter((p) => p !== '');
    // Only the exact path /health is exempt from the capability (D-SLC-07): not /health/ and not //health.
    if (method === 'GET' && pathname === '/health') return;
    const call = h[CALL_HEADER];
    if (!tokensEqual(typeof call === 'string' ? call : null, this.tokens.call)) throw forbidden;
    res.setHeader(REPLY_HEADER, this.tokens.reply);
    if (method === 'POST') {
      const want = parts[0] === 'v1' && parts[1] === 'links' ? (parts.length === 2 ? JSON_TYPE : parts.length === 4 && (parts[3] === 'send' || parts[3] === 'receive') ? OCTET_STREAM : null) : null;
      const given = (h['content-type'] ?? '').trim().toLowerCase();
      if (want !== null && given !== want) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', { expected: want });
    }
  }

  /** REQ-PAD-04: before every send and receive, the pad directory's lock must still name this manager. */
  private requireOwnLock(entry: LinkEntry): void {
    if (!entry.lost && entry.lock.holds()) return;
    if (!entry.lost) this.log(`pad lock for ${entry.linkId} no longer names this manager: the link is no longer served`);
    entry.lost = true;
    throw new ApiError(423, 'PAD_LOCKED', { link_id: entry.linkId });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      this.admit(req, res);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      sendJson(res, e.status, { error: e.errorCode, detail: e.detail });
      req.resume();
      return;
    }
    const { body, overflow } = await readBody(req);
    try {
      this.route(req, res, body, overflow);
    } catch (e) {
      if (e instanceof ApiError) {
        sendJson(res, e.status, { error: e.errorCode, detail: e.detail });
        return;
      }
      this.log(`internal error: ${e instanceof Error ? e.name : 'unknown'}`);
      sendJson(res, 500, { error: 'INTERNAL', detail: {} });
    }
  }

  private route(req: IncomingMessage, res: ServerResponse, body: Uint8Array, overflow: boolean): void {
    const url = new URL(req.url ?? '/', `http://${HOST}`);
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter((p) => p !== '');
    const only = (allowed: string): void => {
      if (method !== allowed) throw new ApiError(405, 'METHOD_NOT_ALLOWED');
    };

    if (url.pathname === '/health') {
      only('GET');
      sendJson(res, 200, { status: 'ok', party: this.party, api: API_VERSION });
      return;
    }
    if (parts[0] === 'v1' && parts[1] === 'links') {
      if (parts.length === 2) {
        if (method === 'GET') {
          sendJson(res, 200, { links: [...this.links.values()].map((l) => this.linkJson(l)) });
          return;
        }
        only('POST');
        if (overflow) throw new ApiError(400, 'INVALID_PAD', { reason: 'request body too large' });
        const { entry, existed } = this.registerFromBody(body);
        sendJson(res, existed ? 200 : 201, this.linkJson(entry));
        return;
      }
      if (parts.length === 4 && (parts[3] === 'send' || parts[3] === 'receive')) {
        only('POST');
        const id = safeDecode(parts[2] ?? '');
        const entry = this.links.get(id);
        if (entry === undefined) throw new ApiError(404, 'UNKNOWN_LINK', { link_id: id });
        this.requireOwnLock(entry);
        if (parts[3] === 'send') this.send(entry, url, body, overflow, res);
        else this.receive(entry, body, overflow, res);
        return;
      }
    }
    throw new ApiError(404, 'NOT_FOUND');
  }

  private registerFromBody(body: Uint8Array): { entry: LinkEntry; existed: boolean } {
    let padDir: unknown;
    try {
      padDir = (JSON.parse(Buffer.from(body).toString('utf8')) as { pad_dir?: unknown }).pad_dir;
    } catch {
      throw new ApiError(400, 'INVALID_PAD', { reason: 'request body is not valid JSON' });
    }
    if (typeof padDir !== 'string' || padDir === '') throw new ApiError(400, 'INVALID_PAD', { reason: 'pad_dir is missing' });
    const result = this.register(padDir, true);
    if (!result.existed) {
      const at = this.skipped.findIndex((d) => sameDir(d, result.entry.padDir));
      if (at >= 0) this.skipped.splice(at, 1);
      this.saveLinks();
    }
    return result;
  }

  private send(entry: LinkEntry, url: URL, body: Uint8Array, overflow: boolean, res: ServerResponse): void {
    const type = parseIntParam(url.searchParams.get('type'));
    const sealedParam = url.searchParams.get('sealed');
    if (type === null || type > 255) throw new ApiError(400, 'MALFORMED', { reason: 'type must be an integer 0 to 255' });
    if (type < 16) throw new ApiError(400, 'MALFORMED', { reason: 'types below 16 are reserved for the link layer' });
    if (sealedParam !== '0' && sealedParam !== '1') throw new ApiError(400, 'MALFORMED', { reason: 'sealed must be 0 or 1' });
    if (overflow || body.length > MAX_BODY_BYTES) throw new ApiError(413, 'BODY_TOO_LARGE', { max: MAX_BODY_BYTES });
    const result: SendResult = entry.engine.send(type, sealedParam === '1', body);
    if (!result.ok) throw this.failure(entry, result.code, SEND_STATUS, {});
    sendBytes(res, result.frame, { 'X-Chitpad-Counter': String(result.counter), 'X-Chitpad-Slices': String(result.slices) });
  }

  private receive(entry: LinkEntry, frame: Uint8Array, overflow: boolean, res: ServerResponse): void {
    if (overflow) throw new ApiError(400, 'MALFORMED', { reason: 'frame too large' });
    const head = peekHeader(frame);
    if (head.ok && head.header.linkId !== entry.linkId) {
      throw new ApiError(400, 'MALFORMED', { reason: 'frame link id differs from the link in the path' });
    }
    const result: ReceiveResult = entry.engine.receive(frame);
    if (!result.ok) {
      let detail: Record<string, unknown> = {};
      if (result.code === 'MALFORMED') detail = { reason: result.detail };
      else if (result.code === 'STALE_COUNTER') detail = { rx_next: result.rx_next, notice_frame: result.notice === null ? null : base64(result.notice) };
      else if (result.code === 'STALE_NOTICE') detail = { rx_next: result.rx_next };
      else if (result.code === 'CLONE_DETECTED') detail = { alarm_frame: result.alarm === null ? null : base64(result.alarm) };
      throw this.failure(entry, result.code, RECEIVE_STATUS, detail);
    }
    sendBytes(res, result.body, {
      'X-Chitpad-Type': String(result.type),
      'X-Chitpad-Counter': String(result.counter),
      'X-Chitpad-Sealed': result.sealed ? '1' : '0',
      'X-Chitpad-Gap': String(result.gap_slices),
    });
  }

  private failure(entry: LinkEntry, code: string, table: Record<string, number>, detail: Record<string, unknown>): ApiError {
    if (code === 'LINK_NOT_ACTIVE') {
      try {
        return new ApiError(423, code, { status: entry.storage.readState().status });
      } catch {
        return new ApiError(423, code, {});
      }
    }
    return new ApiError(table[code] ?? 500, code, detail);
  }
}

function sameDir(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function parseIntParam(v: string | null): number | null {
  return v !== null && /^[0-9]{1,3}$/.test(v) ? Number(v) : null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Buffers the body up to MAX_REQUEST_BYTES. Further bytes are discarded and reported as `overflow`. */
function readBody(req: IncomingMessage): Promise<{ body: Uint8Array; overflow: boolean }> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    req.on('data', (chunk: Buffer) => {
      if (overflow) return;
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        overflow = true;
        chunks.length = 0;
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => done({ body: overflow ? new Uint8Array(0) : new Uint8Array(Buffer.concat(chunks)), overflow }));
    req.on('error', fail);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

function sendBytes(res: ServerResponse, bytes: Uint8Array, headers: Record<string, string>): void {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length, ...headers });
  res.end(bytes);
}
