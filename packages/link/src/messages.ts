// Message codec (REQ-WIT-02). One frame body is meta_len (4 bytes, big-endian) || meta (UTF-8 JSON object) || doc.
// Hand-written validation: exact key sets, exact value types, no extra keys. No hash of any kind (REQ-WIT-10).

export const MAX_META_BYTES = 4096;
export const MAX_DOC_BYTES = 16_000_000;

export const TYPE = {
  HELLO: 0x10,
  HELLO_ACK: 0x11,
  ASSENT: 0x20,
  ASSENT_ACK: 0x21,
  ATTEST_REQ: 0x22,
  ATTESTATION: 0x23,
  AUTH_ASSERT: 0x30,
  AUTH_ACK: 0x31,
  VOUCH_REQ: 0x32,
  VOUCH: 0x33,
  AUTH_OPEN: 0x34,
  OPEN_ACK: 0x35,
  REJECTED: 0x3f,
} as const;

export type MessageName = keyof typeof TYPE;

export type AssentStatus = 'RECORDED' | 'DUPLICATE' | 'CONFLICT' | 'REJECTED';
export type AttestStatus = 'RECORDED' | 'NO_RECORD';
export type AuthAckStatus = 'RECORDED' | 'REJECTED';
export type VouchStatus = 'ASSERTED' | 'NO_ASSERTION';
export type OpenAckStatus = 'OPENED' | 'REJECTED';

export interface MetaOf {
  HELLO: { n: number };
  HELLO_ACK: { n: number; witness: string };
  ASSENT: { act_id: string; signer: string; counterparty: string };
  ASSENT_ACK: { act_id: string; witness: string; status: AssentStatus; reason: string | null; rx_seq: number | null };
  ATTEST_REQ: { act_id: string; signer: string; n: number };
  ATTESTATION: {
    act_id: string;
    signer: string;
    counterparty: string;
    witness: string;
    status: AttestStatus;
    rx_seq: number | null;
    conflicts: number;
    n: number;
  };
  AUTH_ASSERT: { session: string; prover: string; verifier: string; n: number };
  AUTH_ACK: { session: string; witness: string; status: AuthAckStatus; reason: string | null; n: number };
  VOUCH_REQ: { session: string; prover: string; n: number };
  VOUCH: { session: string; prover: string; verifier: string; witness: string; status: VouchStatus; n: number };
  AUTH_OPEN: { session: string; prover: string };
  OPEN_ACK: { session: string; prover: string; witness: string; status: OpenAckStatus; reason: string | null };
  REJECTED: { witness: string; reason: string };
}

export interface Message<N extends MessageName = MessageName> {
  name: N;
  meta: MetaOf[N];
  doc: Uint8Array;
}

/** Any message, as a union over the names, so that `name` narrows `meta`. */
export type AnyMessage = { [N in MessageName]: Message<N> }[MessageName];

type Kind = 'party' | 'act' | 'session' | 'uint' | 'uint_or_null' | 'reason' | 'reason_or_null' | { enum: readonly string[] };

const SCHEMA: { [N in MessageName]: Readonly<Record<keyof MetaOf[N], Kind>> } = {
  HELLO: { n: 'uint' },
  HELLO_ACK: { n: 'uint', witness: 'party' },
  ASSENT: { act_id: 'act', signer: 'party', counterparty: 'party' },
  ASSENT_ACK: {
    act_id: 'act',
    witness: 'party',
    status: { enum: ['RECORDED', 'DUPLICATE', 'CONFLICT', 'REJECTED'] },
    reason: 'reason_or_null',
    rx_seq: 'uint_or_null',
  },
  ATTEST_REQ: { act_id: 'act', signer: 'party', n: 'uint' },
  ATTESTATION: {
    act_id: 'act',
    signer: 'party',
    counterparty: 'party',
    witness: 'party',
    status: { enum: ['RECORDED', 'NO_RECORD'] },
    rx_seq: 'uint_or_null',
    conflicts: 'uint',
    n: 'uint',
  },
  AUTH_ASSERT: { session: 'session', prover: 'party', verifier: 'party', n: 'uint' },
  AUTH_ACK: { session: 'session', witness: 'party', status: { enum: ['RECORDED', 'REJECTED'] }, reason: 'reason_or_null', n: 'uint' },
  VOUCH_REQ: { session: 'session', prover: 'party', n: 'uint' },
  VOUCH: {
    session: 'session',
    prover: 'party',
    verifier: 'party',
    witness: 'party',
    status: { enum: ['ASSERTED', 'NO_ASSERTION'] },
    n: 'uint',
  },
  AUTH_OPEN: { session: 'session', prover: 'party' },
  OPEN_ACK: {
    session: 'session',
    prover: 'party',
    witness: 'party',
    status: { enum: ['OPENED', 'REJECTED'] },
    reason: 'reason_or_null',
  },
  REJECTED: { witness: 'party', reason: 'reason' },
};

