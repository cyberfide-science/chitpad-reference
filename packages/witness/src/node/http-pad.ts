// The pad port over HTTP to the pad manager (pad-manager.md "API Contract", REQ-PAD-10). Node adapter: uses global fetch.
//
// The port is given the pad manager's data directory, not a URL. For every request it reads `endpoint.json` afresh,
// calls that port with the call token, and uses the answer only if it carries the reply token. Anything else, including a
// missing or invalid endpoint file, is `PADMGR_UNAVAILABLE`, and a body without the reply token is never read.
import { resolve } from 'node:path';
import { callPadmgr } from '@chitpad/local';
import type { PadmgrContent } from '@chitpad/local';
import type { PadFailure, PadPort, PadReceived, PadSent } from '../core/ports.ts';

const unavailable: PadFailure = { ok: false, status: 0, code: 'PADMGR_UNAVAILABLE', detail: {} };

async function failure(response: Response): Promise<PadFailure> {
  let code = 'PADMGR_UNAVAILABLE';
  let detail: unknown = {};
  try {
    const parsed = (await response.json()) as { error?: unknown; detail?: unknown };
    if (typeof parsed.error === 'string') code = parsed.error;
    detail = parsed.detail ?? {};
  } catch {
    // A body that is not the documented JSON error keeps the generic code.
  }
  return { ok: false, status: response.status, code, detail };
}

export class HttpPadPort implements PadPort {
  private readonly padmgrDir: string;

  /** `padmgrDir` is resolved to an absolute path once, here (D-SLC-07). */
  constructor(padmgrDir: string) {
    this.padmgrDir = resolve(padmgrDir);
  }

  /**
   * One request to the pad manager (REQ-PAD-10, D-SLC-07): the endpoint file is read afresh, a request with a body is
   * preceded by a proof of identity, and an answer without the reply token is no answer.
   */
  private call(path: string, content: PadmgrContent, method: 'POST' = 'POST'): Promise<Response | null> {
    return callPadmgr(this.padmgrDir, method, path, content);
  }

  async send(linkId: string, type: number, sealed: boolean, body: Uint8Array): Promise<PadSent | PadFailure> {
    try {
      const path = `/v1/links/${encodeURIComponent(linkId)}/send?type=${type}&sealed=${sealed ? 1 : 0}`;
      const response = await this.call(path, { type: 'application/octet-stream', body });
      if (response === null) return unavailable;
      if (!response.ok) return await failure(response);
      return {
        ok: true,
        frame: new Uint8Array(await response.arrayBuffer()),
        counter: Number(response.headers.get('x-chitpad-counter') ?? 0),
      };
    } catch {
      return unavailable;
    }
  }

  async receive(linkId: string, frame: Uint8Array): Promise<PadReceived | PadFailure> {
    try {
      const path = `/v1/links/${encodeURIComponent(linkId)}/receive`;
      const response = await this.call(path, { type: 'application/octet-stream', body: frame });
      if (response === null) return unavailable;
      if (!response.ok) return await failure(response);
      return {
        ok: true,
        type: Number(response.headers.get('x-chitpad-type') ?? -1),
        counter: Number(response.headers.get('x-chitpad-counter') ?? 0),
        sealed: response.headers.get('x-chitpad-sealed') === '1',
        gap: Number(response.headers.get('x-chitpad-gap') ?? 0),
        body: new Uint8Array(await response.arrayBuffer()),
      };
    } catch {
      return unavailable;
    }
  }

  /** POST /v1/links: registers a pad directory in place. Returns the link id and the peer's id. */
  async register(padDir: string): Promise<{ ok: true; linkId: string; peer: string } | PadFailure> {
    try {
      const response = await this.call('/v1/links', {
        type: 'application/json',
        body: new TextEncoder().encode(JSON.stringify({ pad_dir: padDir })),
      });
      if (response === null) return unavailable;
      if (!response.ok) return await failure(response);
      const link = (await response.json()) as { link_id?: unknown; peer?: unknown };
      if (typeof link.link_id !== 'string' || typeof link.peer !== 'string') return unavailable;
      return { ok: true, linkId: link.link_id, peer: link.peer };
    } catch {
      return unavailable;
    }
  }
}
