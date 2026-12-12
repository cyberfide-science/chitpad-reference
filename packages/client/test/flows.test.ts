// The flows end to end in one process: the real client flows against the real witness core, with a FAKE pad port
// (link engine over in-memory storage). Multi-process runs and the drills are @qa's (step B4).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createEngine, decodeMessage, encodeMessage, peekHeader } from '@chitpad/link';
import type { AnyMessage } from '@chitpad/link';
import { MemoryStorage } from '../../link/test/memory-storage.ts';
import {
  authAssert,
  authCheck,
  authOpen,
  dispute,
  enrollConfirm,
  sign,
  UsageError,
  verify,
} from '../src/index.ts';
import { FileState, fetchTransport } from '../src/index.ts';
import type { ClientState, FlowContext, SequenceKind, Transport } from '../src/index.ts';
import { Network, seededBytes } from '../../witness/test/support.ts';

const WITNESSES = ['w1', 'w2', 'w3', 'w4', 'w5'];

// Every directory a test makes is removed once the file's tests have run, whether they passed or failed (D-SLC-19, A5).
const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'chitpad-flows-'));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

class MemState implements ClientState {
  // As FileState: `hello` 1 counts as used, because every client before D-SLC-15 sent n = 1 (D-SLC-17).
  seq: Record<SequenceKind, number> = { act: 0, session: 0, hello: 1, req: 0 };
  sessions = new Map<string, string>();
  /** One event log shared with the transport, so the order of persistence and sending can be asserted. */
  events: string[] = [];
  nextSequence(kind: SequenceKind): number {
    const value = ++this.seq[kind];
    this.events.push(`seq:${kind}:${value}`);
    return value;
  }
  openSession(session: string, prover: string): void {
    this.events.push(`open:${session}`);
    this.sessions.set(session, prover);
  }
  openSessionProver(session: string): string | null {
    return this.sessions.get(session) ?? null;
  }
  closeSession(session: string): void {
    this.sessions.delete(session);
  }
}

/** Posts into the witness core in process. Faults are scripted per witness. */
class NetTransport implements Transport {
  down = new Set<string>();
  dropReplyOnce = new Set<string>();
  silent = new Set<string>();
  answer401 = new Set<string>();
  /** Bodies of the answers a silent witness gave, in order (the network keeps what the client never saw). */
  readonly kept = new Map<string, Uint8Array[]>();
  /** Per url: frames are not delivered, and this body is returned with status 200. */
  replay = new Map<string, Uint8Array>();
  readonly posts: string[] = [];
  events: string[] = [];
  private readonly net: Network;

  constructor(net: Network) {
    this.net = net;
  }

  async post(url: string, frame: Uint8Array) {
    this.posts.push(url);
    this.events.push(`post:${url}`);
    if (this.down.has(url)) throw new Error('connection refused');
    if (this.answer401.has(url)) return { status: 401, body: new TextEncoder().encode('{"error":"BAD_TAG","detail":{}}') };
    const replayed = this.replay.get(url);
    if (replayed !== undefined) return { status: 200, body: replayed };
    const response = await this.net.post(url, frame);
    const body = new Uint8Array(await response.arrayBuffer());
    if (this.dropReplyOnce.delete(url) || this.silent.has(url)) {
      if (this.silent.has(url)) this.kept.set(url, [...(this.kept.get(url) ?? []), body]);
      throw new Error('timeout');
    }
    return { status: response.status, body };
  }
}

interface Rig {
  net: Network;
  transport: NetTransport;
  as(person: string): FlowContext;
  states: Map<string, MemState>;
}

function rig(): Rig {
  const net = new Network(['alice', 'bob', 'carol'], WITNESSES);
  const transport = new NetTransport(net);
  const states = new Map<string, MemState>();
  const events: string[] = [];
  transport.events = events;
  return {
    net,
    transport,
    states,
    as(person) {
      if (!states.has(person)) {
        const state = new MemState();
        state.events = events;
        states.set(person, state);
      }
      return {
        config: {
          party: person,
          padmgr_dir: join(tmpdir(), 'unused'),
          witnesses: WITNESSES.map((w) => ({ id: w, url: w, link_id: net.linkId(person, w) })),
        },
        deps: { pad: net.pad(person), transport },
        state: states.get(person) as MemState,
      };
    },
  };
}

const rows = (output: Record<string, unknown>) => output.witnesses as { id: string; [k: string]: unknown }[];

test('Enrollment round trip', async () => {
  const r = rig();
  const result = await enrollConfirm(r.as('alice'));
  assert.equal(result.positive, true);
  assert.deepEqual(rows(result.output).map((w) => [w.id, w.enrolled]), WITNESSES.map((w) => [w, true]));
  for (const w of WITNESSES) {
    assert.equal(r.net.pad('alice').tx(r.net.linkId('alice', w)), 1);
    assert.equal(r.net.pad('alice').rx(r.net.linkId('alice', w)), 1);
  }
});

