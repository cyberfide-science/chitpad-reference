// The five flows (REQ-WIT-04 to REQ-WIT-08) over the request policy (REQ-WIT-09).
// Each flow returns the JSON object the command prints and whether the result is positive (exit 0) or negative (exit 1).
import {
  countedDocument,
  decideAuth,
  decideDispute,
  decideVerify,
  disputeOutcome,
  N_WITNESSES,
  Q_AUTH,
  Q_CONFIRM,
} from './decide.ts';
import type { AuthOutcome, Vote, VerifyOutcome } from './decide.ts';
import { exchange } from './exchange.ts';
import type { Exchange, ExchangeDeps, Peer } from './exchange.ts';
import { isParty, isScopedId, MAX_DOC_BYTES } from '@chitpad/link';
import type { AnyMessage, Message, MessageName } from '@chitpad/link';
import type { ClientConfig, ClientState } from './state.ts';

/** A flow's mistake in its own input: the command exits 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface FlowContext {
  config: ClientConfig;
  deps: ExchangeDeps;
  state: ClientState;
}

export interface FlowResult {
  output: Record<string, unknown>;
  /** True for exit code 0, false for exit code 1. */
  positive: boolean;
}

export interface WitnessRow {
  id: string;
  [key: string]: unknown;
}

const none = new Uint8Array(0);

function peers(config: ClientConfig): Peer[] {
  return config.witnesses.map((w) => ({ id: w.id, url: w.url, linkId: w.link_id }));
}

/** What one witness gave back for one request: a validated answer, or nothing usable. */
type Reply<N extends MessageName> = { kind: 'answer'; message: Message<N> } | { kind: 'unreachable'; hint: string; suspectClone: boolean };

/** Sends one request to every witness independently and keeps only answers of the expected type that pass `echoes`. */
async function ask<N extends MessageName>(
  ctx: FlowContext,
  build: (peer: Peer) => AnyMessage,
  expected: N,
  echoes: (peer: Peer, meta: Message<N>['meta']) => boolean,
): Promise<{ peer: Peer; reply: Reply<N> }[]> {
  return Promise.all(
    peers(ctx.config).map(async (peer) => {
      const raw: Exchange = await exchange(ctx.deps, peer, build(peer));
      if (raw.kind === 'unreachable') return { peer, reply: raw };
      const message = raw.message;
      if (message.name !== expected) {
        const hint = message.name === 'REJECTED' ? `REJECTED_${message.meta.reason}` : 'UNEXPECTED_REPLY';
        return { peer, reply: { kind: 'unreachable' as const, hint, suspectClone: false } };
      }
      const typed = message as Message<N>;
      if (!echoes(peer, typed.meta)) return { peer, reply: { kind: 'unreachable' as const, hint: 'BAD_ECHO', suspectClone: false } };
      return { peer, reply: { kind: 'answer' as const, message: typed } };
    }),
  );
}

/** Row fields common to every witness line. */
function row(peer: Peer, reply: Reply<MessageName>, extra: Record<string, unknown>): WitnessRow {
  const base: WitnessRow = { id: peer.id, ...extra };
  if (reply.kind === 'unreachable') {
    base.hint = reply.hint;
    if (reply.suspectClone) base.link_status = 'SUSPECT_CLONE';
  }
  return base;
}

/** Link ids of every witness whose pad manager reported a fork. */
function suspectLinks(answers: { peer: Peer; reply: Reply<MessageName> }[]): string[] {
  return answers.filter((a) => a.reply.kind === 'unreachable' && a.reply.suspectClone).map((a) => a.peer.linkId);
}

const echoWitness = (peer: Peer, witness: string): boolean => witness === peer.id;

// ---- REQ-WIT-04 ----

export async function enrollConfirm(ctx: FlowContext): Promise<FlowResult> {
  // One value per run, durable before any frame is built (D-SLC-15, G1); the retry reuses it.
  const n = ctx.state.nextSequence('hello');
  const answers = await ask(
    ctx,
    () => ({ name: 'HELLO', meta: { n }, doc: none }),
    'HELLO_ACK',
    (peer, m) => m.n === n && echoWitness(peer, m.witness),
  );
  const witnesses = answers.map(({ peer, reply }) => row(peer, reply, { enrolled: reply.kind === 'answer' }));
  const enrolled = witnesses.filter((w) => w.enrolled === true).length;
  return { output: { witnesses, suspect_clone: suspectLinks(answers) }, positive: enrolled === N_WITNESSES };
}