const NAME_OF_TYPE = new Map<number, MessageName>((Object.keys(TYPE) as MessageName[]).map((name) => [TYPE[name], name]));

const PARTY = /^[a-z][a-z0-9-]{0,19}$/;
const SEQ_SUFFIX = /^[0-9]{1,10}$/;
const REASON = /^[A-Z][A-Z_]{0,39}$/;

export function isParty(value: unknown): value is string {
  return typeof value === 'string' && PARTY.test(value);
}

/** `<party>:<seq>`; the same shape serves act ids and session ids. */
export function isScopedId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const at = value.indexOf(':');
  return at > 0 && PARTY.test(value.slice(0, at)) && SEQ_SUFFIX.test(value.slice(at + 1));
}

const isUint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function valid(kind: Kind, value: unknown): boolean {
  if (typeof kind === 'object') return typeof value === 'string' && kind.enum.includes(value);
  switch (kind) {
    case 'party':
      return isParty(value);
    case 'act':
    case 'session':
      return isScopedId(value);
    case 'uint':
      return isUint(value);
    case 'uint_or_null':
      return value === null || isUint(value);
    case 'reason':
      return typeof value === 'string' && REASON.test(value);
    case 'reason_or_null':
      return value === null || (typeof value === 'string' && REASON.test(value));
  }
}

/** Cross-field rules: reason is set exactly when the status is REJECTED; a document is carried only where the table says. */
function consistent(name: MessageName, meta: Record<string, unknown>, doc: Uint8Array): boolean {
  switch (name) {
    case 'ASSENT':
      return doc.length <= MAX_DOC_BYTES;
    case 'ATTESTATION':
      return meta.status === 'RECORDED' ? doc.length <= MAX_DOC_BYTES : doc.length === 0;
    case 'ASSENT_ACK':
    case 'AUTH_ACK':
    case 'OPEN_ACK':
      return (meta.status === 'REJECTED') === (meta.reason !== null) && doc.length === 0;
    default:
      return doc.length === 0;
  }
}

export type Decoded = { ok: true; message: AnyMessage } | { ok: false; reason: 'BAD_BODY' | 'UNKNOWN_TYPE' };

/** Encodes one message to its frame type and body. Throws RangeError on a message the decoder would refuse. */
export function encodeMessage(message: AnyMessage): { type: number; body: Uint8Array } {
  const meta = new TextEncoder().encode(JSON.stringify(message.meta));
  const body = new Uint8Array(4 + meta.length + message.doc.length);
  new DataView(body.buffer).setUint32(0, meta.length, false);
  body.set(meta, 4);
  body.set(message.doc, 4 + meta.length);
  const type = TYPE[message.name];
  if (!decodeMessage(type, body).ok) throw new RangeError(`invalid ${message.name} message`);
  return { type, body };
}

export function decodeMessage(type: number, body: Uint8Array): Decoded {
  const name = NAME_OF_TYPE.get(type);
  if (name === undefined) return { ok: false, reason: 'UNKNOWN_TYPE' };
  const bad: Decoded = { ok: false, reason: 'BAD_BODY' };
  if (body.length < 4) return bad;
  const metaLen = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, false);
  if (metaLen > MAX_META_BYTES || metaLen > body.length - 4) return bad;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(4, 4 + metaLen)));
  } catch {
    return bad;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return bad;
  const meta = parsed as Record<string, unknown>;
  const schema: Readonly<Record<string, Kind>> = SCHEMA[name];
  const wanted = Object.keys(schema);
  if (Object.keys(meta).length !== wanted.length) return bad;
  for (const key of wanted) {
    if (!Object.hasOwn(meta, key) || !valid(schema[key] as Kind, meta[key])) return bad;
  }
  const doc = body.slice(4 + metaLen);
  if (!consistent(name, meta, doc)) return bad;
  return { ok: true, message: { name, meta, doc } as AnyMessage };
}

/** Equality of documents is equality of length and of every byte (REQ-WIT-10). */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