test('An answer withheld from one enrollment check does not answer the next', async () => {
  const r = rig();
  r.transport.silent.add('w1');
  const first = await enrollConfirm(r.as('alice'));
  assert.equal(rows(first.output).find((w) => w.id === 'w1')?.enrolled, false);
  const kept = r.transport.kept.get('w1') ?? [];
  assert.equal(kept.length, 2, 'w1 answered the request and its one retry');
  r.transport.silent.delete('w1');
  r.transport.replay.set('w1', kept[0] as Uint8Array);
  const second = await enrollConfirm(r.as('alice'));
  const w1 = rows(second.output).find((w) => w.id === 'w1');
  assert.equal(w1?.enrolled, false);
  assert.equal(w1?.hint, 'BAD_ECHO');
  assert.equal(second.positive, false);
});

test('The HELLO value is persisted before the first frame, is one per run, and the retry reuses it', async () => {
  const r = rig();
  const events = r.transport.events;
  // Record the n of every HELLO the client asks its pad manager to build.
  const sentN: { witness: string; n: number }[] = [];
  const pad = r.net.pad('alice');
  const send = pad.send.bind(pad);
  pad.send = async (linkId, type, sealed, body) => {
    const decoded = decodeMessage(type, body);
    if (decoded.ok && decoded.message.name === 'HELLO') {
      sentN.push({ witness: linkId.split('.')[1] as string, n: decoded.message.meta.n });
      events.push(`build:${linkId}`);
    }
    return send(linkId, type, sealed, body);
  };
  const state = r.as('alice').state as MemState;

  r.transport.dropReplyOnce.add('w1'); // w1 answers, the client sees a timeout and retries once with a new frame
  await enrollConfirm(r.as('alice'));
  const hellos = events.filter((e) => e.startsWith('seq:hello:'));
  assert.deepEqual(hellos, ['seq:hello:2'], 'exactly one hello value is taken in the run');
  const firstBuild = events.findIndex((e) => e.startsWith('build:'));
  const firstPost = events.findIndex((e) => e.startsWith('post:'));
  assert.ok(events.indexOf('seq:hello:2') < firstBuild && firstBuild < firstPost, 'persisted before the first frame is built or posted');
  assert.deepEqual(state.seq, { act: 0, session: 0, hello: 2, req: 0 });
  const run1 = sentN.splice(0);
  assert.equal(run1.filter((h) => h.witness === 'w1').length, 2, 'w1 got the request and one retry');
  assert.deepEqual([...new Set(run1.map((h) => h.n))], [2], 'every send of the run, the retry included, carries the same n');

  await enrollConfirm(r.as('alice'));
  assert.deepEqual(events.filter((e) => e.startsWith('seq:hello:')), ['seq:hello:2', 'seq:hello:3']);
  assert.deepEqual(state.seq, { act: 0, session: 0, hello: 3, req: 0 });
  assert.deepEqual([...new Set(sentN.map((h) => h.n))], [3]);
});

test('An answer held back before the upgrade does not answer the first run after it', async () => {
  const r = rig();
  // A client before D-SLC-15: it sent n = 1 every run. Its run is seen by w1, and the network keeps w1's answer.
  const before = new MemState();
  before.nextSequence = () => 1;
  r.transport.silent.add('w1');
  await enrollConfirm({ ...r.as('alice'), state: before });
  const kept = r.transport.kept.get('w1') ?? [];
  assert.ok(kept.length >= 1);
  // The upgraded client's seq.json, written before the fix, has no hello key: its first run must not send n = 1.
  const dir = scratch();
  writeFileSync(join(dir, 'seq.json'), JSON.stringify({ act: 0, session: 0 }));
  r.transport.silent.delete('w1');
  r.transport.replay.set('w1', kept[0] as Uint8Array);
  const result = await enrollConfirm({ ...r.as('alice'), state: new FileState(dir) });
  const w1 = rows(result.output).find((w) => w.id === 'w1');
  assert.equal(w1?.enrolled, false);
  assert.equal(w1?.hint, 'BAD_ECHO');
});

test('Mismatched pad copies fail enrollment', async () => {
  const r = rig();
  const id = r.net.linkId('alice', 'w2');
  const original = r.net.pad('alice').storages.get(id) as MemoryStorage;
  const a2b = original.peekHalf('a2b');
  a2b[0] = (a2b[0] ?? 0) ^ 0x80;
  const tampered = new MemoryStorage({ meta: original.readMeta(), a2b, b2a: original.peekHalf('b2a') });
  r.net.pad('alice').add(id, tampered);
  const result = await enrollConfirm(r.as('alice'));
  assert.equal(result.positive, false);
  const w2 = rows(result.output).find((w) => w.id === 'w2');
  assert.equal(w2?.enrolled, false);
  assert.equal(w2?.hint, 'BAD_TAG');
  assert.equal(rows(result.output).filter((w) => w.enrolled === true).length, 4);
});