// ---- REQ-WIT-05 ----

export async function authOpen(ctx: FlowContext, prover: string): Promise<FlowResult> {
  if (!isParty(prover)) throw new UsageError('--prover must be a party id');
  // The session value and its local record are durable before the first AUTH_OPEN frame is built (D-SLC-19).
  const session = `${ctx.config.party}:${ctx.state.nextSequence('session')}`;
  ctx.state.openSession(session, prover);
  const answers = await ask(
    ctx,
    () => ({ name: 'AUTH_OPEN', meta: { session, prover }, doc: none }),
    'OPEN_ACK',
    (peer, m) => m.session === session && m.prover === prover && echoWitness(peer, m.witness),
  );
  const witnesses = answers.map(({ peer, reply }) =>
    row(peer, reply, {
      result: reply.kind === 'answer' ? reply.message.meta.status : 'UNREACHABLE',
      ...(reply.kind === 'answer' && reply.message.meta.reason !== null ? { reason: reply.message.meta.reason } : {}),
    }),
  );
  const opened = witnesses.filter((w) => w.result === 'OPENED').length;
  return { output: { session, opened, witnesses, suspect_clone: suspectLinks(answers) }, positive: opened >= Q_AUTH };
}

export async function authAssert(ctx: FlowContext, verifier: string, session: string): Promise<FlowResult> {
  if (!isParty(verifier)) throw new UsageError('--verifier must be a party id');
  if (!isScopedId(session) || !session.startsWith(`${verifier}:`)) throw new UsageError('--session must be <verifier>:<seq>');
  const prover = ctx.config.party;
  // One request value per run, durable before any frame is built; the retry reuses it (REQ-WIT-12).
  const n = ctx.state.nextSequence('req');
  const answers = await ask(
    ctx,
    () => ({ name: 'AUTH_ASSERT', meta: { session, prover, verifier, n }, doc: none }),
    'AUTH_ACK',
    (peer, m) => m.session === session && m.n === n && echoWitness(peer, m.witness),
  );
  const witnesses = answers.map(({ peer, reply }) =>
    row(peer, reply, {
      result: reply.kind === 'answer' ? reply.message.meta.status : 'UNREACHABLE',
      ...(reply.kind === 'answer' && reply.message.meta.reason !== null ? { reason: reply.message.meta.reason } : {}),
    }),
  );
  const recorded = witnesses.filter((w) => w.result === 'RECORDED').length;
  return { output: { session, recorded, witnesses, suspect_clone: suspectLinks(answers) }, positive: recorded >= Q_AUTH };
}

export async function authCheck(ctx: FlowContext, session: string): Promise<FlowResult> {
  if (!isScopedId(session)) throw new UsageError('--session must be <verifier>:<seq>');
  const prover = ctx.state.openSessionProver(session);
  if (prover === null) {
    // Closed or unknown: always NOT_AUTHENTICATED, and the witnesses are not asked.
    const decision = decideAuth([], false);
    return { output: { ...decision, session, reason: 'SESSION_NOT_OPEN', witnesses: [], suspect_clone: [] }, positive: false };
  }
  const verifier = ctx.config.party;
  const n = ctx.state.nextSequence('req');
  const answers = await ask(
    ctx,
    () => ({ name: 'VOUCH_REQ', meta: { session, prover, n }, doc: none }),
    'VOUCH',
    (peer, m) => m.session === session && m.prover === prover && m.verifier === verifier && m.n === n && echoWitness(peer, m.witness),
  );
  const votes: Vote<AuthOutcome>[] = [];
  const witnesses = answers.map(({ peer, reply }) => {
    const outcome: AuthOutcome = reply.kind === 'answer' ? reply.message.meta.status : 'UNREACHABLE';
    votes.push({ link: peer.linkId, outcome });
    return row(peer, reply, { outcome });
  });
  const decision = decideAuth(votes, true);
  if (decision.result === 'AUTHENTICATED') ctx.state.closeSession(session);
  return {
    output: { ...decision, session, witnesses, suspect_clone: suspectLinks(answers) },
    positive: decision.result === 'AUTHENTICATED',
  };
}

// ---- REQ-WIT-06 ----

