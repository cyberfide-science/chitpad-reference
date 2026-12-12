// Test support (not core): the pad manager HTTP API contract (pad-manager.md "API Contract") over a FakePad, so that the
// HTTP pad ports and both command lines can be tested before the real @chitpad/padmgr exists.
// Like the real one it publishes endpoint.json in a data directory, wants X-Chitpad-Call on every request and puts
// X-Chitpad-Reply on every answer to an admitted request (REQ-PAD-10).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryStorage } from '../../link/test/memory-storage.ts';
import { FETCH_BAD_PORTS } from '../../link/test/ports.ts';
import type { FakePad } from './support.ts';

async function bodyOf(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of req) chunks.push(chunk as Uint8Array);
  return new Uint8Array(Buffer.concat(chunks));
}

function describe(linkId: string, storage: MemoryStorage) {
  const meta = storage.readMeta();
  const state = storage.peekState();
  return {
    link_id: linkId,
    peer: meta.owner === 'a' ? meta.b : meta.a,
    owner: meta.owner,
    status: state.status,
    status_reason: state.status_reason,
    slices_per_half: meta.slicesPerHalf,
    tx_next: state.tx.next,
    rx_next: state.rx.next,
    tx_remaining: meta.slicesPerHalf - state.tx.next,
    rx_remaining: meta.slicesPerHalf - state.rx.next,
    rejects: state.rx.rejects,
    low: false,
    entropy_class: 'PLACEHOLDER_COMPUTATIONAL',
    warning: 'PLACEHOLDER ENTROPY: ...',
  };
}

/** `pad_dir` in POST /v1/links is taken to be the link id of a link the FakePad already holds. */
export interface FakePadmgr {
  /** The fake's data directory: what a caller is given (`--padmgr-dir`, `padmgr_dir`). */
  dir: string;
  /** Base URL of the current run. */
  url(): string;
  /** The current run's tokens. */
  tokens(): { call: string; reply: string };
  /** Number of HTTP requests received so far, refused ones included. */
  requests(): number;
  /** Number of requests refused for a missing or wrong call token. */
  refused(): number;
  /** How answers carry the reply token: as it should, not at all, or wrong. */
  mode: 'honest' | 'no-reply' | 'wrong-reply';
  /** Stops and starts again on another port with new tokens, rewriting endpoint.json. */
  restart(): Promise<void>;
  /** Stops serving and removes endpoint.json. */
  close(): Promise<void>;
}

export async function startFakePadmgr(pad: FakePad): Promise<FakePadmgr> {
  let requests = 0;
  let refusedCount = 0;
  const registered = new Set<string>();
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-fakemgr-'));
  const hex = (): string => randomBytes(16).toString('hex');
  let tokens = { call: hex(), reply: hex() };
  let server: Server | null = null;
  let port = 0;
  const handler = (req: IncomingMessage, res: import('node:http').ServerResponse): void => {
    requests++;
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.headers['x-chitpad-call'] !== tokens.call) {
        refusedCount++;
        for await (const chunk of req) void chunk;
        return json(403, { error: 'FORBIDDEN', detail: {} });
      }
      if (handle.mode === 'honest') res.setHeader('x-chitpad-reply', tokens.reply);
      else if (handle.mode === 'wrong-reply') res.setHeader('x-chitpad-reply', hex());
      const refuse = (f: { status: number; code: string; detail: unknown }) => json(f.status === 0 ? 503 : f.status, { error: f.code, detail: f.detail });
      const body = await bodyOf(req);
      if (req.method === 'GET' && url.pathname === '/v1/links') {
        return json(200, { links: [...pad.storages].map(([id, s]) => describe(id, s)) });
      }
      if (req.method === 'POST' && url.pathname === '/v1/links') {
        const id = (JSON.parse(new TextDecoder().decode(body)) as { pad_dir: string }).pad_dir;
        const storage = pad.storages.get(id);
        if (storage === undefined) return json(400, { error: 'INVALID_PAD', detail: {} });
        // Registering the same directory again returns the existing link with 200 (REQ-PAD-05, D-SLC-04 W8).
        const again = registered.has(id);
        registered.add(id);
        return json(again ? 200 : 201, describe(id, storage));
      }
      const match = /^\/v1\/links\/([^/]+)\/(send|receive)$/.exec(url.pathname);
      if (req.method === 'POST' && match !== null) {
        const linkId = decodeURIComponent(match[1] as string);
        if (match[2] === 'send') {
          const sent = await pad.send(linkId, Number(url.searchParams.get('type')), url.searchParams.get('sealed') === '1', body);
          if (!sent.ok) return refuse(sent);
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-chitpad-counter': String(sent.counter) });
          return res.end(sent.frame);
        }
        const received = await pad.receive(linkId, body);
        if (!received.ok) return refuse(received);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-chitpad-type': String(received.type),
          'x-chitpad-counter': String(received.counter),
          'x-chitpad-sealed': received.sealed ? '1' : '0',
          'x-chitpad-gap': String(received.gap),
        });
        return res.end(received.body);
      }
      return json(404, { error: 'NOT_FOUND', detail: {} });
    })();
  };
  const stop = (): Promise<void> =>
    new Promise<void>((done) => {
      const running = server;
      server = null;
      if (running === null) return done();
      running.closeAllConnections();
      running.close(() => done());
    });
  const startOnce = (): Promise<void> =>
    new Promise((resolve) => {
      const created = createServer(handler);
      server = created;
      created.listen(0, '127.0.0.1', () => {
        const address = created.address();
        port = typeof address === 'object' && address !== null ? address.port : 0;
        writeFileSync(
          join(dir, 'endpoint.json'),
          JSON.stringify({ format: 'chitpad-endpoint/1', party: 'w1', host: '127.0.0.1', port, call: tokens.call, reply: tokens.reply }),
          { mode: 0o600 }, // a caller treats an endpoint file with group or other bits as absent (D-SLC-07)
        );
        resolve();
      });
    });
  // The operating system may pick a port that fetch refuses: stop and bind again.
  const start = async (): Promise<void> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await startOnce();
      if (!FETCH_BAD_PORTS.has(port)) return;
      await stop();
    }
  };
  const handle: FakePadmgr = {
    dir,
    url: () => `http://127.0.0.1:${port}`,
    tokens: () => ({ ...tokens }),
    requests: () => requests,
    refused: () => refusedCount,
    mode: 'honest',
    async restart() {
      await stop();
      tokens = { call: hex(), reply: hex() };
      await start();
    },
    async close() {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  await start();
  return handle;
}