test('Sign, verify and dispute with all witnesses up', async () => {
  const r = rig();
  const d = seededBytes(2000, 11);
  const signed = await sign(r.as('alice'), 'bob', d);
  assert.equal(signed.positive, true);
  assert.equal(signed.output.act_id, 'alice:1');
  assert.equal(signed.output.recorded, 5);
  for (const w of WITNESSES) assert.equal([...r.net.rig(w).records.map.keys()].filter((k) => k.startsWith('act/')).length, 1);

  const verified = await verify(r.as('bob'), 'alice', 'alice:1', null);
  assert.equal(verified.positive, true);
  assert.deepEqual([verified.output.result, verified.output.receipts, verified.output.conflict_seen], ['CONFIRMED', 5, false]);
  assert.deepEqual(verified.document, d);

  const upheld = await dispute(r.as('bob'), 'alice', 'alice:1', d);
  assert.equal(upheld.positive, true);
  assert.deepEqual([upheld.output.result, upheld.output.match], ['UPHELD', 5]);
  assert.equal('verdict' in upheld.output, false, 'there is no verdict key (D-SLC-04 W5)');

  // The signer asking about a document she never signed.
  const refuted = await dispute(r.as('alice'), 'alice', 'alice:1', seededBytes(2000, 12));
  assert.equal(refuted.positive, false);
  assert.deepEqual([refuted.output.result, refuted.output.match], ['REFUTED', 0]);
  assert.deepEqual(rows(refuted.output).map((w) => w.outcome), Array(5).fill('DIFFERENT'));
});

test('Verify with a claimed document that was not signed is PENDING; a stranger sees nothing', async () => {
  const r = rig();
  const d = seededBytes(100, 1);
  await sign(r.as('alice'), 'bob', d);
  const wrong = await verify(r.as('bob'), 'alice', 'alice:1', seededBytes(100, 2));
  assert.deepEqual([wrong.output.result, wrong.output.receipts, wrong.output.conflict_seen], ['PENDING', 0, false]);
  assert.equal(wrong.document, null);
  const stranger = await verify(r.as('carol'), 'alice', 'alice:1', null);
  assert.deepEqual([stranger.output.result, stranger.output.receipts], ['PENDING', 0]);
  assert.deepEqual(rows(stranger.output).map((w) => w.outcome), Array(5).fill('NO_RECORD'));
});

test('Act sequence advances per signing and an act id is never reused', async () => {
  const r = rig();
  assert.equal((await sign(r.as('alice'), 'bob', seededBytes(10, 1))).output.act_id, 'alice:1');
  assert.equal((await sign(r.as('alice'), 'bob', seededBytes(10, 2))).output.act_id, 'alice:2');
});

test('One retry after a lost reply', async () => {
  const r = rig();
  r.transport.dropReplyOnce.add('w1');
  const id = r.net.linkId('alice', 'w1');
  const result = await sign(r.as('alice'), 'bob', seededBytes(500, 3));
  assert.equal(rows(result.output).find((w) => w.id === 'w1')?.result, 'DUPLICATE');
  assert.equal(r.net.pad('alice').tx(id), 2);
  assert.equal(result.output.recorded, 5);
});

test('No retry after an authentication failure', async () => {
  const r = rig();
  r.transport.answer401.add('w1');
  const id = r.net.linkId('alice', 'w1');
  const result = await sign(r.as('alice'), 'bob', seededBytes(500, 3));
  const w1 = rows(result.output).find((w) => w.id === 'w1');
  assert.equal(w1?.result, 'UNREACHABLE');
  assert.equal(w1?.hint, 'BAD_TAG');
  assert.equal(r.net.pad('alice').tx(id), 1);
  assert.equal(r.transport.posts.filter((p) => p === 'w1').length, 1);
});

test('One witness down does not block the rest; a second failure still leaves a quorum', async () => {
  const r = rig();
  r.transport.down.add('w4');
  const result = await sign(r.as('alice'), 'bob', seededBytes(500, 3));
  assert.equal(result.output.recorded, 4);
  assert.equal(result.positive, true);
  assert.equal(rows(result.output).find((w) => w.id === 'w4')?.result, 'UNREACHABLE');
  r.transport.down.add('w5');
  r.transport.silent.add('w3');
  const two = await sign(r.as('alice'), 'bob', seededBytes(500, 4));
  assert.equal(two.output.recorded, 2);
  assert.equal(two.positive, false);
});

