// The scripted dishonest witness of REQ-DRL-01 and its relatives. It is a separate test program, not a switch in the
// witness node: it holds a witness's real pads through a real pad manager (so every frame it accepts or sends is
// really authenticated and really spends a slice) and misbehaves on script. No fault switch exists in core code.
//
//   node byzantine-witness.ts --id w3 --port 0 --padmgr-dir <dir> --mode <mode> [--act <act id>] [--doc <file>]
//
// Modes:
//   alter             honest, except that every document it returns in an ATTESTATION has its first byte changed
//   deny              honest, except that it answers every ATTEST_REQ with NO_RECORD
//   invent            honest, except that it answers ATTEST_REQ for --act with RECORDED and the document in --doc
//   silent            accepts every frame (spends the receive slice) and never answers
//   drop-first-reply  honest, except that the reply to the first ASSENT is generated (a slice is spent) and never delivered
//   bad-tag           answers every request with an untagged 401 BAD_TAG and never touches its pad manager
//   vouch-invent      honest, except that it answers every VOUCH_REQ ASSERTED, echoing the session asked (REQ-DRL-11, 12)
//   vouch-deny        honest, except that it answers every VOUCH_REQ NO_ASSERTION (AUTH_ASSERT is answered RECORDED)
//   vouch-stale       honest, except that it answers every VOUCH_REQ ASSERTED for the first session it ever stored an
//                     assertion for, naming that session and not the one asked
//   open-refuse       honest, except that it answers every AUTH_OPEN REJECTED with reason SESSION_EXISTS and records nothing (REQ-DRL-15)
//   replay-first      honest, except that it keeps the meta (and document) of the first answer it builds for each answer type, and
//                     gives every later request of that type that same meta in a new frame, with its old n (REQ-DRL-16). Its
//                     records are kept honestly. This is what a network adversary achieves by keeping back a first answer.
//
// In every mode AUTH_OPEN, AUTH_ASSERT and VOUCH_REQ are answered as REQ-WIT-05 says (sessions are kept in memory) unless the mode says
// otherwise, and every answer that has an `n` carries the request's `n` (REQ-WIT-12), with these narrowings: it refuses NOT_SENDER and
// BAD_SESSION but does not refuse UNKNOWN_VERIFIER or UNKNOWN_PROVER, because it holds no enrollment table (every drill world enrolls
// both people with every witness, so the refusal never applies to a drill), and it does not compare the prover's link on a vouch.
//
// Prints the same ready line as the witness node: {"listening":{"host":"127.0.0.1","port":n},"party":"<id>"}.
import { readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { decodeMessage, encodeMessage, peekHeader } from '@chitpad/link';
import type { AnyMessage } from '@chitpad/link';
import { HttpPadPort } from '../../packages/witness/src/node/http-pad.ts';

export type ByzMode = 'alter' | 'deny' | 'invent' | 'silent' | 'drop-first-reply' | 'bad-tag' | 'vouch-invent' | 'vouch-deny' | 'vouch-stale' | 'open-refuse' | 'replay-first';
export const BYZ_MODES: readonly string[] = [
  'alter',
  'deny',
  'invent',
  'silent',
  'drop-first-reply',
  'bad-tag',
  'vouch-invent',
  'vouch-deny',
  'vouch-stale',
  'open-refuse',
  'replay-first',
];

interface Held {
  signer: string;
  counterparty: string;
  doc: Uint8Array;
  rxSeq: number;
}

function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((done, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => done(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

function jsonReply(res: ServerResponse, status: number, error: string, detail: unknown = {}): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error, detail }));
}

