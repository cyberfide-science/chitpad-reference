// Test support (not core): a FAKE pad port built on the link engine over in-memory storage, and an in-process
// witness network. The real pad manager (@chitpad/padmgr) is built separately; this fake follows its API contract
// (pad-manager.md "API Contract") for status codes and error codes only. Seeded data only, so runs are reproducible.
import { createEngine, decodeMessage, encodeMessage, SLICE_BYTES } from '@chitpad/link';
import type { AnyMessage, LinkEngine, Party } from '@chitpad/link';
import { MemoryStorage } from '../../link/test/memory-storage.ts';
import { handle } from '../src/index.ts';
import type { EnrollmentTable, PadFailure, PadPort, PadReceived, PadSent, RecordStore, WitnessPorts } from '../src/index.ts';

export function seededBytes(len: number, seed: number): Uint8Array {
  let s = seed >>> 0;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

const STATUS: Record<string, number> = {
  MALFORMED: 400,
  WRONG_DIRECTION: 400,
  OUT_OF_RANGE: 400,
  BAD_TAG: 401,
  STALE_COUNTER: 409,
  STALE_NOTICE: 409,
  NOTICE_REFUSED: 409,
  CLONE_DETECTED: 409,
  PEER_ALARM: 409,
  BODY_TOO_LARGE: 413,
  LINK_NOT_ACTIVE: 423,
  ERASED_SLICE: 423,
  INVALID_STATE: 500,
  PAD_EXHAUSTED: 507,
};

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** One party's pad manager, faked: one engine per link. Counts what the real one would report. */
export class FakePad implements PadPort {
  readonly engines = new Map<string, LinkEngine>();
  readonly storages = new Map<string, MemoryStorage>();
  /** Test hook: when set, the next send on this link fails with it. */
  failNextSend = new Map<string, PadFailure>();
  readonly sendLog: { linkId: string; type: number }[] = [];

  add(linkId: string, storage: MemoryStorage): void {
    this.storages.set(linkId, storage);
    this.engines.set(linkId, createEngine(storage));
  }

  async send(linkId: string, type: number, sealed: boolean, body: Uint8Array): Promise<PadSent | PadFailure> {
    const queued = this.failNextSend.get(linkId);
    if (queued !== undefined) {
      this.failNextSend.delete(linkId);
      return queued;
    }
    const engine = this.engines.get(linkId);
    if (engine === undefined) return { ok: false, status: 404, code: 'UNKNOWN_LINK', detail: {} };
    const r = engine.send(type, sealed, body);
    this.sendLog.push({ linkId, type });
    if (r.ok) return { ok: true, frame: r.frame, counter: r.counter };
    return { ok: false, status: STATUS[r.code] ?? 500, code: r.code, detail: {} };
  }

  async receive(linkId: string, frame: Uint8Array): Promise<PadReceived | PadFailure> {
    const engine = this.engines.get(linkId);
    if (engine === undefined) return { ok: false, status: 404, code: 'UNKNOWN_LINK', detail: {} };
    const r = engine.receive(frame);
    if (r.ok) return { ok: true, type: r.type, counter: r.counter, sealed: r.sealed, gap: r.gap_slices, body: r.body };
    if (r.code === 'STALE_COUNTER') {
      return { ok: false, status: 409, code: r.code, detail: { rx_next: r.rx_next, notice_frame: r.notice === null ? null : toBase64(r.notice) } };
    }
    if (r.code === 'STALE_NOTICE') return { ok: false, status: 409, code: r.code, detail: { rx_next: r.rx_next } };
    if (r.code === 'CLONE_DETECTED') {
      return { ok: false, status: 409, code: r.code, detail: { alarm_frame: r.alarm === null ? null : toBase64(r.alarm) } };
    }
    return { ok: false, status: STATUS[r.code] ?? 500, code: r.code, detail: {} };
  }

  tx(linkId: string): number {
    return (this.storages.get(linkId) as MemoryStorage).peekState().tx.next;
  }

  rx(linkId: string): number {
    return (this.storages.get(linkId) as MemoryStorage).peekState().rx.next;
  }
}

export class MapStore implements RecordStore {
  readonly map = new Map<string, Uint8Array>();
  async get(key: string): Promise<Uint8Array | null> {
    return this.map.get(key) ?? null;
  }
  async put(key: string, value: Uint8Array): Promise<void> {
    this.map.set(key, value.slice());
  }
}

export class MapEnrollment implements EnrollmentTable {
  readonly links = new Map<string, string>();
  readonly current = new Map<string, string>();
  async personOf(linkId: string): Promise<string | null> {
    return this.links.get(linkId) ?? null;
  }
  async linkOf(person: string): Promise<string | null> {
    return this.current.get(person) ?? null;
  }
  enroll(person: string, linkId: string): void {
    this.links.set(linkId, person);
    this.current.set(person, linkId);
  }
}

export interface WitnessRig {
  ports: WitnessPorts;
  records: MapStore;
  enrollment: MapEnrollment;
  logs: string[];
}

/** People and witnesses with one link per (person, witness), every person enrolled everywhere. */
export class Network {
  readonly pads = new Map<string, FakePad>();
  readonly witnesses = new Map<string, WitnessRig>();
  private seed = 1;

  readonly people: string[];
  readonly witnessIds: string[];
  readonly slices: number;

  constructor(people: string[], witnessIds: string[], slices = 256) {
    this.people = people;
    this.witnessIds = witnessIds;
    this.slices = slices;
    for (const p of people) this.pads.set(p, new FakePad());
    for (const w of witnessIds) {
      const pad = new FakePad();
      this.pads.set(w, pad);
      const records = new MapStore();
      const enrollment = new MapEnrollment();
      const logs: string[] = [];
      this.witnesses.set(w, { ports: { witness: w, pad, records, enrollment, now: () => '2026-12-05T00:00:00Z', log: (l) => logs.push(l) }, records, enrollment, logs });
    }
    for (const p of people) for (const w of witnessIds) this.link(p, w);
  }

  linkId(person: string, witness: string, epoch = 1): string {
    return `${person}.${witness}.${epoch}`;
  }

  /** Provisions one pad as two copies and registers each with its owner. */
  link(person: string, witness: string, epoch = 1, enroll = true): void {
    const seed = this.seed++;
    const a2b = seededBytes(this.slices * SLICE_BYTES, seed * 2);
    const b2a = seededBytes(this.slices * SLICE_BYTES, seed * 2 + 1);
    for (let i = 0; i < this.slices; i++) {
      a2b[i * SLICE_BYTES] = (a2b[i * SLICE_BYTES] ?? 0) | 1;
      b2a[i * SLICE_BYTES] = (b2a[i * SLICE_BYTES] ?? 0) | 1;
    }
    const id = this.linkId(person, witness, epoch);
    const meta = (owner: Party) => ({ linkId: id, a: person, b: witness, owner, slicesPerHalf: this.slices });
    (this.pads.get(person) as FakePad).add(id, new MemoryStorage({ meta: meta('a'), a2b, b2a }));
    (this.pads.get(witness) as FakePad).add(id, new MemoryStorage({ meta: meta('b'), a2b, b2a }));
    if (enroll) (this.witnesses.get(witness) as WitnessRig).enrollment.enroll(person, id);
  }

  pad(party: string): FakePad {
    return this.pads.get(party) as FakePad;
  }

  rig(witness: string): WitnessRig {
    return this.witnesses.get(witness) as WitnessRig;
  }

  /** Posts raw frame bytes to a witness. */
  async post(witness: string, frame: Uint8Array): Promise<Response> {
    return handle(new Request('http://127.0.0.1/v1/frames', { method: 'POST', body: frame }), this.rig(witness).ports);
  }

  /** Sends one protocol message from `person` to `witness` and returns the decoded answer (or the raw refusal). */
  async ask(person: string, witness: string, message: AnyMessage): Promise<{ ok: true; message: AnyMessage } | { ok: false; status: number; error?: string }> {
    const id = this.linkId(person, witness);
    const { type, body } = encodeMessage(message);
    const sent = await this.pad(person).send(id, type, false, body);
    if (!sent.ok) throw new Error(`send failed: ${sent.code}`);
    return this.exchange(person, witness, sent.frame);
  }

  async exchange(person: string, witness: string, frame: Uint8Array): Promise<{ ok: true; message: AnyMessage } | { ok: false; status: number; error?: string }> {
    const id = this.linkId(person, witness);
    const response = await this.post(witness, frame);
    if (response.status !== 200) {
      const j = (await response.json()) as { error?: string };
      return j.error === undefined ? { ok: false, status: response.status } : { ok: false, status: response.status, error: j.error };
    }
    const received = await this.pad(person).receive(id, new Uint8Array(await response.arrayBuffer()));
    if (!received.ok) return { ok: false, status: received.status, error: received.code };
    const decoded = decodeMessage(received.type, received.body);
    if (!decoded.ok) return { ok: false, status: 0, error: decoded.reason };
    return { ok: true, message: decoded.message };
  }

  /** A raw body under a chosen type, correctly tagged by the person's pad. */
  async askRaw(person: string, witness: string, type: number, body: Uint8Array) {
    const sent = await this.pad(person).send(this.linkId(person, witness), type, false, body);
    if (!sent.ok) throw new Error(`send failed: ${sent.code}`);
    return this.exchange(person, witness, sent.frame);
  }
}

