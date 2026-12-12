// REQ-SLC-04: the whole slice with real processes: seven pad managers, five witness nodes, two people.
// Also owns REQ-WIT-04 "Enrollment round trip", REQ-WIT-05 "Successful authentication", REQ-WIT-06 "Signing with all
// witnesses up", REQ-WIT-07 "Verification after signing", REQ-WIT-08 (both scenarios) and REQ-WIT-10 "Record store
// holds full documents" (traceability of witness-flows.md).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PLACEHOLDER_ENTROPY_WARNING } from '@chitpad/link';
import { documentOf, makeDoc, PEOPLE, readRecordFile, runShell, REPO, WITNESSES, World } from '../support/harness.ts';
import type { WitnessEntry } from '../support/harness.ts';

let world: World;
const doc = makeDoc(2000);
let docPath: string;
let session = '';
let actId = '';

before(async () => {
  world = await World.create({ slices: 4096 });
  docPath = world.writeFile('D.bin', doc);
});
after(async () => {
  await world?.close();
});

test('REQ-WIT-04 Enrollment round trip: enroll-confirm, five witnesses enrolled, each link at tx_next 1 and rx_next 1', async () => {
  for (const person of PEOPLE) {
    const r = await world.chitpad(person, ['enroll-confirm']);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    const entries = r.json.witnesses as WitnessEntry[];
    assert.equal(entries.length, 5);
    assert.equal(entries.filter((e) => e.enrolled === true).length, 5, `${person} enrolled with 5 witnesses`);
    for (const w of WITNESSES) {
      const link = await world.link(person, world.linkId(person, w));
      assert.deepEqual([link.tx_next, link.rx_next, link.status], [1, 1, 'ACTIVE'], `${person} with ${w}`);
    }
  }
});

test('REQ-WIT-05 Successful authentication: bob opens, alice asserts, bob checks', async () => {
  const opened = await world.chitpad('bob', ['auth-open', '--prover', 'alice']);
  assert.equal(opened.code, 0, JSON.stringify(opened.json));
  session = opened.json.session as string;
  assert.match(session, /^bob:[0-9]+$/);
  assert.equal(opened.json.opened, 5);
  assert.deepEqual(opened.json.suspect_clone, []);
  assert.deepEqual((opened.json.witnesses as WitnessEntry[]).map((e) => e.result), Array(5).fill('OPENED'));

  const asserted = await world.chitpad('alice', ['auth-assert', '--verifier', 'bob', '--session', session]);
  assert.equal(asserted.code, 0, JSON.stringify(asserted.json));
  assert.equal(asserted.json.recorded, 5);

  const checked = await world.chitpad('bob', ['auth-check', '--session', session]);
  assert.equal(checked.code, 0, JSON.stringify(checked.json));
  assert.equal(checked.json.result, 'AUTHENTICATED');
  assert.equal(checked.json.vouches, 5);
});

test('REQ-WIT-06 Signing with all witnesses up: recorded 5, exit 0, 2,000-byte document', async () => {
  const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', docPath]);
  assert.equal(signed.code, 0, JSON.stringify(signed.json));
  assert.equal(signed.json.recorded, 5);
  actId = signed.json.act_id as string;
  assert.match(actId, /^alice:[0-9]+$/);
  assert.deepEqual(signed.json.suspect_clone, []);
});

test('REQ-WIT-06 and REQ-WIT-10: each witness holds one record with the exact document, unchanged in clear on disk', () => {
  for (const w of WITNESSES) {
    const file = readRecordFile(world, w, actId);
    assert.notEqual(file, null, `${w} holds a record`);
    assert.deepEqual(documentOf(file as Uint8Array), doc, `${w} holds the 2,000 document bytes unchanged`);
    assert.equal(documentOf(file as Uint8Array).length, 2000);
  }
});

test('REQ-WIT-07 Verification after signing: CONFIRMED, receipts 5, conflict_seen false, --out file byte-identical', async () => {
  const out = join(world.root, 'files', 'F.bin');
  const verified = await world.chitpad('bob', ['verify', '--signer', 'alice', '--act', actId, '--out', out]);
  assert.equal(verified.code, 0, JSON.stringify(verified.json));
  assert.equal(verified.json.result, 'CONFIRMED');
  assert.equal(verified.json.receipts, 5);
  assert.equal(verified.json.conflict_seen, false);
  assert.deepEqual(new Uint8Array(readFileSync(out)), doc);
});

test('REQ-WIT-08 Counterparty\'s claim is upheld: bob disputes with D, UPHELD, match 5', async () => {
  const r = await world.chitpad('bob', ['dispute', '--signer', 'alice', '--act', actId, '--doc', docPath]);
  assert.equal(r.code, 0, JSON.stringify(r.json));
  assert.equal(r.json.result, 'UPHELD');
  assert.equal(r.json.match, 5);
});

test('REQ-WIT-08 Signer checks a document she never signed: REFUTED, match 0, five DIFFERENT', async () => {
  const other = world.writeFile('D2.bin', makeDoc(2000, 9));
  const r = await world.chitpad('alice', ['dispute', '--signer', 'alice', '--act', actId, '--doc', other]);
  assert.equal(r.code, 1, JSON.stringify(r.json));
  assert.equal(r.json.result, 'REFUTED');
  assert.equal(r.json.match, 0);
  const outcomes = (r.json.witnesses as WitnessEntry[]).map((e) => e.outcome);
  assert.deepEqual(outcomes, ['DIFFERENT', 'DIFFERENT', 'DIFFERENT', 'DIFFERENT', 'DIFFERENT']);
});

test('REQ-SLC-04 every pad manager stderr contains PLACEHOLDER_ENTROPY_WARNING', () => {
  assert.equal(world.padmgrs.size, 7);
  for (const [party, proc] of world.padmgrs) {
    assert.ok(proc.err.includes(PLACEHOLDER_ENTROPY_WARNING), `pad manager of ${party} printed the warning`);
  }
});

test('REQ-SLC-04 seven capability pads of 64 starts, each used once by its pad manager and zeroed where used', () => {
  const parties = [...world.padmgrs.keys()];
  assert.equal(parties.length, 7);
  for (const party of parties) {
    const dir = world.padmgrDataDir(party);
    const state = JSON.parse(readFileSync(join(dir, 'capability.json'), 'utf8')) as { format: string; starts_total: number; next: number; entropy: { class: string } };
    assert.deepEqual([state.format, state.starts_total, state.next, state.entropy.class], ['chitpad-capability/1', 64, 1, 'PLACEHOLDER_COMPUTATIONAL'], party);
    const pad = new Uint8Array(readFileSync(join(dir, 'capability.pad')));
    assert.equal(pad.length, 64 * 32, `${party}: capability.pad is 64 start slices`);
    assert.ok(pad.subarray(0, 32).every((b) => b === 0), `${party}: the start slice in use is zero on disk`);
    assert.ok(pad.subarray(32, 64).some((b) => b !== 0), `${party}: the next start slice is still there`);
  }
});

test('REQ-SLC-04 npm run lint:core exits 0 on the same commit', async () => {
  const r = await runShell('npm run lint:core', REPO);
  assert.equal(r.code, 0, r.stdout + r.stderr);
});
