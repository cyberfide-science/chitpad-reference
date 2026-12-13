// The client's view of its own pad manager (pad-manager.md "API Contract") and the transport to witnesses.
// The client reaches pads only through this port; it never sees a pad byte or a pad file name.
import { callPadmgr } from '@chitpad/local';

/** A refusal. `status` is the HTTP status answered, or 0 when the peer could not be reached. */
export interface PadFailure {
  ok: false;
  status: number;
  /** A code of REQ-PAD-05, or `PADMGR_UNAVAILABLE`. */
  code: string;
  /** `{rx_next, notice_frame}` for STALE_COUNTER, `{alarm_frame}` for CLONE_DETECTED (base64 or null); else free-form. */
  detail: unknown;
}

export interface PadReceived {
  ok: true;
  type: number;
  counter: number;
  sealed: boolean;
  gap: number;
  body: Uint8Array;
}

export interface PadSent {
  ok: true;
  frame: Uint8Array;
  counter: number;
}

export interface PadPort {
  send(linkId: string, type: number, sealed: boolean, body: Uint8Array): Promise<PadSent | PadFailure>;
  receive(linkId: string, frame: Uint8Array): Promise<PadReceived | PadFailure>;
}

/** The part of one entry of GET /v1/links the client uses. */
export interface LinkInfo {
  link_id: string;
  peer: string;
  status: string;
  /** Null when the link has unusable state (status INVALID_STATE). */
  tx_next: number | null;
  rx_next: number | null;
  entropy_class: string;
  [key: string]: unknown;
}

/** One HTTP POST of a frame to a witness. Rejects on a network error or timeout; an HTTP error status is a result. */
export interface Transport {
  post(url: string, frame: Uint8Array, timeoutMs: number): Promise<{ status: number; body: Uint8Array }>;
}

/** Removes every trailing slash in linear time (a regex for it is polynomial on a long run of slashes). */
export function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

export const fetchTransport: Transport = {
  async post(url, frame, timeoutMs) {
    const response = await fetch(`${stripTrailingSlashes(url)}/v1/frames`, {
      // A redirect is an error: its target is never contacted (REQ-WIT-09, D-SLC-19).
      redirect: 'error',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: frame,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
  },
};

const unavailable: PadFailure = { ok: false, status: 0, code: 'PADMGR_UNAVAILABLE', detail: {} };

async function failure(response: Response): Promise<PadFailure> {
  let code = 'PADMGR_UNAVAILABLE';
  let detail: unknown = {};
  try {
    const parsed = (await response.json()) as { error?: unknown; detail?: unknown };
    if (typeof parsed.error === 'string') code = parsed.error;
    detail = parsed.detail ?? {};
  } catch {
    // Not the documented JSON error: keep the generic code.
  }
  return { ok: false, status: response.status, code, detail };
}

export class HttpPadPort implements PadPort {
  private readonly padmgrDir: string;

  constructor(padmgrDir: string) {
    this.padmgrDir = padmgrDir;
  }

  /**
   * One request to the pad manager (REQ-PAD-10, D-SLC-07): the endpoint file is read afresh, a request with a body is
   * preceded by a proof of identity, and an answer without the reply token is no answer.
   */
  private call(method: 'GET' | 'POST', path: string, content?: { type: string; body: Uint8Array }): Promise<Response | null> {
    return callPadmgr(this.padmgrDir, method, path, content);
  }

  async send(linkId: string, type: number, sealed: boolean, body: Uint8Array): Promise<PadSent | PadFailure> {
    try {
      const path = `/v1/links/${encodeURIComponent(linkId)}/send?type=${type}&sealed=${sealed ? 1 : 0}`;
      const response = await this.call('POST', path, { type: 'application/octet-stream', body });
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
      const response = await this.call('POST', path, { type: 'application/octet-stream', body: frame });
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

  /** GET /v1/links. */
  async links(): Promise<{ ok: true; links: LinkInfo[] } | PadFailure> {
    try {
      const response = await this.call('GET', '/v1/links');
      if (response === null) return unavailable;
      if (!response.ok) return await failure(response);
      const parsed = (await response.json()) as { links?: LinkInfo[] };
      return Array.isArray(parsed.links) ? { ok: true, links: parsed.links } : unavailable;
    } catch {
      return unavailable;
    }
  }

  /** POST /v1/links: registers a pad directory in place. */
  async register(padDir: string): Promise<{ ok: true; link: LinkInfo } | PadFailure> {
    try {
      const response = await this.call('POST', '/v1/links', { type: 'application/json', body: new TextEncoder().encode(JSON.stringify({ pad_dir: padDir })) });
      if (response === null) return unavailable;
      if (!response.ok) return await failure(response);
      return { ok: true, link: (await response.json()) as LinkInfo };
    } catch {
      return unavailable;
    }
  }
}
