// The Node HTTP server around the portable handler (REQ-WIT-03). Binds 127.0.0.1 only; there is no option for another address.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { handle, jsonError, MAX_REQUEST_BYTES } from '../core/handler.ts';
import type { WitnessPorts } from '../core/ports.ts';
import { bindUnblocked } from '@chitpad/local';
import type { Lock } from '@chitpad/local';

export const HOST = '127.0.0.1';

/** Collects the body, giving up (null) as soon as it passes the limit, so no more than `limit` bytes are ever buffered. */
function collect(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    req.on('data', (chunk: Uint8Array) => {
      total += chunk.length;
      if (total > limit) {
        chunks.length = 0;
        resolve(null);
        // Keep reading so that the sender can finish and see the 413, but drop everything and hang up at twice the limit.
        if (total > 2 * limit) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const out = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

/** Whether the request announces a body (which no answer sent before it was read can have consumed). */
const announcesBody = (req: IncomingMessage): boolean => req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;

/** Reads and drops what the sender still sends, up to `budget` bytes, then hangs up. */
function discard(req: IncomingMessage, budget: number): void {
  let total = 0;
  req.on('data', (chunk: Uint8Array) => {
    total += chunk.length;
    if (total > budget) req.destroy();
  });
}

/**
 * Sends `response`. With `unread` (the request body has not been read to its end) the answer carries `Connection: close` and the
 * node hangs up once it is sent: a kept-alive connection with an unread body would be dropped mid-request anyway, and the sender
 * is told so (REQ-WIT-03, D-SLC-09).
 */
async function send(res: ServerResponse, response: Response, unread = false): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  if (unread) headers['connection'] = 'close';
  res.writeHead(response.status, headers);
  res.end(new Uint8Array(await response.arrayBuffer()));
}

export interface WitnessServerOptions {
  /** `witness.lock`. When given, it must still name this process before each frame is handled (REQ-WIT-11). */
  lock?: Lock;
}

/**
 * REQ-PAD-08: the checks every request passes before routing and before its body is used. Returns the refusal, or null.
 * `url` is the request target, parsed once (D-SLC-19); `port` is the port this server is bound to.
 */
function door(req: IncomingMessage, url: URL, port: number): Response | null {
  const h = req.headers;
  if (h.host !== `${HOST}:${port}`) return jsonError(403, 'FORBIDDEN');
  if (h.origin !== undefined) return jsonError(403, 'FORBIDDEN');
  const site = h['sec-fetch-site'];
  if (site !== undefined && site !== 'none') return jsonError(403, 'FORBIDDEN');
  if (req.method === 'POST' && url.pathname === '/v1/frames' && (h['content-type'] ?? '').trim().toLowerCase() !== 'application/octet-stream') {
    return jsonError(415, 'UNSUPPORTED_MEDIA_TYPE');
  }
  return null;
}

export function createWitnessServer(ports: WitnessPorts, options: WitnessServerOptions = {}): Server {
  // Once the lock has been seen to name another process, this node answers no further frame, even if the file is put back.
  let lockLost = false;
  const server: Server = createServer((req, res) => {
    void (async () => {
      // Whether the request announces a body that has not been read to its end; any answer sent while this holds closes the connection.
      let unread = announcesBody(req);
      try {
        // One parse of the request target (REQ-WIT-03, D-SLC-19): the door, the lock check, routing and the Request all use `url`.
        const target = req.url ?? '';
        if (!target.startsWith('/') || target.startsWith('//')) {
          await send(res, jsonError(404, 'NOT_FOUND'), unread);
          discard(req, MAX_REQUEST_BYTES);
          return;
        }
        const url = new URL(`http://${HOST}${target}`);
        const address = server.address();
        const refused = door(req, url, typeof address === 'object' && address !== null ? address.port : 0);
        if (refused !== null) {
          await send(res, refused, unread);
          discard(req, MAX_REQUEST_BYTES);
          return;
        }
        const method = req.method ?? 'GET';
        if (url.pathname === '/v1/frames' && options.lock !== undefined) {
          if (!lockLost && !options.lock.holds()) lockLost = true;
          if (lockLost) {
            await send(res, jsonError(503, 'WITNESS_LOCKED'), unread);
            discard(req, MAX_REQUEST_BYTES);
            return;
          }
        }
        let body: Uint8Array | null = new Uint8Array(0);
        if (method === 'POST') {
          const declared = Number(req.headers['content-length'] ?? 0);
          body = declared > MAX_REQUEST_BYTES ? null : await collect(req, MAX_REQUEST_BYTES);
          if (body !== null) unread = false;
        }
        if (body === null) {
          await send(res, jsonError(413, 'BODY_TOO_LARGE'), true);
          discard(req, MAX_REQUEST_BYTES);
          return;
        }
        const init: RequestInit = { method };
        if (method === 'POST') init.body = body;
        await send(res, await handle(new Request(url, init), ports), unread);
        if (unread) discard(req, MAX_REQUEST_BYTES);
      } catch {
        if (!res.headersSent) {
          await send(res, jsonError(500, 'INTERNAL'), unread);
          if (unread) discard(req, MAX_REQUEST_BYTES);
        }
        else res.end();
      }
    })();
  });
  return server;
}

/**
 * Resolves with the bound port once listening. Never a port that fetch refuses (REQ-PAD-04, D-SLC-08): with port 0 a bind
 * that lands on one is undone and repeated. `portForBind` is a test seam (the port to bind on the given attempt).
 */
export function listen(server: Server, port: number, portForBind?: (requested: number, attempt: number) => number): Promise<number> {
  let attempt = 0;
  const bind = (requested: number): Promise<number> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(portForBind?.(requested, attempt++) ?? requested, HOST, () => {
        server.off('error', reject);
        const address = server.address();
        resolve(typeof address === 'object' && address !== null ? address.port : port);
      });
    });
  const release = (): Promise<void> => new Promise((done) => server.close(() => done()));
  return bindUnblocked(port, bind, release);
}
