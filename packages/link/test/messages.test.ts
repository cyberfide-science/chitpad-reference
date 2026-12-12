// REQ-WIT-02: encode and decode round trip for every type, and strictness of the decoder.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeMessage, encodeMessage, MAX_DOC_BYTES, TYPE } from '../src/index.ts';
import type { AnyMessage } from '../src/index.ts';

const none = new Uint8Array(0);
const doc = new Uint8Array([0, 1, 2, 255, 254]);

const samples: AnyMessage[] = [
  { name: 'HELLO', meta: { n: 3 }, doc: none },
  { name: 'HELLO_ACK', meta: { n: 3, witness: 'w1' }, doc: none },
  { name: 'ASSENT', meta: { act_id: 'alice:12', signer: 'alice', counterparty: 'bob' }, doc },
  { name: 'ASSENT_ACK', meta: { act_id: 'alice:12', witness: 'w1', status: 'RECORDED', reason: null, rx_seq: 4 }, doc: none },
  { name: 'ASSENT_ACK', meta: { act_id: 'alice:12', witness: 'w1', status: 'REJECTED', reason: 'NOT_SENDER', rx_seq: null }, doc: none },
  { name: 'ATTEST_REQ', meta: { act_id: 'alice:12', signer: 'alice', n: 7 }, doc: none },
  { name: 'ATTESTATION', meta: { act_id: 'alice:12', signer: 'alice', counterparty: 'bob', witness: 'w1', status: 'RECORDED', rx_seq: 4, conflicts: 0, n: 7 }, doc },
  { name: 'ATTESTATION', meta: { act_id: 'alice:12', signer: 'alice', counterparty: 'bob', witness: 'w1', status: 'NO_RECORD', rx_seq: null, conflicts: 0, n: 7 }, doc: none },
  { name: 'AUTH_ASSERT', meta: { session: 'bob:1', prover: 'alice', verifier: 'bob', n: 8 }, doc: none },
  { name: 'AUTH_ACK', meta: { session: 'bob:1', witness: 'w1', status: 'RECORDED', reason: null, n: 8 }, doc: none },
  { name: 'VOUCH_REQ', meta: { session: 'bob:1', prover: 'alice', n: 9 }, doc: none },
  { name: 'VOUCH', meta: { session: 'bob:1', prover: 'alice', verifier: 'bob', witness: 'w1', status: 'ASSERTED', n: 9 }, doc: none },
  { name: 'AUTH_OPEN', meta: { session: 'bob:1', prover: 'alice' }, doc: none },
  { name: 'OPEN_ACK', meta: { session: 'bob:1', prover: 'alice', witness: 'w1', status: 'OPENED', reason: null }, doc: none },
  { name: 'OPEN_ACK', meta: { session: 'bob:1', prover: 'alice', witness: 'w1', status: 'REJECTED', reason: 'SESSION_EXISTS' }, doc: none },
  { name: 'REJECTED', meta: { witness: 'w1', reason: 'BAD_BODY' }, doc: none },
];

test('Encode and decode round trip for every type (all 13, with variants)', () => {
  assert.equal(new Set(samples.map((m) => m.name)).size, 13);
  for (const message of samples) {
    const { type, body } = encodeMessage(message);
    assert.equal(type, TYPE[message.name]);
    const decoded = decodeMessage(type, body);
    assert.ok(decoded.ok, message.name);
    assert.deepEqual(decoded.message, message);
  }
});

test('The body layout is meta_len (big-endian) || meta || doc', () => {
  const { body } = encodeMessage(samples[2] as AnyMessage);
  const metaLen = new DataView(body.buffer).getUint32(0, false);
  assert.equal(body.length, 4 + metaLen + doc.length);
  assert.deepEqual([...body.subarray(body.length - doc.length)], [...doc]);
  assert.equal(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + metaLen))).signer, 'alice');
});

