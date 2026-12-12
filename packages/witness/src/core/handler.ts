// The witness logic (REQ-WIT-03): handle(request, ports) -> Response. Web-standard APIs only; all I/O is behind ports.
import { MAX_AUTH_BYTES, peekHeader } from '@chitpad/link';
import { decodeMessage, encodeMessage, sameBytes } from '@chitpad/link';
import type { AnyMessage, Message, MessageName } from '@chitpad/link';
import type { PadFailure, WitnessPorts } from './ports.ts';
import {
  actKey,
  conflictsKey,
  decodeRecord,
  decodeSession,
  encodeRecord,
  encodeSession,
  nextRxSeq,
  readCount,
  sessionKey,
  writeCount,
} from './records.ts';

/** Largest request body the witness will buffer (REQ-WIT-03 step 1). */
export const MAX_REQUEST_BYTES = MAX_AUTH_BYTES + 16;

const OCTET = 'application/octet-stream';

export function jsonError(status: number, code: string, detail: unknown = {}): Response {
  return new Response(JSON.stringify({ error: code, detail }), { status, headers: { 'content-type': 'application/json' } });
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

/** Per-ports queue: the handler does one frame at a time, so a read-then-write on a record cannot interleave. */
const tails = new WeakMap<object, Promise<unknown>>();

function serialised<T>(key: object, work: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(work, work);
  tails.set(key, run.catch(() => undefined));
  return run;
}

/** Reads the body, refusing with null as soon as it exceeds `limit` (nothing more is buffered). */
async function readLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) return null;
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Maps a pad manager refusal on receive to the witness API contract. A fork with an alarm frame is answered 200. */
function receiveFailure(f: PadFailure): Response {
  switch (f.code) {
    case 'MALFORMED':
    case 'WRONG_DIRECTION':
    case 'OUT_OF_RANGE':
      return jsonError(400, f.code);
    case 'BAD_TAG':
      return jsonError(401, 'BAD_TAG');
    case 'STALE_COUNTER': {
      // REQ-LNK-15: a stale frame is answered with the authenticated notice, which is the reply; the pad port hands it over as detail.
      const notice = (f.detail as { notice_frame?: unknown } | null)?.notice_frame;
      if (typeof notice === 'string') return new Response(fromBase64(notice), { status: 200, headers: { 'content-type': OCTET } });
      return jsonError(409, 'STALE_COUNTER', f.detail);
    }
    case 'STALE_NOTICE':
    case 'NOTICE_REFUSED':
      return jsonError(409, f.code);
    case 'BODY_TOO_LARGE':
      return jsonError(413, 'BODY_TOO_LARGE');
    case 'CLONE_DETECTED': {
      const alarm = (f.detail as { alarm_frame?: unknown } | null)?.alarm_frame;
      if (typeof alarm === 'string') return new Response(fromBase64(alarm), { status: 200, headers: { 'content-type': OCTET } });
      return jsonError(423, 'LINK_NOT_ACTIVE', { status: 'SUSPECT_CLONE' });
    }
    case 'LINK_NOT_ACTIVE':
    case 'ERASED_SLICE':
    case 'PEER_ALARM':
      return jsonError(423, 'LINK_NOT_ACTIVE');
    default:
      return jsonError(503, 'PADMGR_UNAVAILABLE');
  }
}

function sendFailure(f: PadFailure): Response {
  switch (f.code) {
    case 'PAD_EXHAUSTED':
      return jsonError(507, 'PAD_EXHAUSTED');
    case 'LINK_NOT_ACTIVE':
    case 'ERASED_SLICE':
      return jsonError(423, 'LINK_NOT_ACTIVE');
    default:
      return jsonError(503, 'PADMGR_UNAVAILABLE');
  }
}

function reply<N extends MessageName>(name: N, meta: Message<N>['meta'], doc: Uint8Array = new Uint8Array(0)): AnyMessage {
  return { name, meta, doc } as AnyMessage;
}

type Reply = AnyMessage;

async function onHello(ports: WitnessPorts, m: Message<'HELLO'>): Promise<Reply> {
  return reply('HELLO_ACK', { n: m.meta.n, witness: ports.witness });
}