test('Three receipts confirm, two do not; two matches uphold', async () => {
  const r = rig();
  const d = seededBytes(300, 5);
  r.transport.down.add('w4');
  r.transport.down.add('w5');
  await sign(r.as('alice'), 'bob', d);
  r.transport.down.clear();
  // w4 and w5 never recorded the act: three receipts.
  const three = await verify(r.as('bob'), 'alice', 'alice:1', d);
  assert.deepEqual([three.output.result, three.output.receipts], ['CONFIRMED', 3]);
  r.transport.down.add('w1');
  const two = await verify(r.as('bob'), 'alice', 'alice:1', d);
  assert.deepEqual([two.output.result, two.output.receipts], ['PENDING', 2]);
  const upheld = await dispute(r.as('bob'), 'alice', 'alice:1', d);
  assert.deepEqual([upheld.output.result, upheld.output.match, upheld.output.unreachable], ['UPHELD', 2, 1]);
});

test('A pad manager fork on the reply marks the link SUSPECT_CLONE and the witness UNREACHABLE', async () => {
  const r = rig();
  const id = r.net.linkId('alice', 'w1');
  // A clone of alice's pad with w1 sends first.
  const clone = (r.net.pad('alice').storages.get(id) as MemoryStorage).clonePad();
  const cloneEngine = createEngine(clone);
  const hello = cloneEngine.send(0x10, false, new TextEncoder().encode('\0\0\0\u0006{"n":1}'));
  assert.ok(hello.ok);
  // The body above is not a valid message, but it is authenticated: w1 answers REJECTED and consumes the counter.
  assert.equal((await r.net.post('w1', hello.frame)).status, 200);
  const result = await sign(r.as('alice'), 'bob', seededBytes(100, 1));
  const w1 = rows(result.output).find((w) => w.id === 'w1');
  assert.equal(w1?.result, 'UNREACHABLE');
  assert.equal(w1?.link_status, 'SUSPECT_CLONE');
  assert.deepEqual(result.output.suspect_clone, [id]);
  assert.equal(result.output.recorded, 4);
  assert.equal(result.positive, true);
});

test('Authentication: open, assert, check, and a session cannot be reused', async () => {
  const r = rig();
  const bob = r.as('bob');
  const opened = await authOpen(bob, 'alice');
  assert.equal(opened.output.session, 'bob:1');
  assert.equal(opened.output.opened, 5);
  assert.equal(opened.positive, true);
  const asserted = await authAssert(r.as('alice'), 'bob', 'bob:1');
  assert.equal(asserted.output.recorded, 5);
  const checked = await authCheck(bob, 'bob:1');
  assert.deepEqual([checked.output.result, checked.output.vouches, checked.positive], ['AUTHENTICATED', 5, true]);
  const again = await authCheck(bob, 'bob:1');
  assert.deepEqual([again.output.result, again.positive], ['NOT_AUTHENTICATED', false]);
});

test('Authentication: nobody asserted', async () => {
  const r = rig();
  await authOpen(r.as('bob'), 'alice');
  const checked = await authCheck(r.as('bob'), 'bob:1');
  assert.deepEqual([checked.output.result, checked.output.vouches, checked.positive], ['NOT_AUTHENTICATED', 0, false]);
  // The session stays open for another try.
  await authAssert(r.as('alice'), 'bob', 'bob:1');
  assert.equal((await authCheck(r.as('bob'), 'bob:1')).output.result, 'AUTHENTICATED');
});

test('Authentication: a session this client never opened is not authenticated, whatever the witnesses hold', async () => {
  const r = rig();
  const asserted = await authAssert(r.as('alice'), 'bob', 'bob:9');
  assert.equal(asserted.output.recorded, 0, 'the witnesses refuse a session that was not opened');
  const checked = await authCheck(r.as('bob'), 'bob:9');
  assert.equal(checked.output.result, 'NOT_AUTHENTICATED');
});

test('Usage errors', async () => {
  const r = rig();
  await assert.rejects(sign(r.as('alice'), 'alice', new Uint8Array(1)), UsageError);
  await assert.rejects(authAssert(r.as('alice'), 'bob', 'carol:1'), UsageError);
  await assert.rejects(verify(r.as('bob'), 'alice', 'bob:1', null), UsageError);
});