test('The decoder refuses a wrong value type, a bad status pairing and a stray document', () => {
  const enc = (meta: unknown, extra = none) => {
    const m = new TextEncoder().encode(JSON.stringify(meta));
    const out = new Uint8Array(4 + m.length + extra.length);
    new DataView(out.buffer).setUint32(0, m.length, false);
    out.set(m, 4);
    out.set(extra, 4 + m.length);
    return out;
  };
  assert.equal(decodeMessage(0x10, enc({ n: '3' })).ok, false);
  assert.equal(decodeMessage(0x10, enc({ n: -1 })).ok, false);
  assert.equal(decodeMessage(0x10, enc({ n: 1.5 })).ok, false);
  assert.equal(decodeMessage(0x10, enc({ n: 1 }, doc)).ok, false, 'HELLO carries no document');
  assert.equal(decodeMessage(0x21, enc({ act_id: 'alice:1', witness: 'w1', status: 'RECORDED', reason: 'X', rx_seq: 1 })).ok, false);
  assert.equal(decodeMessage(0x21, enc({ act_id: 'alice:1', witness: 'w1', status: 'REJECTED', reason: null, rx_seq: null })).ok, false);
  assert.equal(decodeMessage(0x21, enc({ act_id: 'alice:1', witness: 'w1', status: 'MAYBE', reason: null, rx_seq: 1 })).ok, false);
  assert.equal(decodeMessage(0x23, enc({ act_id: 'alice:1', signer: 'alice', counterparty: 'bob', witness: 'w1', status: 'NO_RECORD', rx_seq: null, conflicts: 0, n: 1 }, doc)).ok, false);
  // D-SLC-19: the request value n is required on the three requests and their answers; the open messages carry none.
  assert.equal(decodeMessage(0x22, enc({ act_id: 'alice:1', signer: 'alice' })).ok, false, 'ATTEST_REQ without n');
  assert.equal(decodeMessage(0x30, enc({ session: 'bob:1', prover: 'alice', verifier: 'bob' })).ok, false, 'AUTH_ASSERT without n');
  assert.equal(decodeMessage(0x32, enc({ session: 'bob:1', prover: 'alice', n: -1 })).ok, false, 'VOUCH_REQ with a negative n');
  assert.equal(decodeMessage(0x34, enc({ session: 'bob:1', prover: 'alice', n: 1 })).ok, false, 'AUTH_OPEN with an n');
  assert.equal(decodeMessage(0x35, enc({ session: 'bob:1', prover: 'alice', witness: 'w1', status: 'OPENED', reason: 'X' })).ok, false, 'OPENED with a reason');
  assert.equal(decodeMessage(0x35, enc({ session: 'bob:1', prover: 'alice', witness: 'w1', status: 'REJECTED', reason: null })).ok, false, 'REJECTED without a reason');
  assert.equal(decodeMessage(0x20, enc({ act_id: 'alice:12345678901', signer: 'alice', counterparty: 'bob' })).ok, false, 'sequence of 11 digits');
  assert.equal(decodeMessage(0x20, enc({ act_id: 'alice:1', signer: 'alice', counterparty: 'a'.repeat(21) })).ok, false, 'party id of 21 characters');
  assert.deepEqual(decodeMessage(0x99, none), { ok: false, reason: 'UNKNOWN_TYPE' });
  // Invalid UTF-8 in meta.
  const bad = new Uint8Array([0, 0, 0, 2, 0xc3, 0x28]);
  assert.deepEqual(decodeMessage(0x10, bad), { ok: false, reason: 'BAD_BODY' });
});

test('The document limit is 16,000,000 bytes', () => {
  const at = { name: 'ASSENT', meta: { act_id: 'alice:1', signer: 'alice', counterparty: 'bob' }, doc: new Uint8Array(MAX_DOC_BYTES) } as const;
  assert.ok(decodeMessage(0x20, encodeMessage(at).body).ok);
  const over = { ...at, doc: new Uint8Array(MAX_DOC_BYTES + 1) };
  assert.throws(() => encodeMessage(over), RangeError);
});
