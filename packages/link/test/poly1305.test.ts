// REQ-LNK-01. libsodium (sumo build) and a BigInt reference are test-only oracles (OQ-SLC-08).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import sodium from 'libsodium-wrappers-sumo';
import { poly1305 } from '../src/index.ts';
import { randomBytes, rng } from './support.ts';

const hex = (s: string): Uint8Array => {
  const clean = s.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(2 * i, 2 * i + 2), 16);
  return out;
};
const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** BigInt reference, written in the test file as REQ-LNK-01 requires. */
function poly1305Reference(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const le = (b: Uint8Array): bigint => {
    let n = 0n;
    for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i] as number);
    return n;
  };
  const p = (1n << 130n) - 5n;
  const r = le(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  const s = le(key.subarray(16, 32));
  let acc = 0n;
  for (let i = 0; i < msg.length; i += 16) {
    const chunk = msg.subarray(i, i + 16);
    const n = le(chunk) | (1n << BigInt(8 * chunk.length));
    acc = ((acc + n) * r) % p;
  }
  const t = (acc + s) & ((1n << 128n) - 1n);
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = Number((t >> BigInt(8 * i)) & 0xffn);
  return out;
}

test('REQ-LNK-01 RFC 8439 section 2.5.2 vector', () => {
  const key = hex('85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b');
  const tag = poly1305(key, new TextEncoder().encode('Cryptographic Forum Research Group'));
  assert.equal(toHex(tag), 'a8061dc1305136c6c22b8baf0c0127a9');
});

// RFC 8439 appendix A.3: the 11 Poly1305 test vectors. Keys and messages are reproduced from the RFC.
const A3_TEXT = hex(
  `41 6e 79 20 73 75 62 6d 69 73 73 69 6f 6e 20 74 6f 20 74 68 65 20 49 45 54 46 20 69 6e 74 65 6e
   64 65 64 20 62 79 20 74 68 65 20 43 6f 6e 74 72 69 62 75 74 6f 72 20 66 6f 72 20 70 75 62 6c 69
   63 61 74 69 6f 6e 20 61 73 20 61 6c 6c 20 6f 72 20 70 61 72 74 20 6f 66 20 61 6e 20 49 45 54 46
   20 49 6e 74 65 72 6e 65 74 2d 44 72 61 66 74 20 6f 72 20 52 46 43 20 61 6e 64 20 61 6e 79 20 73
   74 61 74 65 6d 65 6e 74 20 6d 61 64 65 20 77 69 74 68 69 6e 20 74 68 65 20 63 6f 6e 74 65 78 74
   20 6f 66 20 61 6e 20 49 45 54 46 20 61 63 74 69 76 69 74 79 20 69 73 20 63 6f 6e 73 69 64 65 72
   65 64 20 61 6e 20 22 49 45 54 46 20 43 6f 6e 74 72 69 62 75 74 69 6f 6e 22 2e 20 53 75 63 68 20
   73 74 61 74 65 6d 65 6e 74 73 20 69 6e 63 6c 75 64 65 20 6f 72 61 6c 20 73 74 61 74 65 6d 65 6e
   74 73 20 69 6e 20 49 45 54 46 20 73 65 73 73 69 6f 6e 73 2c 20 61 73 20 77 65 6c 6c 20 61 73 20
   77 72 69 74 74 65 6e 20 61 6e 64 20 65 6c 65 63 74 72 6f 6e 69 63 20 63 6f 6d 6d 75 6e 69 63 61
   74 69 6f 6e 73 20 6d 61 64 65 20 61 74 20 61 6e 79 20 74 69 6d 65 20 6f 72 20 70 6c 61 63 65 2c
   20 77 68 69 63 68 20 61 72 65 20 61 64 64 72 65 73 73 65 64 20 74 6f`,
);

interface Vector {
  name: string;
  key: string;
  msg: Uint8Array;
  tag: string;
}