test('A stale notice that proves a fork is acted on at once: the alarm frame goes to the witness once and nothing else', async () => {
  const r = rig();
  const id = r.net.linkId('alice', 'w1');
  const clone = (r.net.pad('alice').storages.get(id) as MemoryStorage).clonePad();
  const hello = createEngine(clone).send(0x10, false, new TextEncoder().encode('\0\0\0\u0006{"n":1}'));
  assert.ok(hello.ok);
  assert.equal((await r.net.post('w1', hello.frame)).status, 200);
  const result = await sign(r.as('alice'), 'bob', seededBytes(100, 1));
  // One request frame, one alarm frame: no retry and nothing more.
  assert.equal(r.transport.posts.filter((p) => p === 'w1').length, 2);
  const w1 = rows(result.output).find((w) => w.id === 'w1');
  assert.deepEqual([w1?.result, w1?.link_status], ['UNREACHABLE', 'SUSPECT_CLONE']);
  assert.deepEqual(result.output.suspect_clone, [id]);
  // The alarm reached the witness's pad: that side stopped as well.
  assert.equal((r.net.pad('w1').storages.get(id) as MemoryStorage).peekState().status, 'SUSPECT_CLONE');
  assert.equal((r.net.pad('alice').storages.get(id) as MemoryStorage).peekState().status, 'SUSPECT_CLONE');
});

test('A harmless stale notice allows the one retry, with a new frame, and no third request', async () => {
  const r = rig();
  const id = r.net.linkId('alice', 'w1');
  // w1 answers alice's first request with a notice that her pad consumes without a fork: it reports her own last frame.
  // Alice has already delivered a frame at counter 0 whose reply she never received, then sends the next one late.
  const first = await r.net.pad('alice').send(id, 0x10, false, new TextEncoder().encode('\0\0\0\u0006{"n":1}'));
  assert.ok(first.ok);
  assert.equal((await r.net.post('w1', first.frame)).status, 200);
  const lost = await r.net.pad('alice').send(id, 0x10, false, new TextEncoder().encode('\0\0\0\u0006{"n":2}'));
  assert.ok(lost.ok);
  // The witness is told about counter 1, so the next frame alice builds is fine; make it stale instead by replaying the
  // first frame through the transport as the first answer of the command.
  const transport = r.transport;
  const original = transport.post.bind(transport);
  let replayed = false;
  transport.post = async (url: string, frame: Uint8Array) => {
    if (url === 'w1' && !replayed) {
      replayed = true;
      transport.posts.push(url);
      const response = await r.net.post('w1', first.frame);
      return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
    }
    return original(url, frame);
  };
  const before = r.net.pad('alice').tx(id);
  const result = await sign(r.as('alice'), 'bob', seededBytes(100, 2));
  assert.equal(transport.posts.filter((p) => p === 'w1').length, 2, 'the first request and exactly one retry');
  assert.equal(r.net.pad('alice').tx(id), before + 2, 'two frames were built, a new one for the retry');
  assert.equal(rows(result.output).find((w) => w.id === 'w1')?.result, 'RECORDED');
});

test('A closed session\'s output is complete: it has the same keys as an open one, with no suspect_clone entries', async () => {
  const r = rig();
  const unknown = await authCheck(r.as('bob'), 'bob:7');
  assert.equal(unknown.positive, false);
  assert.deepEqual(unknown.output.suspect_clone, []);
  assert.deepEqual(unknown.output.witnesses, []);
  assert.equal(unknown.output.result, 'NOT_AUTHENTICATED');
  // An open session answers with the same set of keys.
  const opened = await authOpen(r.as('bob'), 'alice');
  const session = opened.output.session as string;
  await authAssert(r.as('alice'), 'bob', session);
  const open = await authCheck(r.as('bob'), session);
  for (const key of Object.keys(open.output)) assert.ok(key in unknown.output, `closed output lacks "${key}"`);
});

// ---- D-SLC-19, lane A: opened sessions, the request value n, echo terms, redirects ----

const none = new Uint8Array(0);

/** Makes one witness answer from a builder instead of from the witness core. Its pad copy is the real one, so the frame is genuine. */
function lying(r: Rig, witness: string, build: (request: AnyMessage) => AnyMessage): void {
  const original = r.transport.post.bind(r.transport);
  r.transport.post = async (url: string, frame: Uint8Array) => {
    if (url !== witness) return original(url, frame);
    r.transport.posts.push(url);
    const header = peekHeader(frame);
    assert.ok(header.ok);
    const linkId = header.header.linkId;
    const pad = r.net.pad(witness);
    const got = await pad.receive(linkId, frame);
    assert.ok(got.ok);
    const decoded = decodeMessage(got.type, got.body);
    assert.ok(decoded.ok);
    const { type, body } = encodeMessage(build(decoded.message));
    const sent = await pad.send(linkId, type, false, body);
    assert.ok(sent.ok);
    return { status: 200, body: sent.frame };
  };
}

