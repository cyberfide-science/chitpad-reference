// REQ-WIT-03 "Pad manager refusals map to witness responses", against the REAL pad manager (the witness's own unit
// tests use a fake one). The rows the B3 smoke test did not reach: CLONE_DETECTED (without an alarm frame),
// PEER_ALARM, ERASED_SLICE, INVALID_STATE and INTERNAL. (CLONE_DETECTED with an alarm frame, and LINK_NOT_ACTIVE,
// are exercised by clone.test.ts.) One world; each test damages a different link, so they do not interfere.
import assert from 'node:assert/strict';
import { chmodSync, closeSync, openSync, readdirSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { encodeMessage } from '@chitpad/link';
import { HttpPadPort } from '../../packages/witness/src/node/http-pad.ts';
import { byOutcome, cloneLink, listLinks, makeDoc, padCall, postFrame, World } from '../support/harness.ts';

let world: World;

before(async () => {
  world = await World.create({ slices: 16 });
});
after(async () => {
  await world?.close();
});

const hello = (n: number): { type: number; body: Uint8Array } => encodeMessage({ name: 'HELLO', meta: { n }, doc: new Uint8Array(0) });

async function frameFrom(port: HttpPadPort, linkId: string, n = 1): Promise<Uint8Array> {
  const m = hello(n);
  const sent = await port.send(linkId, m.type, false, m.body);
  assert.ok(sent.ok, `frame on ${linkId}`);
  return sent.frame;
}

/** The adversary's copy of one pad directory, registered with a second manager for the same party (see cloneLink). */
async function cloneOf(party: string, padDir: string, linkId: string): Promise<HttpPadPort> {
  return (await cloneLink(world, party, padDir, linkId)).port;
}

test('CLONE_DETECTED without an alarm frame (send half exhausted) -> 423 LINK_NOT_ACTIVE', async () => {
  const LINK = 'bob.w1.1';
  const w1Url = world.witnessUrls.get('w1') as string;
  // Burn the whole send half of w1's pad manager for this link (1 + 14 slices sealed, then 1 more): 16 of 16.
  const w1 = world.padPort('w1');
  assert.ok((await w1.send(LINK, 0x10, true, new Uint8Array(32 * 14))).ok);
  assert.ok((await w1.send(LINK, 0x10, false, new Uint8Array(1))).ok);
  const exhausted = await w1.send(LINK, 0x10, false, new Uint8Array(1));
  assert.equal(exhausted.ok, false);
  assert.equal((exhausted as { code: string }).code, 'PAD_EXHAUSTED');

  const clone = await cloneOf('bob', world.padDir('bob', 'w1', 'person'), LINK);
  // The clone's frame is the first to arrive; w1 can accept it but has no slice to answer with.
  const first = await postFrame(w1Url, await frameFrom(clone, LINK));
  assert.equal(first.status, 507);
  assert.equal(first.json?.error, 'PAD_EXHAUSTED');

  // Bob's own frame at the same counter is stale; his next one exposes the fork, and there is no slice to carry an alarm.
  const bob = world.padPort('bob');
  // (A different body from the clone's: identical bodies would give identical frames and so no fork.)
  assert.equal((await postFrame(w1Url, await frameFrom(bob, LINK, 2))).status, 409);
  const fork = await postFrame(w1Url, await frameFrom(bob, LINK, 3));
  assert.equal(fork.status, 423);
  assert.equal(fork.json?.error, 'LINK_NOT_ACTIVE');
  assert.equal((await world.link('w1', LINK)).status, 'SUSPECT_CLONE');
});

test('PEER_ALARM -> 423 LINK_NOT_ACTIVE: an alarm frame from alice reaches a witness whose own pad was cloned', async () => {
  const LINK = 'alice.w1.1';
  const w1Url = world.witnessUrls.get('w1') as string;
  const clone = await cloneOf('w1', world.padDir('alice', 'w1', 'witness'), LINK);
  const alice = world.padPort('alice');
  // The clone of w1 speaks first, and alice accepts it.
  assert.ok((await alice.receive(LINK, await frameFrom(clone, LINK, 1))).ok);
  // The real w1's first frame is stale at alice; its second chains to a different predecessor: a fork, and alice raises the alarm.
  const real = world.padPort('w1');
  const stale = await alice.receive(LINK, await frameFrom(real, LINK, 2));
  assert.deepEqual([stale.ok, (stale as { code: string }).code], [false, 'STALE_COUNTER']);
  const fork = await alice.receive(LINK, await frameFrom(real, LINK, 3));
  assert.equal(fork.ok, false);
  assert.equal((fork as { code: string }).code, 'CLONE_DETECTED');
  const alarmB64 = ((fork as { detail: { alarm_frame?: string } }).detail).alarm_frame;
  assert.equal(typeof alarmB64, 'string');
  assert.equal((await world.link('alice', LINK)).status, 'SUSPECT_CLONE');

  // The alarm frame is delivered to the real w1 through its witness node: the pad manager answers PEER_ALARM.
  const delivered = await postFrame(w1Url, new Uint8Array(Buffer.from(alarmB64 as string, 'base64')));
  assert.equal(delivered.status, 423);
  assert.equal(delivered.json?.error, 'LINK_NOT_ACTIVE');
  assert.equal((await world.link('w1', LINK)).status, 'SUSPECT_CLONE');
});

test('ERASED_SLICE -> 423 LINK_NOT_ACTIVE: the witness\'s copy of the authentication slice is all zero', async () => {
  await world.killPadmgr('w2');
  const fd = openSync(join(world.padDir('alice', 'w2', 'witness'), 'a2b.pad'), 'r+');
  try {
    writeSync(fd, new Uint8Array(32), 0, 32, 0); // slice 0 of the half alice sends on
  } finally {
    closeSync(fd);
  }
  await world.restartPadmgr('w2');
  const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D.bin', makeDoc(100))]);
  const w2 = byOutcome(signed.json.witnesses, 'w2');
  assert.equal(w2.result, 'UNREACHABLE');
  assert.equal(w2.hint, 'LINK_NOT_ACTIVE');
  for (const w of ['w3', 'w4', 'w5']) assert.equal(byOutcome(signed.json.witnesses, w).result, 'RECORDED', `${w} is unaffected`);
  const link = await world.link('w2', 'alice.w2.1');
  assert.deepEqual([link.status, link.status_reason], ['LOCKED', 'ERASED_SLICE']);
  const again = await postFrame(world.witnessUrls.get('w2') as string, await frameFrom(world.padPort('alice'), 'alice.w2.1'));
  assert.equal(again.status, 423);
});

test('INVALID_STATE -> 503 PADMGR_UNAVAILABLE: the link is listed as INVALID_STATE and nothing else is damaged', async () => {
  await world.killPadmgr('w3');
  writeFileSync(join(world.padDir('alice', 'w3', 'witness'), 'state.json'), '{"format":"chitpad-st');
  await world.restartPadmgr('w3');
  const listed = (await listLinks(world.padmgrDataDir('w3'))).find((l) => l.link_id === 'alice.w3.1');
  assert.deepEqual(
    [listed?.status, listed?.tx_next, listed?.rx_next, listed?.tx_remaining, listed?.rx_remaining, listed?.rejects],
    ['INVALID_STATE', null, null, null, null, null],
  );
  const refused = await postFrame(world.witnessUrls.get('w3') as string, await frameFrom(world.padPort('alice'), 'alice.w3.1'));
  assert.equal(refused.status, 503);
  assert.equal(refused.json?.error, 'PADMGR_UNAVAILABLE');
  // The other link of the same witness works.
  const bobSigned = await world.chitpad('bob', ['enroll-confirm']);
  assert.equal(byOutcome(bobSigned.json.witnesses, 'w3').enrolled, true);
});

test('INTERNAL -> 503 PADMGR_UNAVAILABLE, and the link recovers once the fault is gone', async () => {
  const LINK = 'alice.w4.1';
  const w4Url = world.witnessUrls.get('w4') as string;
  if (process.platform !== 'win32' && process.getuid?.() === 0) assert.fail('this drill needs a non-root user: root ignores directory modes');
  const padDir = world.padDir('alice', 'w4', 'witness');
  const stateFile = join(padDir, 'state.json');
  const dirMode = statSync(padDir).mode & 0o777;
  const fileMode = statSync(stateFile).mode & 0o777;
  // The file system refuses the pad manager's durable state write (E-am1): POSIX at the temporary file, Windows at the rename.
  chmodSync(stateFile, 0o444);
  chmodSync(padDir, 0o555);
  try {
    const failed = await postFrame(w4Url, await frameFrom(world.padPort('alice'), LINK));
    assert.equal(failed.status, 503);
    assert.equal(failed.json?.error, 'PADMGR_UNAVAILABLE');
    // What the witness saw was the pad manager's own 500 INTERNAL with an empty detail (D-SLC-04 P8).
    const direct = await padCall(world.padmgrDataDir('w4'), 'POST', `/v1/links/${LINK}/receive`, { body: await frameFrom(world.padPort('alice'), LINK, 5) });
    assert.equal(direct.status, 500);
    assert.deepEqual(direct.json(), { error: 'INTERNAL', detail: {} });
    assert.deepEqual(readdirSync(padDir).filter((n) => /^state\.json\.tmp/.test(n)), [], 'the failed write leaves no temporary file');
  } finally {
    chmodSync(padDir, dirMode);
    chmodSync(stateFile, fileMode);
  }
  const link = await world.link('w4', LINK);
  assert.equal(link.status, 'ACTIVE', 'a storage fault is not a clone alarm and does not lock the link');
  const retry = await postFrame(w4Url, await frameFrom(world.padPort('alice'), LINK, 2));
  assert.equal(retry.status, 200, 'the next request on the link succeeds');
});