/** The status the real witness answers for a pad manager refusal (REQ-WIT-03), so that clients see the same hints. */
function statusFor(code: string): number {
  switch (code) {
    case 'MALFORMED':
    case 'WRONG_DIRECTION':
    case 'OUT_OF_RANGE':
      return 400;
    case 'BAD_TAG':
      return 401;
    case 'STALE_COUNTER':
      return 409;
    case 'PAD_EXHAUSTED':
      return 507;
    case 'LINK_NOT_ACTIVE':
    case 'PEER_ALARM':
    case 'ERASED_SLICE':
    case 'CLONE_DETECTED':
      return 423;
    default:
      return 503;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      id: { type: 'string' },
      port: { type: 'string' },
      'padmgr-dir': { type: 'string' },
      mode: { type: 'string' },
      act: { type: 'string' },
      doc: { type: 'string' },
    },
    strict: true,
  });
  const id = values.id;
  const mode = values.mode;
  if (id === undefined || values['padmgr-dir'] === undefined || mode === undefined || !BYZ_MODES.includes(mode)) {
    process.stderr.write('byzantine-witness: --id, --padmgr-dir and a known --mode are required\n');
    process.exit(2);
  }
  const pad = new HttpPadPort(values['padmgr-dir']);
  const inventAct = values.act;
  const inventDoc = values.doc === undefined ? new Uint8Array(0) : new Uint8Array(readFileSync(values.doc));
  const records = new Map<string, Held>();
  // Assertions kept in memory, in the order they were stored: key `prover|session`, value the verifier (REQ-WIT-05).
  const assertions = new Map<string, { prover: string; session: string; verifier: string }>();
  // Sessions the verifier opened with this witness: key `verifier|session` (REQ-WIT-05, D-SLC-19).
  const sessions = new Map<string, { state: 'OPEN' | 'ASSERTED' | 'VOUCHED'; prover: string; n: number | null }>();
  // replay-first: the meta and document of the first answer built for each answer type.
  const firstAnswers = new Map<string, { meta: unknown; doc: Uint8Array }>();
  let rxSeq = 0;
  let firstAssentSeen = false;
  const sockets = new Set<import('node:net').Socket>();

  const handleFrame = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const frame = await readBody(req);
    if (mode === 'bad-tag') return jsonReply(res, 401, 'BAD_TAG');
    // The link id is the frame's own: `<person>.<witness>.<epoch>`.
    const peeked = peekHeader(frame);
    if (!peeked.ok) return jsonReply(res, 400, 'MALFORMED');
    const linkId = peeked.header.linkId;
    const received = await pad.receive(linkId, frame);
    if (!received.ok) {
      if (received.code === 'STALE_COUNTER') {
        // REQ-LNK-15: a stale frame is answered with the pad manager's stale notice, as the real witness does.
        const notice = (received.detail as { notice_frame?: string | null } | null)?.notice_frame;
        if (typeof notice === 'string') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(fromBase64(notice));
          return;
        }
      }
      if (received.code === 'STALE_NOTICE' || received.code === 'NOTICE_REFUSED') return jsonReply(res, 409, received.code);
      if (received.code === 'CLONE_DETECTED') {
        const alarm = (received.detail as { alarm_frame?: string | null }).alarm_frame;
        if (typeof alarm === 'string') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(fromBase64(alarm));
          return;
        }
      }
      return jsonReply(res, received.status === 0 ? 503 : statusFor(received.code), received.code === 'CLONE_DETECTED' ? 'LINK_NOT_ACTIVE' : received.code, received.detail);
    }
    if (mode === 'silent') return; // accepted, never answered: the connection stays open until the client gives up

    const person = linkId.split('.')[0] as string;
    const decoded = decodeMessage(received.type, received.body);
    let reply: AnyMessage;
    if (!decoded.ok) {
      reply = { name: 'REJECTED', meta: { witness: id, reason: decoded.reason }, doc: new Uint8Array(0) };
    } else {
      const m = decoded.message;
      switch (m.name) {
        case 'HELLO':
          reply = { name: 'HELLO_ACK', meta: { n: m.meta.n, witness: id }, doc: new Uint8Array(0) };
          break;
        case 'AUTH_OPEN': {
          const { session, prover } = m.meta;
          const ack = (status: 'OPENED' | 'REJECTED', reason: string | null): AnyMessage => ({
            name: 'OPEN_ACK',
            meta: { session, prover, witness: id, status, reason },
            doc: new Uint8Array(0),
          });
          const key = `${person}|${session}`;
          const held = sessions.get(key);
          if (mode === 'open-refuse') reply = ack('REJECTED', 'SESSION_EXISTS');
          else if (!session.startsWith(`${person}:`)) reply = ack('REJECTED', 'BAD_SESSION');
          else if (held === undefined) {
            sessions.set(key, { state: 'OPEN', prover, n: null });
            reply = ack('OPENED', null);
          } else reply = held.state === 'OPEN' && held.prover === prover ? ack('OPENED', null) : ack('REJECTED', 'SESSION_EXISTS');
          break;
        }
        case 'ASSENT': {
          const held = records.get(m.meta.act_id);
          if (held === undefined) {
            rxSeq += 1;
            records.set(m.meta.act_id, { signer: m.meta.signer, counterparty: m.meta.counterparty, doc: m.doc, rxSeq });
          }
          const seq = held?.rxSeq ?? rxSeq;
          reply = {
            name: 'ASSENT_ACK',
            meta: { act_id: m.meta.act_id, witness: id, status: held === undefined ? 'RECORDED' : 'DUPLICATE', reason: null, rx_seq: seq },
            doc: new Uint8Array(0),
          };
          if (mode === 'drop-first-reply' && !firstAssentSeen) {
            firstAssentSeen = true;
            const encoded = encodeMessage(reply);
            await pad.send(linkId, encoded.type, false, encoded.body); // the slice is spent, the frame is thrown away
            req.socket.destroy();
            return;
          }
          break;
        }
        case 'ATTEST_REQ': {
          const held = records.get(m.meta.act_id);
          const none: AnyMessage = {
            name: 'ATTESTATION',
            meta: { act_id: m.meta.act_id, signer: m.meta.signer, counterparty: person, witness: id, status: 'NO_RECORD', rx_seq: null, conflicts: 0, n: m.meta.n },
            doc: new Uint8Array(0),
          };
          if (mode === 'deny') {
            reply = none;
          } else if (mode === 'invent' && inventAct === m.meta.act_id) {
            reply = {
              name: 'ATTESTATION',
              meta: { act_id: m.meta.act_id, signer: m.meta.signer, counterparty: person, witness: id, status: 'RECORDED', rx_seq: 1, conflicts: 0, n: m.meta.n },
              doc: inventDoc,
            };
          } else if (held !== undefined && (person === held.signer || person === held.counterparty)) {
            const doc = held.doc.slice();
            if (mode === 'alter' && doc.length > 0) doc[0] = (doc[0] as number) ^ 0x01;
            reply = {
              name: 'ATTESTATION',
              meta: { act_id: m.meta.act_id, signer: held.signer, counterparty: held.counterparty, witness: id, status: 'RECORDED', rx_seq: held.rxSeq, conflicts: 0, n: m.meta.n },
              doc,
            };
          } else {
            reply = none;
          }
          break;
        }
        case 'AUTH_ASSERT': {
          const { session, prover, verifier, n } = m.meta;
          const refuse = (reason: string): AnyMessage => ({ name: 'AUTH_ACK', meta: { session, witness: id, status: 'REJECTED', reason, n }, doc: new Uint8Array(0) });
          const held = sessions.get(`${verifier}|${session}`);
          if (prover !== person) reply = refuse('NOT_SENDER');
          else if (!session.startsWith(`${verifier}:`)) reply = refuse('BAD_SESSION');
          else if (held === undefined || held.prover !== prover || held.state === 'VOUCHED') reply = refuse('NOT_OPEN');
          else {
            held.state = 'ASSERTED';
            assertions.set(`${prover}|${session}`, { prover, session, verifier });
            reply = { name: 'AUTH_ACK', meta: { session, witness: id, status: 'RECORDED', reason: null, n }, doc: new Uint8Array(0) };
          }
          break;
        }
        case 'VOUCH_REQ': {
          const { session, prover, n } = m.meta;
          const held = sessions.get(`${person}|${session}`);
          // Vouched once per run: the first vouch consumes the assertion under this n, and the same n may be asked again.
          let stored: { verifier: string } | undefined;
          if (held !== undefined && held.prover === prover && (held.state === 'ASSERTED' || (held.state === 'VOUCHED' && held.n === n))) {
            held.state = 'VOUCHED';
            held.n = n;
            stored = { verifier: person };
          }
          const vouch = (status: 'ASSERTED' | 'NO_ASSERTION'): AnyMessage => ({
            name: 'VOUCH',
            meta: { session, prover, verifier: person, witness: id, status, n },
            doc: new Uint8Array(0),
          });
          if (mode === 'vouch-invent') reply = vouch('ASSERTED');
          else if (mode === 'vouch-deny') reply = vouch('NO_ASSERTION');
          else if (mode === 'vouch-stale') {
            const first = assertions.values().next().value;
            reply =
              first === undefined
                ? vouch('NO_ASSERTION')
                : { name: 'VOUCH', meta: { session: first.session, prover: first.prover, verifier: first.verifier, witness: id, status: 'ASSERTED', n }, doc: new Uint8Array(0) };
          } else reply = vouch(stored !== undefined && stored.verifier === person ? 'ASSERTED' : 'NO_ASSERTION');
          break;
        }
        default:
          reply = { name: 'REJECTED', meta: { witness: id, reason: 'UNKNOWN_TYPE' }, doc: new Uint8Array(0) };
      }
    }
    if (mode === 'replay-first') {
      const first = firstAnswers.get(reply.name);
      if (first === undefined) firstAnswers.set(reply.name, { meta: reply.meta, doc: reply.doc.slice() });
      else reply = { name: reply.name, meta: first.meta, doc: first.doc.slice() } as AnyMessage;
    }
    const encoded = encodeMessage(reply);
    const sent = await pad.send(linkId, encoded.type, false, encoded.body);
    if (!sent.ok) return jsonReply(res, sent.status === 0 ? 503 : statusFor(sent.code), sent.code, sent.detail);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(sent.frame);
  };

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method === 'GET' && req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', witness: id }));
        } else if (req.method === 'POST' && req.url === '/v1/frames') {
          await handleFrame(req, res);
        } else {
          jsonReply(res, 404, 'NOT_FOUND');
        }
      } catch {
        if (!res.headersSent) jsonReply(res, 500, 'INTERNAL');
      }
    })();
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  server.listen(Number(values.port ?? 0), '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    process.stdout.write(`${JSON.stringify({ listening: { host: '127.0.0.1', port }, party: id })}\n`);
  });
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) void main();