/** What an honest w1 would answer to `request` from `person`, with every echo term as it should be. */
function honestAnswer(request: AnyMessage, witness: string, person: string): AnyMessage {
  switch (request.name) {
    case 'HELLO':
      return { name: 'HELLO_ACK', meta: { n: request.meta.n, witness }, doc: none };
    case 'AUTH_OPEN':
      return { name: 'OPEN_ACK', meta: { ...request.meta, witness, status: 'OPENED', reason: null }, doc: none };
    case 'AUTH_ASSERT':
      return { name: 'AUTH_ACK', meta: { session: request.meta.session, witness, status: 'RECORDED', reason: null, n: request.meta.n }, doc: none };
    case 'VOUCH_REQ':
      return { name: 'VOUCH', meta: { ...request.meta, verifier: person, witness, status: 'ASSERTED' }, doc: none };
    case 'ASSENT':
      return { name: 'ASSENT_ACK', meta: { act_id: request.meta.act_id, witness, status: 'RECORDED', reason: null, rx_seq: 1 }, doc: none };
    case 'ATTEST_REQ':
      return {
        name: 'ATTESTATION',
        meta: { ...request.meta, counterparty: person, witness, status: 'NO_RECORD', rx_seq: null, conflicts: 0 },
        doc: none,
      };
    default:
      throw new Error(`no honest answer for ${request.name}`);
  }
}

const withMeta = (message: AnyMessage, patch: Record<string, unknown>): AnyMessage => ({ ...message, meta: { ...message.meta, ...patch } }) as AnyMessage;

interface EchoRun {
  /** The answer type the flow accepts. */
  answer: string;
  person: string;
  /** Runs the flow on a rig whose w1 is set up by the caller, and returns w1's row. */
  run(r: Rig): Promise<{ [key: string]: unknown }>;
  /** Whether that row shows the witness counted. */
  counted(row: { [key: string]: unknown }): boolean;
}

const w1Row = (output: Record<string, unknown>) => rows(output).find((w) => w.id === 'w1') as { [key: string]: unknown };

const ECHO_RUNS: EchoRun[] = [
  { answer: 'HELLO_ACK', person: 'alice', run: async (r) => w1Row((await enrollConfirm(r.as('alice'))).output), counted: (w) => w.enrolled === true },
  { answer: 'OPEN_ACK', person: 'bob', run: async (r) => w1Row((await authOpen(r.as('bob'), 'alice')).output), counted: (w) => w.result === 'OPENED' },
  {
    answer: 'AUTH_ACK',
    person: 'alice',
    run: async (r) => w1Row((await authAssert(r.as('alice'), 'bob', 'bob:1')).output),
    counted: (w) => w.result === 'RECORDED',
  },
  {
    answer: 'VOUCH',
    person: 'bob',
    run: async (r) => {
      r.as('bob').state.openSession('bob:1', 'alice');
      return w1Row((await authCheck(r.as('bob'), 'bob:1')).output);
    },
    counted: (w) => w.outcome === 'ASSERTED',
  },
  {
    answer: 'ASSENT_ACK',
    person: 'alice',
    run: async (r) => w1Row((await sign(r.as('alice'), 'bob', seededBytes(20, 1))).output),
    counted: (w) => w.result === 'RECORDED',
  },
  {
    answer: 'ATTESTATION',
    person: 'bob',
    run: async (r) => w1Row((await verify(r.as('bob'), 'alice', 'alice:1', null)).output),
    counted: (w) => w.outcome === 'NO_RECORD',
  },
];

const ECHO_TERMS: { answer: string; term: string; wrong: (meta: Record<string, unknown>) => unknown }[] = [
  { answer: 'HELLO_ACK', term: 'n', wrong: (m) => (m.n as number) + 1 },
  { answer: 'HELLO_ACK', term: 'witness', wrong: () => 'w2' },
  { answer: 'OPEN_ACK', term: 'session', wrong: () => 'bob:99' },
  { answer: 'OPEN_ACK', term: 'prover', wrong: () => 'carol' },
  { answer: 'OPEN_ACK', term: 'witness', wrong: () => 'w2' },
  { answer: 'AUTH_ACK', term: 'session', wrong: () => 'bob:99' },
  { answer: 'AUTH_ACK', term: 'n', wrong: (m) => (m.n as number) + 1 },
  { answer: 'AUTH_ACK', term: 'witness', wrong: () => 'w2' },
  { answer: 'VOUCH', term: 'session', wrong: () => 'bob:99' },
  { answer: 'VOUCH', term: 'prover', wrong: () => 'carol' },
  { answer: 'VOUCH', term: 'verifier', wrong: () => 'carol' },
  { answer: 'VOUCH', term: 'n', wrong: (m) => (m.n as number) + 1 },
  { answer: 'VOUCH', term: 'witness', wrong: () => 'w2' },
  { answer: 'ASSENT_ACK', term: 'act_id', wrong: () => 'alice:99' },
  { answer: 'ASSENT_ACK', term: 'witness', wrong: () => 'w2' },
  { answer: 'ATTESTATION', term: 'act_id', wrong: () => 'alice:99' },
  { answer: 'ATTESTATION', term: 'signer', wrong: () => 'carol' },
  { answer: 'ATTESTATION', term: 'n', wrong: (m) => (m.n as number) + 1 },
  { answer: 'ATTESTATION', term: 'witness', wrong: () => 'w2' },
];