/** RFC 8439 A.3 vectors #10 and #11: the first 32 bytes of data. */
const V10_PREFIX = 'e33594d7505e43b9' + '00'.repeat(8) + '3394d7505e4379cd' + '01' + '00'.repeat(7);
const ZERO32 = '00'.repeat(32);
const VECTORS: Vector[] = [
  { name: '#1 all zero', key: ZERO32, msg: new Uint8Array(64), tag: '00'.repeat(16) },
  {
    name: '#2 r = 0',
    key: '00'.repeat(16) + '36e5f6b5c5e06070f0efca96227a863e',
    msg: A3_TEXT,
    tag: '36e5f6b5c5e06070f0efca96227a863e',
  },
  {
    name: '#3 s = 0',
    key: '36e5f6b5c5e06070f0efca96227a863e' + '00'.repeat(16),
    msg: A3_TEXT,
    tag: 'f3477e7cd95417af89a6b8794c310cf0',
  },
  {
    name: '#4 Jabberwocky',
    key: '1c9240a5eb55d38af333888604f6b5f0473917c1402b80099dca5cbc207075c0',
    msg: hex(
      `27 54 77 61 73 20 62 72 69 6c 6c 69 67 2c 20 61 6e 64 20 74 68 65 20 73 6c 69 74 68 79 20 74 6f
       76 65 73 0a 44 69 64 20 67 79 72 65 20 61 6e 64 20 67 69 6d 62 6c 65 20 69 6e 20 74 68 65 20 77
       61 62 65 3a 0a 41 6c 6c 20 6d 69 6d 73 79 20 77 65 72 65 20 74 68 65 20 62 6f 72 6f 67 6f 76 65
       73 2c 0a 41 6e 64 20 74 68 65 20 6d 6f 6d 65 20 72 61 74 68 73 20 6f 75 74 67 72 61 62 65 2e`,
    ),
    tag: '4541669a7eaaee61e708dc7cbcc5eb62',
  },
  { name: '#5 high bit of r', key: '02' + '00'.repeat(15) + '00'.repeat(16), msg: hex('ff'.repeat(16)), tag: '03' + '00'.repeat(15) },
  { name: '#6 wraps to s', key: '02' + '00'.repeat(15) + 'ff'.repeat(16), msg: hex('02' + '00'.repeat(15)), tag: '03' + '00'.repeat(15) },
  {
    name: '#7 carry',
    key: '01' + '00'.repeat(15) + '00'.repeat(16),
    msg: hex('ff'.repeat(16) + 'f0' + 'ff'.repeat(15) + '11' + '00'.repeat(15)),
    tag: '05' + '00'.repeat(15),
  },
  {
    name: '#8 carry 2',
    key: '01' + '00'.repeat(15) + '00'.repeat(16),
    msg: hex('ff'.repeat(16) + 'fb' + 'fe'.repeat(15) + '01'.repeat(16)),
    tag: '00'.repeat(16),
  },
  {
    name: '#9 reduction',
    key: '02' + '00'.repeat(15) + '00'.repeat(16),
    msg: hex('fd' + 'ff'.repeat(15)),
    tag: 'fa' + 'ff'.repeat(15),
  },
  {
    name: '#10 reduction 2',
    key: '01' + '00'.repeat(7) + '04' + '00'.repeat(7) + '00'.repeat(16),
    msg: hex(V10_PREFIX + '00'.repeat(16) + '01' + '00'.repeat(15)),
    tag: '14' + '00'.repeat(7) + '55' + '00'.repeat(7),
  },
  {
    name: '#11 reduction 3',
    key: '01' + '00'.repeat(7) + '04' + '00'.repeat(7) + '00'.repeat(16),
    msg: hex(V10_PREFIX + '00'.repeat(16)),
    tag: '13' + '00'.repeat(15),
  },
];

test('REQ-LNK-01 RFC 8439 appendix A.3 vectors', () => {
  assert.equal(VECTORS.length, 11);
  for (const v of VECTORS) {
    assert.equal(toHex(poly1305(hex(v.key), v.msg)), v.tag, v.name);
  }
});

