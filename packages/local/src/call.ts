// One request to the pad manager, as every caller makes it (REQ-PAD-10, D-SLC-07).
//
// The endpoint file is read afresh. A request that carries a body is preceded by an authenticated `GET /v1/links` to the
// same port: the body goes only to a process that has just shown the reply token, so a process that took over the port of
// a pad manager that died never receives one. An answer without the reply token is no answer, and its body is never read.
import { CALL_HEADER, readEndpoint, REPLY_HEADER, tokensEqual } from './endpoint.ts';

export interface PadmgrContent {
  /** The Content-Type of the request. */
  type: string;
  body: Uint8Array;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/**
 * Makes one request to the pad manager whose data directory is `dataDir`. Resolves with the response when it carries the
 * reply token, and with null for anything else: no or invalid endpoint file, no connection, no or wrong reply token.
 */
export async function callPadmgr(dataDir: string, method: 'GET' | 'POST', path: string, content?: PadmgrContent): Promise<Response | null> {
  const endpoint = readEndpoint(dataDir);
  if (endpoint === null) return null;
  const base = `http://${endpoint.host}:${endpoint.port}`;

  const once = async (verb: string, to: string, withBody?: PadmgrContent): Promise<Response | null> => {
    const headers: Record<string, string> = { [CALL_HEADER]: endpoint.call };
    const init: RequestInit = { method: verb, headers, redirect: 'error' };
    if (withBody !== undefined) {
      headers['content-type'] = withBody.type;
      init.body = withBody.body as Uint8Array<ArrayBuffer>;
    }
    let response: Response;
    try {
      response = await fetch(`${base}${to}`, init);
    } catch {
      return null;
    }
    if (!tokensEqual(response.headers.get(REPLY_HEADER), endpoint.reply)) {
      await discard(response);
      return null;
    }
    return response;
  };

  if (content !== undefined) {
    const proof = await once('GET', '/v1/links');
    if (proof === null) return null;
    await discard(proof);
  }
  return once(method, path, content);
}