async function onAssent(ports: WitnessPorts, sender: string, linkId: string, counter: number, m: Message<'ASSENT'>): Promise<Reply> {
  const { act_id, signer, counterparty } = m.meta;
  const refuse = (reason: string): Reply =>
    reply('ASSENT_ACK', { act_id, witness: ports.witness, status: 'REJECTED', reason, rx_seq: null });
  if (signer !== sender) return refuse('NOT_SENDER');
  if (!act_id.startsWith(`${signer}:`)) return refuse('BAD_ACT_ID');
  if (counterparty === signer) return refuse('SELF_COUNTERPARTY');
  if ((await ports.enrollment.linkOf(counterparty)) === null) return refuse('UNKNOWN_COUNTERPARTY');

  const existing = await ports.records.get(actKey(act_id));
  if (existing === null) {
    const rx_seq = await nextRxSeq(ports.records);
    await ports.records.put(
      actKey(act_id),
      encodeRecord({ signer, counterparty, rx_seq, link_id: linkId, counter, recorded_at: ports.now(), doc: m.doc }),
    );
    return reply('ASSENT_ACK', { act_id, witness: ports.witness, status: 'RECORDED', reason: null, rx_seq });
  }
  const record = decodeRecord(existing);
  if (record.counterparty === counterparty && sameBytes(record.doc, m.doc)) {
    return reply('ASSENT_ACK', { act_id, witness: ports.witness, status: 'DUPLICATE', reason: null, rx_seq: record.rx_seq });
  }
  await writeCount(ports.records, conflictsKey(act_id), (await readCount(ports.records, conflictsKey(act_id))) + 1);
  return reply('ASSENT_ACK', { act_id, witness: ports.witness, status: 'CONFLICT', reason: null, rx_seq: record.rx_seq });
}

async function onAttestReq(ports: WitnessPorts, sender: string, m: Message<'ATTEST_REQ'>): Promise<Reply> {
  const { act_id, signer, n } = m.meta;
  const stored = await ports.records.get(actKey(act_id));
  const record = stored === null ? null : decodeRecord(stored);
  if (record === null || record.signer !== signer || (sender !== record.signer && sender !== record.counterparty)) {
    // The same answer whether the act does not exist or the requester is not a party: nothing leaks to outsiders.
    return reply('ATTESTATION', {
      act_id,
      signer,
      counterparty: sender,
      witness: ports.witness,
      status: 'NO_RECORD',
      rx_seq: null,
      conflicts: 0,
      n,
    });
  }
  return reply(
    'ATTESTATION',
    {
      act_id,
      signer,
      counterparty: record.counterparty,
      witness: ports.witness,
      status: 'RECORDED',
      rx_seq: record.rx_seq,
      conflicts: await readCount(ports.records, conflictsKey(act_id)),
      n,
    },
    record.doc,
  );
}

async function onAuthOpen(ports: WitnessPorts, sender: string, linkId: string, m: Message<'AUTH_OPEN'>): Promise<Reply> {
  const { session, prover } = m.meta;
  const answer = (status: 'OPENED' | 'REJECTED', reason: string | null): Reply =>
    reply('OPEN_ACK', { session, prover, witness: ports.witness, status, reason });
  if (!session.startsWith(`${sender}:`)) return answer('REJECTED', 'BAD_SESSION');
  if ((await ports.enrollment.linkOf(prover)) === null) return answer('REJECTED', 'UNKNOWN_PROVER');
  const key = sessionKey(linkId, session);
  const stored = await ports.records.get(key);
  if (stored === null) {
    await ports.records.put(key, encodeSession({ state: 'OPEN', prover }));
    return answer('OPENED', null);
  }
  const record = decodeSession(stored);
  // The client's retry: the same opening again changes nothing.
  if (record.state === 'OPEN' && record.prover === prover) return answer('OPENED', null);
  return answer('REJECTED', 'SESSION_EXISTS');
}

async function onAuthAssert(ports: WitnessPorts, sender: string, linkId: string, m: Message<'AUTH_ASSERT'>): Promise<Reply> {
  const { session, prover, verifier, n } = m.meta;
  const refuse = (reason: string): Reply => reply('AUTH_ACK', { session, witness: ports.witness, status: 'REJECTED', reason, n });
  if (prover !== sender) return refuse('NOT_SENDER');
  if (!session.startsWith(`${verifier}:`)) return refuse('BAD_SESSION');
  const verifierLink = await ports.enrollment.linkOf(verifier);
  if (verifierLink === null) return refuse('UNKNOWN_VERIFIER');
  const key = sessionKey(verifierLink, session);
  const stored = await ports.records.get(key);
  const record = stored === null ? null : decodeSession(stored);
  // A session the verifier has not opened with this witness is refused: nothing is written (REQ-WIT-05).
  if (record === null || record.prover !== sender) return refuse('NOT_OPEN');
  if (record.state === 'OPEN') {
    await ports.records.put(key, encodeSession({ state: 'ASSERTED', prover: sender, prover_link: linkId }));
  } else if (record.state !== 'ASSERTED' || record.prover_link !== linkId) {
    return refuse('NOT_OPEN');
  }
  return reply('AUTH_ACK', { session, witness: ports.witness, status: 'RECORDED', reason: null, n });
}