// CANON-0042 (D-SLC-19, lane F): ten (key, message, tag) triples whose final reduction carries out of bit 130, so the
// canonical-form passes (poly1305.ts, the carryAll calls) do real work. They were found by search with the libsodium
// oracle, not written by hand: for a random key, the last block is solved for so that the accumulator after it is
// congruent to j = 8192 * a + b modulo 2^130 - 5 (a in 1..119, b in 0..4). The limb arithmetic then leaves it at
// 2^130 - 5 + j, so the first carry pass carries out of limb 9 and re-enters limb 0 near its top. Of that search only
// a = 8, 16, 24 and 32 (b in 0..4) gave vectors that kill M1; the ten kept use all four values of a, with messages of
// 16, 32 and 48 bytes. A triple was kept only if poly1305.ts and libsodium agree and all of these mutants disagree:
//   M1: "pass < 4" changed to "pass < 1" (the canonical-form loop runs once)
//   M3: the carry out of limb 9 re-entering as "+ c * 5" in carryAll changed to "+ c * 4", "+ c", "+ c * 6" or "+ c * 0"
// Recorded as hex: key (32 bytes), message, tag (16 bytes, from libsodium).
const CARRY_VECTORS: Array<{ key: string; msg: string; tag: string }> = [
  { key: '89c1d66d3a97427dc73857d6a2726aabb51f62ac7fdc2bf73a8da9a1b5c9e98d', msg: 'd58c844bb06d0e0bc933e5e662b310d0', tag: 'b71f63ac7fdc2bf73a8da9a1b5c9e98d' },
  { key: '15417ac571ca0e4303e02a1fe0f215fd92cef91e2db5717848f3b56e1eacb757', msg: '41b3cc6999acaac99eb6dcba0361f73bb8245e03a73d1806be9db08c6916a632', tag: '92cefb1e2db5717848f3b56e1eacb757' },
  { key: 'e15642eba4ecbb618ca80d3b5f8fb94e702178ce04c7e4bdd4e125404a7d7a93', msg: '8d38b3a46ed6ec97c38421bddbdf6db2fd2507c0294153b38c7b9bab620e43b4866a884ebda1568711a4bb63d6872ceb', tag: '71217bce04c7e4bdd4e125404a7d7a93' },
  { key: 'f6c9c85b13013a408df3b987bdc48c040257734ba30583c4f74db38085b5fca3', msg: '1232176acdc525021929edc895b767a06aeec47c06302b46bcb2d9be00a363057df5051ae004db1dd5d58197e5dcfa96', tag: '0557774ba30583c4f74db38085b5fca3' },
  { key: '5610741f1ec7c9545e7f781ec111efca79ca55049f809435b30ffa15fe5e422b', msg: 'c1491d445a2c9228edcebf082df3da6e44e281be0f91a96d1b54cba01d2d16c24e6378a897674c90a49d0ae47bbba226', tag: '7cca56049f809435b30ffa15fe5e422b' },
  { key: '6de839463a177370887344558052c1e9e62675c408dad6ba3f3b37dabea51b87', msg: '9e41f8be578eb6c0260290af03ff16daa288e9fe28db9480f7565fa980c6b7a5', tag: 'e62677c408dad6ba3f3b37dabea51b87' },
  { key: '2b7fb06d1a57a8b993ee60f7d96c17b413b3236e30191ff0d548dbdb8ef85aac', msg: 'b7547cc1c63c211effc2dcfcaa888a5f5dde5f3bf6d43beb418669ff8a6a03a8002edb7a17fc0da07624aa7f7c75e4c1', tag: '14b3266e30191ff0d548dbdb8ef85aac' },
  { key: '185f6f07693da8683e0ae5bfcae7d6d5744f00f567d675e054b95e8e97dbbc10', msg: '2d1afc0f381911abfae351c2891b4ae4ccf04520c64f6b10fbdc660d818cbaae', tag: '754f04f567d675e054b95e8e97dbbc10' },
  { key: '410b156c2498b5edf77f80b257a116b72c679463b28c8475d9b10a06b0f73574', msg: '9127fb6b1e0c18d89fd336d63e7156cb', tag: '30679563b28c8475d9b10a06b0f73574' },
  { key: 'b0cb514de44ea93c56cb8f8bb59496f50a716d1df236411e8e4190138989dad9', msg: '8528b68fb9731c9aa7140e2c2bc5cd97438d60ef5ea50cc00f6b01d263046e51ad421aa316b61acd691ed70abfaa51c8', tag: '0a716f1df236411e8e4190138989dad9' },
];

