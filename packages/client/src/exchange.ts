// The client request policy (REQ-WIT-09), for one witness and one request.
//
// Ask the pad manager for the request frame, post it with a timeout, hand the response body to the pad manager.
// At most one retry, with a new frame, and only after a timeout, a network error, HTTP 409 STALE_COUNTER, HTTP 5xx, or a
// 200 answer that the pad manager reports as a harmless stale notice (STALE_NOTICE). A notice or alarm frame that the pad
// manager hands back is posted to the witness once and its answer ignored (REQ-LNK-15).
import { decodeMessage, encodeMessage } from '@chitpad/link';
import type { AnyMessage } from '@chitpad/link';
import type { PadPort, Transport } from './pad-port.ts';

export const REQUEST_TIMEOUT_MS = 5000;

export interface Peer {
  id: string;
  url: string;
  linkId: string;
}

export type Exchange =
  | { kind: 'answer'; message: AnyMessage }
  /** `hint` is a code for the operator, not evidence. `suspectClone` is set when the pad manager reported a fork. */
  | { kind: 'unreachable'; hint: string; suspectClone: boolean };

export interface ExchangeDeps {
  pad: PadPort;
  transport: Transport;
  timeoutMs?: number;
}

const unreachable = (hint: string, suspectClone = false): Exchange => ({ kind: 'unreachable', hint, suspectClone });

/** The `error` code of an unauthenticated JSON error body, or null. */
function errorCode(body: Uint8Array): string | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : null;
  } catch {
    return null;
  }
}

/** The frame a pad manager refusal carries under `key` (base64), or null. */
function frameIn(detail: unknown, key: 'alarm_frame' | 'notice_frame'): Uint8Array | null {
  const text = typeof detail === 'object' && detail !== null ? (detail as Record<string, unknown>)[key] : null;
  if (typeof text !== 'string') return null;
  try {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Posts a frame the pad manager asked to have delivered. The answer is ignored, whatever it is. */
async function deliver(deps: ExchangeDeps, peer: Peer, frame: Uint8Array, timeoutMs: number): Promise<void> {
  try {
    await deps.transport.post(peer.url, frame, timeoutMs);
  } catch {
    // Nothing depends on this delivery.
  }
}

export async function exchange(deps: ExchangeDeps, peer: Peer, request: AnyMessage): Promise<Exchange> {
  const { type, body } = encodeMessage(request);
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let hint = 'NO_RESPONSE';
  for (let attempt = 0; attempt < 2; attempt++) {
    const sent = await deps.pad.send(peer.linkId, type, false, body);
    if (!sent.ok) return unreachable(sent.code);

    let retryable = false;
    try {
      const response = await deps.transport.post(peer.url, sent.frame, timeoutMs);
      if (response.status === 200) {
        const received = await deps.pad.receive(peer.linkId, response.body);
        if (!received.ok) {
          const fork = received.code === 'PEER_ALARM' || received.code === 'CLONE_DETECTED';
          if (received.code === 'CLONE_DETECTED') {
            const alarm = frameIn(received.detail, 'alarm_frame');
            if (alarm !== null) await deliver(deps, peer, alarm, timeoutMs);
          } else if (received.code === 'STALE_COUNTER') {
            const notice = frameIn(received.detail, 'notice_frame');
            if (notice !== null) await deliver(deps, peer, notice, timeoutMs);
          } else if (received.code === 'STALE_NOTICE' && attempt === 0) {
            // A notice that proves nothing: the one retry is allowed, with a new frame.
            hint = received.code;
            continue;
          }
          return unreachable(received.code, fork);
        }
        const decoded = decodeMessage(received.type, received.body);
        return decoded.ok ? { kind: 'answer', message: decoded.message } : unreachable(decoded.reason);
      }
      // An unauthenticated error: a hint, never evidence.
      const code = errorCode(response.body);
      hint = code ?? `HTTP_${response.status}`;
      retryable = (response.status === 409 && code === 'STALE_COUNTER') || response.status >= 500;
    } catch {
      hint = 'NO_RESPONSE';
      retryable = true;
    }
    if (!retryable) break;
  }
  return unreachable(hint);
}