for (const kind of ECHO_RUNS) {
  test(`${kind.answer}: an answer that echoes every term is counted (control for the echo tests)`, async () => {
    const r = rig();
    lying(r, 'w1', (request) => honestAnswer(request, 'w1', kind.person));
    const row = await kind.run(r);
    assert.equal(row.hint, undefined);
    assert.equal(kind.counted(row), true, JSON.stringify(row));
  });
}

for (const { answer, term, wrong } of ECHO_TERMS) {
  test(`${answer}: an answer that differs only in ${term} is UNREACHABLE with hint BAD_ECHO`, async () => {
    const kind = ECHO_RUNS.find((k) => k.answer === answer) as EchoRun;
    const r = rig();
    lying(r, 'w1', (request) => {
      const honest = honestAnswer(request, 'w1', kind.person);
      return withMeta(honest, { [term]: wrong(honest.meta as unknown as Record<string, unknown>) });
    });
    const row = await kind.run(r);
    assert.equal(row.hint, 'BAD_ECHO', JSON.stringify(row));
    assert.equal(kind.counted(row), false);
  });
}

test('A dispute does not count an ATTESTATION that carries another run\'s n', async () => {
  const r = rig();
  lying(r, 'w1', (request) => withMeta(honestAnswer(request, 'w1', 'bob'), { n: 1000 }));
  const result = await dispute(r.as('bob'), 'alice', 'alice:1', seededBytes(10, 1));
  const w1 = w1Row(result.output);
  assert.deepEqual([w1.outcome, w1.hint], ['UNREACHABLE', 'BAD_ECHO']);
});

test('A RECORDED answer that names another counterparty is not counted for a third party', async () => {
  const doc = seededBytes(40, 7);
  const recorded = (request: AnyMessage): AnyMessage => {
    const m = honestAnswer(request, 'w1', 'bob');
    return { name: 'ATTESTATION', meta: { ...(m.meta as object), counterparty: 'bob', status: 'RECORDED', rx_seq: 1 }, doc } as AnyMessage;
  };
  const third = rig();
  lying(third, 'w1', recorded);
  const carol = w1Row((await verify(third.as('carol'), 'alice', 'alice:1', null)).output);
  assert.equal(carol.outcome, 'UNREACHABLE', 'carol is neither the signer nor the counterparty');
  // The same answer is counted for the counterparty and for the signer.
  const party = rig();
  lying(party, 'w1', recorded);
  assert.equal(w1Row((await verify(party.as('bob'), 'alice', 'alice:1', null)).output).outcome, 'RECORDED');
  const signer = rig();
  lying(signer, 'w1', recorded);
  assert.equal(w1Row((await verify(signer.as('alice'), 'alice', 'alice:1', null)).output).outcome, 'RECORDED');
});

test('The request value is persisted before the first frame, is one per run, and the retry reuses it', async () => {
  const r = rig();
  const events = r.transport.events;
  const sent: { witness: string; name: string; n: number }[] = [];
  const pad = r.net.pad('bob');
  const send = pad.send.bind(pad);
  pad.send = async (linkId, type, sealed, body) => {
    const decoded = decodeMessage(type, body);
    if (decoded.ok && (decoded.message.name === 'ATTEST_REQ' || decoded.message.name === 'VOUCH_REQ')) {
      sent.push({ witness: linkId.split('.')[1] as string, name: decoded.message.name, n: decoded.message.meta.n });
      events.push(`build:${linkId}`);
    }
    return send(linkId, type, sealed, body);
  };
  const state = r.as('bob').state as MemState;
  state.seq.req = 4;

  r.transport.dropReplyOnce.add('w1'); // w1 answers, bob sees a timeout and retries once with a new frame
  await verify(r.as('bob'), 'alice', 'alice:1', null);
  const first = sent.splice(0);
  assert.deepEqual(events.filter((e) => e.startsWith('seq:req:')), ['seq:req:5'], 'exactly one value is taken in the run');
  assert.ok(events.indexOf('seq:req:5') < events.findIndex((e) => e.startsWith('build:')), 'persisted before the first frame is built');
  assert.equal(first.filter((f) => f.witness === 'w1').length, 2, 'w1 got the request and one retry');
  assert.equal(first.length, 6);
  assert.deepEqual([...new Set(first.map((f) => f.n))], [5], 'every frame of the run, the retry included, carries the same n');
  assert.equal(state.seq.req, 5);

  state.openSession('bob:1', 'alice');
  await authCheck(r.as('bob'), 'bob:1');
  assert.deepEqual([...new Set(sent.map((f) => f.n))], [6], 'the next run takes the next value');
  assert.equal(state.seq.req, 6);
});