test('REQ-LNK-01 ten vectors whose final reduction carries out of bit 130, against libsodium and poly1305.ts', async () => {
  await sodium.ready;
  assert.equal(CARRY_VECTORS.length, 10);
  for (const [i, v] of CARRY_VECTORS.entries()) {
    assert.equal(toHex(sodium.crypto_onetimeauth(hex(v.msg), hex(v.key))), v.tag, `libsodium, vector ${i}`);
    assert.equal(toHex(poly1305(hex(v.key), hex(v.msg))), v.tag, `poly1305.ts, vector ${i}`);
    assert.equal(toHex(poly1305Reference(hex(v.key), hex(v.msg))), v.tag, `BigInt reference, vector ${i}`);
  }
});

function pairs(): Array<{ key: Uint8Array; msg: Uint8Array }> {
  const out: Array<{ key: Uint8Array; msg: Uint8Array }> = [];
  const next = rng(20261205);
  const keyKinds = [
    () => new Uint8Array(32),
    () => new Uint8Array(32).fill(0xff),
    () => randomBytes(32, Math.floor(next() * 1e9)),
  ];
  const msgOf = (len: number, kind: number): Uint8Array => {
    if (kind === 0) return new Uint8Array(len);
    if (kind === 1) return new Uint8Array(len).fill(0xff);
    return randomBytes(len, Math.floor(next() * 1e9));
  };
  for (let len = 0; len <= 1025; len++) {
    // Rotate key and message kinds so every combination appears across the length range, plus two random-random pairs.
    out.push({ key: (keyKinds[len % 3] as () => Uint8Array)(), msg: msgOf(len, Math.floor(len / 3) % 3) });
    out.push({ key: keyKinds[2]!(), msg: msgOf(len, 2) });
    out.push({ key: keyKinds[1]!(), msg: msgOf(len, 1) });
    out.push({ key: keyKinds[2]!(), msg: msgOf(len, 1) });
    out.push({ key: keyKinds[1]!(), msg: msgOf(len, 2) });
    out.push({ key: keyKinds[0]!(), msg: msgOf(len, 2) });
    out.push({ key: keyKinds[2]!(), msg: msgOf(len, 0) });
    out.push({ key: keyKinds[2]!(), msg: msgOf(len, 2) });
    out.push({ key: keyKinds[2]!(), msg: msgOf(len, 2) });
    out.push({ key: keyKinds[1]!(), msg: msgOf(len, 0) });
  }
  for (const len of [65_535, 65_536, 65_537, 1_048_576]) {
    for (const [ki, mi] of [[2, 2], [1, 1], [0, 2], [2, 1]] as const) out.push({ key: (keyKinds[ki] as () => Uint8Array)(), msg: msgOf(len, mi) });
  }
  return out;
}

test('REQ-LNK-01 differential test against libsodium and a BigInt reference', async () => {
  await sodium.ready;
  const set = pairs();
  assert.ok(set.length >= 10_000, `only ${set.length} pairs`);
  let mismatchSodium = 0;
  let mismatchBigInt = 0;
  for (const { key, msg } of set) {
    const mine = toHex(poly1305(key, msg));
    if (mine !== toHex(sodium.crypto_onetimeauth(msg, key))) mismatchSodium++;
    // The BigInt reference is slow on the 1 MiB inputs; it still runs on every pair.
    if (mine !== toHex(poly1305Reference(key, msg))) mismatchBigInt++;
  }
  assert.equal(mismatchSodium, 0, 'libsodium mismatches');
  assert.equal(mismatchBigInt, 0, 'BigInt reference mismatches');
});

test('REQ-LNK-01 the reference agrees with the RFC vector (the oracle itself is sound)', () => {
  const key = hex('85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b');
  const tag = poly1305Reference(key, new TextEncoder().encode('Cryptographic Forum Research Group'));
  assert.equal(toHex(tag), 'a8061dc1305136c6c22b8baf0c0127a9');
});

test('REQ-LNK-01 an all-zero key gives an all-zero tag for different messages (why REQ-LNK-11 exists)', () => {
  const zero = new Uint8Array(32);
  assert.equal(toHex(poly1305(zero, new Uint8Array([1, 2, 3]))), '00'.repeat(16));
  assert.equal(toHex(poly1305(zero, new Uint8Array([9, 9]))), '00'.repeat(16));
});

test('REQ-LNK-01 rejects a key that is not 32 bytes', () => {
  assert.throws(() => poly1305(new Uint8Array(31), new Uint8Array(0)), RangeError);
});