async function onVouchReq(ports: WitnessPorts, sender: string, linkId: string, m: Message<'VOUCH_REQ'>): Promise<Reply> {
  const { session, prover, n } = m.meta;
  const answer = (asserted: boolean): Reply =>
    reply('VOUCH', { session, prover, verifier: sender, witness: ports.witness, status: asserted ? 'ASSERTED' : 'NO_ASSERTION', n });
  const key = sessionKey(linkId, session);
  const stored = await ports.records.get(key);
  const record = stored === null ? null : decodeSession(stored);
  if (record === null || record.state === 'OPEN' || record.prover !== prover) return answer(false);
  if ((await ports.enrollment.linkOf(prover)) !== record.prover_link) return answer(false);
  if (record.state === 'ASSERTED') {
    // Consumed by this run's n, before the answer goes out; a lost reply is retried under the same n.
    await ports.records.put(key, encodeSession({ ...record, state: 'VOUCHED', n }));
    return answer(true);
  }
  return answer(record.n === n);
}

function rejected(ports: WitnessPorts, reason: 'BAD_BODY' | 'UNKNOWN_TYPE'): Reply {
  return reply('REJECTED', { witness: ports.witness, reason });
}

async function onFrame(request: Request, ports: WitnessPorts): Promise<Response> {
  const bytes = await readLimited(request, MAX_REQUEST_BYTES);
  if (bytes === null) return jsonError(413, 'BODY_TOO_LARGE');
  return serialised(ports, () => processFrame(bytes, ports));
}

async function processFrame(frame: Uint8Array, ports: WitnessPorts): Promise<Response> {
  const peeked = peekHeader(frame);
  if (!peeked.ok) return jsonError(400, 'MALFORMED', { detail: peeked.detail });
  const linkId = peeked.header.linkId;
  const sender = await ports.enrollment.personOf(linkId);
  if (sender === null) return jsonError(404, 'UNKNOWN_LINK');

  const received = await ports.pad.receive(linkId, frame);
  if (!received.ok) return receiveFailure(received);
  if (received.gap > 0) ports.log(JSON.stringify({ event: 'gap', link_id: linkId, slices: received.gap }));

  const decoded = decodeMessage(received.type, received.body);
  let answer: Reply;
  if (!decoded.ok) {
    answer = rejected(ports, decoded.reason);
  } else {
    const m = decoded.message;
    switch (m.name) {
      case 'HELLO':
        answer = await onHello(ports, m);
        break;
      case 'ASSENT':
        answer = await onAssent(ports, sender, linkId, received.counter, m);
        break;
      case 'ATTEST_REQ':
        answer = await onAttestReq(ports, sender, m);
        break;
      case 'AUTH_ASSERT':
        answer = await onAuthAssert(ports, sender, linkId, m);
        break;
      case 'VOUCH_REQ':
        answer = await onVouchReq(ports, sender, linkId, m);
        break;
      case 'AUTH_OPEN':
        answer = await onAuthOpen(ports, sender, linkId, m);
        break;
      default:
        // A message type that only a witness sends.
        answer = rejected(ports, 'UNKNOWN_TYPE');
    }
  }
  // Any new record is durable by now (the handlers await their puts), so the answer may go out.
  const { type, body } = encodeMessage(answer);
  const sent = await ports.pad.send(linkId, type, false, body);
  if (!sent.ok) return sendFailure(sent);
  return new Response(sent.frame, { status: 200, headers: { 'content-type': OCTET } });
}

/** POST /v1/frames and GET /health (REQ-WIT-03). Never throws: a fault in a port is a 500. */
export async function handle(request: Request, ports: WitnessPorts): Promise<Response> {
  try {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') {
      if (request.method !== 'GET') return jsonError(405, 'METHOD_NOT_ALLOWED');
      return json(200, { status: 'ok', witness: ports.witness });
    }
    if (pathname === '/v1/frames') {
      if (request.method !== 'POST') return jsonError(405, 'METHOD_NOT_ALLOWED');
      return await onFrame(request, ports);
    }
    return jsonError(404, 'NOT_FOUND');
  } catch (error) {
    ports.log(JSON.stringify({ event: 'error', name: error instanceof Error ? error.name : 'unknown' }));
    return jsonError(500, 'INTERNAL');
  }
}