export async function sign(ctx: FlowContext, counterparty: string, doc: Uint8Array): Promise<FlowResult> {
  if (!isParty(counterparty) || counterparty === ctx.config.party) throw new UsageError('--counterparty must be another party id');
  if (doc.length > MAX_DOC_BYTES) throw new UsageError(`the document is over ${MAX_DOC_BYTES} bytes`);
  const signer = ctx.config.party;
  const actId = `${signer}:${ctx.state.nextSequence('act')}`;
  const answers = await ask(
    ctx,
    () => ({ name: 'ASSENT', meta: { act_id: actId, signer, counterparty }, doc }),
    'ASSENT_ACK',
    (peer, m) => m.act_id === actId && echoWitness(peer, m.witness),
  );
  const witnesses = answers.map(({ peer, reply }) =>
    row(peer, reply, {
      result: reply.kind === 'answer' ? reply.message.meta.status : 'UNREACHABLE',
      ...(reply.kind === 'answer' && reply.message.meta.reason !== null ? { reason: reply.message.meta.reason } : {}),
      ...(reply.kind === 'answer' && reply.message.meta.rx_seq !== null ? { rx_seq: reply.message.meta.rx_seq } : {}),
    }),
  );
  const recorded = witnesses.filter((w) => w.result === 'RECORDED' || w.result === 'DUPLICATE').length;
  return {
    output: { act_id: actId, recorded, witnesses, suspect_clone: suspectLinks(answers) },
    positive: recorded >= Q_CONFIRM,
  };
}

// ---- REQ-WIT-07 and REQ-WIT-08: collecting attestations ----

interface Attested {
  votes: Vote<VerifyOutcome>[];
  rows: { peer: Peer; reply: Reply<'ATTESTATION'>; outcome: VerifyOutcome }[];
  suspect: string[];
}

function checkAct(signer: string, actId: string): void {
  if (!isParty(signer)) throw new UsageError('--signer must be a party id');
  if (!isScopedId(actId) || !actId.startsWith(`${signer}:`)) throw new UsageError('--act must be <signer>:<seq>');
}

/** A RECORDED answer counts only when this client is the signer or the act's counterparty (the witness gives a stranger NO_RECORD). */
async function attest(ctx: FlowContext, signer: string, actId: string): Promise<Attested> {
  checkAct(signer, actId);
  const me = ctx.config.party;
  const n = ctx.state.nextSequence('req');
  const answers = await ask(
    ctx,
    () => ({ name: 'ATTEST_REQ', meta: { act_id: actId, signer, n }, doc: none }),
    'ATTESTATION',
    (peer, m) => m.act_id === actId && m.signer === signer && m.n === n && echoWitness(peer, m.witness),
  );
  const rows = answers.map(({ peer, reply }) => {
    let outcome: VerifyOutcome = { kind: 'UNREACHABLE' };
    if (reply.kind === 'answer') {
      const m = reply.message;
      if (m.meta.status === 'NO_RECORD') outcome = { kind: 'NO_RECORD' };
      else if (me === signer || m.meta.counterparty === me) outcome = { kind: 'RECORDED', doc: m.doc, conflicts: m.meta.conflicts };
    }
    return { peer, reply, outcome };
  });
  return {
    votes: rows.map((r) => ({ link: r.peer.linkId, outcome: r.outcome })),
    rows,
    suspect: suspectLinks(answers),
  };
}

export async function verify(ctx: FlowContext, signer: string, actId: string, claimed: Uint8Array | null): Promise<FlowResult & { document: Uint8Array | null }> {
  const attested = await attest(ctx, signer, actId);
  const decision = decideVerify(attested.votes, claimed);
  const witnesses = attested.rows.map(({ peer, reply, outcome }) => row(peer, reply, { outcome: outcome.kind }));
  const confirmed = decision.result === 'CONFIRMED';
  return {
    output: { ...decision, act_id: actId, witnesses, suspect_clone: attested.suspect },
    positive: confirmed,
    document: confirmed ? countedDocument(attested.votes, claimed) : null,
  };
}

export async function dispute(ctx: FlowContext, signer: string, actId: string, claimed: Uint8Array): Promise<FlowResult> {
  const attested = await attest(ctx, signer, actId);
  const outcomes = attested.rows.map((r) => ({ peer: r.peer, reply: r.reply, outcome: disputeOutcome(r.outcome, claimed) }));
  const decision = decideDispute(outcomes.map((o) => ({ link: o.peer.linkId, outcome: o.outcome })));
  const witnesses = outcomes.map(({ peer, reply, outcome }) => row(peer, reply, { outcome }));
  return {
    output: { result: decision.verdict, match: decision.match, unreachable: decision.unreachable, act_id: actId, witnesses, suspect_clone: attested.suspect },
    positive: decision.verdict === 'UPHELD',
  };
}
