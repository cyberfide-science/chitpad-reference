// Record layout in the record store (REQ-WIT-06, REQ-WIT-10). Documents are stored whole, byte for byte.
// An act record is meta_len (4 bytes, big-endian) || meta (UTF-8 JSON) || document.
import type { RecordStore } from './ports.ts';

export interface ActRecord {
  signer: string;
  counterparty: string;
  /** Per-witness sequence number of this record. */
  rx_seq: number;
  link_id: string;
  /** Counter of the frame that carried the assent. */
  counter: number;
  /** Informational wall-clock time. */
  recorded_at: string;
  doc: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export const actKey = (actId: string): string => `act/${actId}`;
export const conflictsKey = (actId: string): string => `conflicts/${actId}`;
/** One record per session at each witness, keyed by the verifier's link id (REQ-WIT-05, D-SLC-19). */
export const sessionKey = (verifierLink: string, session: string): string => `session/${verifierLink}/${session}`;

export type SessionRecord =
  | { state: 'OPEN'; prover: string }
  | { state: 'ASSERTED'; prover: string; prover_link: string }
  | { state: 'VOUCHED'; prover: string; prover_link: string; n: number };

export function encodeSession(record: SessionRecord): Uint8Array {
  return textEncoder.encode(JSON.stringify(record));
}

/** Throws on a damaged record: the store is the witness's own, so damage is a fault, not input. */
export function decodeSession(bytes: Uint8Array): SessionRecord {
  return JSON.parse(textDecoder.decode(bytes)) as SessionRecord;
}
const SEQ_KEY = 'meta/rx_seq';

export function encodeRecord(record: ActRecord): Uint8Array {
  const { doc, ...rest } = record;
  const meta = textEncoder.encode(JSON.stringify(rest));
  const out = new Uint8Array(4 + meta.length + doc.length);
  new DataView(out.buffer).setUint32(0, meta.length, false);
  out.set(meta, 4);
  out.set(doc, 4 + meta.length);
  return out;
}

/** Throws on a damaged record: the store is the witness's own, so damage is a fault, not input. */
export function decodeRecord(bytes: Uint8Array): ActRecord {
  const metaLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
  const meta = JSON.parse(textDecoder.decode(bytes.subarray(4, 4 + metaLen))) as Omit<ActRecord, 'doc'>;
  return { ...meta, doc: bytes.slice(4 + metaLen) };
}

export async function readCount(store: RecordStore, key: string): Promise<number> {
  const bytes = await store.get(key);
  return bytes === null ? 0 : Number(textDecoder.decode(bytes));
}

export async function writeCount(store: RecordStore, key: string, value: number): Promise<void> {
  await store.put(key, textEncoder.encode(String(value)));
}

/** Takes the next record sequence number and makes it durable before returning it (a crash leaves a gap, never a repeat). */
export async function nextRxSeq(store: RecordStore): Promise<number> {
  const next = (await readCount(store, SEQ_KEY)) + 1;
  await writeCount(store, SEQ_KEY, next);
  return next;
}