test('A closed session takes no request value', async () => {
  const r = rig();
  const state = r.as('bob').state as MemState;
  await authOpen(r.as('bob'), 'alice');
  await authAssert(r.as('alice'), 'bob', 'bob:1');
  assert.equal((await authCheck(r.as('bob'), 'bob:1')).output.result, 'AUTHENTICATED', 'the session is now closed');
  state.seq.req = 4;
  const posts = r.transport.posts.length;
  const checked = await authCheck(r.as('bob'), 'bob:1');
  assert.equal(checked.output.reason, 'SESSION_NOT_OPEN');
  assert.equal(state.seq.req, 4);
  assert.equal(r.transport.posts.length, posts, 'no frame was sent');
});

test('auth-open persists the session before the first frame, and stays open locally with fewer than three openings', async () => {
  const r = rig();
  const events = r.transport.events;
  for (const w of ['w1', 'w2', 'w3']) r.transport.down.add(w);
  const result = await authOpen(r.as('bob'), 'alice');
  assert.equal(result.output.opened, 2);
  assert.equal(result.positive, false);
  const firstPost = events.findIndex((e) => e.startsWith('post:'));
  assert.ok(events.indexOf('seq:session:1') < events.indexOf('open:bob:1'), 'the value is durable before the local record');
  assert.ok(events.indexOf('open:bob:1') >= 0 && events.indexOf('open:bob:1') < firstPost, 'the session is open locally before the first frame');
  assert.deepEqual(rows(result.output).map((w) => w.result), ['UNREACHABLE', 'UNREACHABLE', 'UNREACHABLE', 'OPENED', 'OPENED']);
  assert.equal(r.as('bob').state.openSessionProver('bob:1'), 'alice', 'the session stays open at the client');
  // With two openings no check of it can reach AUTHENTICATED, even though alice asserts at every witness.
  r.transport.down.clear();
  assert.equal((await authAssert(r.as('alice'), 'bob', 'bob:1')).output.recorded, 2);
  const checked = await authCheck(r.as('bob'), 'bob:1');
  assert.deepEqual([checked.output.result, checked.output.vouches], ['NOT_AUTHENTICATED', 2]);
});

test('A refused opening is shown with its reason', async () => {
  const r = rig();
  lying(r, 'w1', (request) => {
    const honest = honestAnswer(request, 'w1', 'bob');
    return { name: 'OPEN_ACK', meta: { ...(honest.meta as object), status: 'REJECTED', reason: 'SESSION_EXISTS' }, doc: none } as AnyMessage;
  });
  const result = await authOpen(r.as('bob'), 'alice');
  assert.equal(result.output.opened, 4);
  assert.deepEqual([w1Row(result.output).result, w1Row(result.output).reason], ['REJECTED', 'SESSION_EXISTS']);
  assert.equal(result.positive, true);
});

test('A redirect is not followed: the witness is UNREACHABLE and the second listener receives no request', async () => {
  const r = rig();
  let redirected = 0;
  let followed = 0;
  const target = createServer((_req, res) => {
    followed += 1;
    res.writeHead(200).end();
  });
  const targetPort = await listening(target);
  const stand = createServer((_req, res) => {
    redirected += 1;
    res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/frames` }).end();
  });
  const standPort = await listening(stand);
  try {
    const original = r.transport.post.bind(r.transport);
    // w1 is reached over real HTTP; the other four through the in-process witnesses.
    r.transport.post = async (url: string, frame: Uint8Array) =>
      url.startsWith('http://') ? fetchTransport.post(url, frame, 2000) : original(url, frame);
    const ctx = r.as('alice');
    (ctx.config.witnesses[0] as { url: string }).url = `http://127.0.0.1:${standPort}`;
    const result = await sign(ctx, 'bob', seededBytes(50, 3));
    const row = rows(result.output)[0] as { [key: string]: unknown };
    assert.deepEqual([row.id, row.result, row.hint], ['w1', 'UNREACHABLE', 'NO_RESPONSE']);
    assert.ok(redirected >= 1, 'the stand-in was contacted');
    assert.equal(followed, 0, 'the second listener received no request');
    assert.equal(result.output.recorded, 4);
  } finally {
    await Promise.all([closing(stand), closing(target)]);
  }
});

function listening(server: Server): Promise<number> {
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      done(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
}

function closing(server: Server): Promise<void> {
  return new Promise((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });
}
