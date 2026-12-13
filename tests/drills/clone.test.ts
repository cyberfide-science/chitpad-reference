// REQ-DRL-04 as amended by D-SLC-06: a cloned pad is used. alice's pad directory for w1 is copied byte for byte while her
// pad manager is stopped; a second pad manager (the clone) registers the copy. All processes are real; the clone speaks to
// the real w1. Detection comes with the authenticated stale notice (REQ-LNK-15) on alice's first request, not on a retry.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodeMessage, encodeMessage } from '@chitpad/link';
import { byOutcome, cloneLink, documentOf, linkOf, makeDoc, postFrame, readRecordFile, World } from '../support/harness.ts';
import type { Clone, WitnessEntry } from '../support/harness.ts';

const LINK = 'alice.w1.1';

/** alice's `enroll-confirm` exits 0; on any other exit the failure carries what the command printed (D-SLC-10, QA plan item 10). */
async function enrollConfirmed(world: World): Promise<void> {
  const r = await world.chitpad('alice', ['enroll-confirm']);
  assert.equal(r.code, 0, `enroll-confirm exit ${r.code}; json ${JSON.stringify(r.json)}; stderr ${JSON.stringify(r.stderr)}`);
}

/** The clone sends w1 one ASSENT and returns w1's HTTP answer. */
async function cloneAssent(clone: Clone, w1Url: string, actId: string, doc: Uint8Array): Promise<Awaited<ReturnType<typeof postFrame>>> {
  const m = encodeMessage({ name: 'ASSENT', meta: { act_id: actId, signer: 'alice', counterparty: 'bob' }, doc });
  const sent = await clone.port.send(LINK, m.type, false, m.body);
  assert.ok(sent.ok, 'the clone\'s pad manager produced a frame');
  return await postFrame(w1Url, sent.frame);
}

test('REQ-DRL-04 Clone is flagged at the genuine holder\'s next exchange: the stale notice on the first request, then the alarm', async () => {
  const world = await World.create({ slices: 256 });
  try {
    const w1Url = world.witnessUrls.get('w1') as string;
    const clone = await cloneLink(world, 'alice', world.padDir('alice', 'w1', 'person'), 'alice-w1');

    // The clone sends w1 an ASSENT for "alice:50" with document X; w1 answers it RECORDED.
    const X = makeDoc(300, 7);
    const answered = await cloneAssent(clone, w1Url, 'alice:50', X);
    assert.equal(answered.status, 200);
    const received = await clone.port.receive(LINK, answered.body);
    assert.ok(received.ok);
    const ack = decodeMessage(received.type, received.body);
    assert.ok(ack.ok && ack.message.name === 'ASSENT_ACK');
    assert.equal((ack.message.meta as { status: string }).status, 'RECORDED');

    // Alice's own pad manager is back, and alice signs D for bob.
    const before = (await world.link('alice', LINK)).tx_next as number;
    const w1Before = (await world.link('w1', LINK)).tx_next as number;
    const signed = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D.bin', makeDoc(2000))]);

    // One frame left alice for w1: the first request is stale, and w1's notice proves the fork, so there is no retry.
    const aliceLink = await world.link('alice', LINK);
    assert.equal((aliceLink.tx_next as number) - before, 2, 'alice sent w1 her request and then the alarm frame, which is built from her next slice');
    // w1 spent one slice on the notice and one on its own alarm: alice's alarm frame chains to a frame w1 never accepted, a fork at w1 too.
    assert.equal(((await world.link('w1', LINK)).tx_next as number) - w1Before, 2, 'w1 spent a slice on the notice and a slice on its own alarm');

    // Alice's output marks the link SUSPECT_CLONE and w1 UNREACHABLE; signing still reports recorded 4 and exit 0.
    const w1 = byOutcome(signed.json.witnesses, 'w1') as WitnessEntry;
    assert.equal(w1.result, 'UNREACHABLE');
    assert.equal(w1.link_status, 'SUSPECT_CLONE');
    assert.deepEqual(signed.json.suspect_clone, [LINK]);
    assert.equal(signed.json.recorded, 4);
    assert.equal(signed.code, 0, JSON.stringify(signed.json));

    // Both pad managers report SUSPECT_CLONE for that link.
    assert.equal(aliceLink.status, 'SUSPECT_CLONE');
    assert.equal((await world.link('w1', LINK)).status, 'SUSPECT_CLONE');

    // Every later request on the link, from alice or from the clone, is refused with 423 LINK_NOT_ACTIVE.
    const aliceAgain = await world.padPort('alice').send(LINK, 0x10, false, new Uint8Array(4));
    assert.equal(aliceAgain.ok, false);
    assert.deepEqual([(aliceAgain as { status: number }).status, (aliceAgain as { code: string }).code], [423, 'LINK_NOT_ACTIVE']);
    const cloneAgain = await cloneAssent(clone, w1Url, 'alice:51', X);
    assert.equal(cloneAgain.status, 423);
    assert.equal(cloneAgain.json?.error, 'LINK_NOT_ACTIVE');
    const again = await world.chitpad('alice', ['sign', '--counterparty', 'bob', '--doc', world.writeFile('D2.bin', makeDoc(10))]);
    assert.equal(byOutcome(again.json.witnesses, 'w1').result, 'UNREACHABLE');
    assert.equal(byOutcome(again.json.witnesses, 'w1').hint, 'LINK_NOT_ACTIVE');

    // The record the clone made before the alarm still stands (OQ-SLC-06, ledger R-11).
    const kept = readRecordFile(world, 'w1', 'alice:50');
    assert.notEqual(kept, null, 'w1 still holds the act the clone recorded');
    assert.deepEqual(documentOf(kept as Uint8Array), X);
    assert.equal(readRecordFile(world, 'w2', 'alice:50'), null, 'only w1 saw the clone\'s act');
  } finally {
    await world.close();
  }
});

test('REQ-DRL-04 Clone is flagged: the wire sequence is a 200 stale notice, CLONE_DETECTED with an alarm frame at alice, then w1 stops too', async () => {
  const world = await World.create({ slices: 256 });
  try {
    const w1Url = world.witnessUrls.get('w1') as string;
    const clone = await cloneLink(world, 'alice', world.padDir('alice', 'w1', 'person'), 'alice-w1');
    assert.equal((await cloneAssent(clone, w1Url, 'alice:50', makeDoc(64))).status, 200);

    const alice = world.padPort('alice');
    const m = encodeMessage({ name: 'ASSENT', meta: { act_id: 'alice:1', signer: 'alice', counterparty: 'bob' }, doc: makeDoc(64) });
    const first = await alice.send(LINK, m.type, false, m.body);
    assert.ok(first.ok);
    const notice = await postFrame(w1Url, first.frame);
    assert.equal(notice.status, 200, 'w1 answers a stale frame with its authenticated notice, not an error');
    assert.equal(notice.json, null, 'the answer is a frame');

    // alice's pad manager judges the notice against what she sent: w1's rx_next is above her frame, and its last frame is not hers.
    const verdict = await alice.receive(LINK, notice.body);
    assert.equal(verdict.ok, false);
    assert.deepEqual([(verdict as { status: number }).status, (verdict as { code: string }).code], [409, 'CLONE_DETECTED']);
    const alarmB64 = (verdict as { detail: { alarm_frame?: unknown } }).detail.alarm_frame;
    assert.equal(typeof alarmB64, 'string', 'with an alarm frame');
    assert.equal((await world.link('alice', LINK)).status, 'SUSPECT_CLONE');

    // The alarm frame is delivered to w1. It chains to a frame w1 never accepted, so it is a fork at w1 too: w1 answers with an
    // alarm frame of its own and its link is SUSPECT_CLONE. Everything after that is refused.
    const alarmBytes = new Uint8Array(Buffer.from(alarmB64 as string, 'base64'));
    const alarm = await postFrame(w1Url, alarmBytes);
    assert.equal(alarm.status, 200);
    assert.equal(alarm.json, null, 'the answer is w1\'s own alarm frame');
    assert.equal((await world.link('w1', LINK)).status, 'SUSPECT_CLONE');
    const later = await postFrame(w1Url, alarmBytes);
    assert.deepEqual([later.status, later.json?.error], [423, 'LINK_NOT_ACTIVE']);
  } finally {
    await world.close();
  }
});

test('REQ-DRL-04 A clone with a stale counter is refused without an alarm: 200 with a stale notice, w1 reports the link ACTIVE, and the notice makes the clone\'s own pad manager report CLONE_DETECTED', async () => {
  const world = await World.create({ slices: 256 });
  try {
    const w1Url = world.witnessUrls.get('w1') as string;
    const clone = await cloneLink(world, 'alice', world.padDir('alice', 'w1', 'person'), 'alice-w1');
    // Alice sends w1 two more frames after the copy was made.
    await enrollConfirmed(world);
    await enrollConfirmed(world);
    assert.equal((await world.link('w1', LINK)).rx_next, 2);

    const answered = await cloneAssent(clone, w1Url, 'alice:50', makeDoc(64));
    assert.equal(answered.status, 200, 'a stale frame is answered with a notice');
    assert.equal(answered.json, null);
    assert.equal((await world.link('w1', LINK)).status, 'ACTIVE', 'the witness raises no alarm on a frame it cannot verify');
    assert.equal((await world.link('alice', LINK)).status, 'ACTIVE');

    // The clone's own pad manager, given the notice, finds the fork.
    const found = await clone.port.receive(LINK, answered.body);
    assert.equal(found.ok, false);
    assert.equal((found as { code: string }).code, 'CLONE_DETECTED');
    assert.equal((await linkOf(clone.dataDir, LINK)).status, 'SUSPECT_CLONE');

    // And alice carries on undisturbed.
    await enrollConfirmed(world);
  } finally {
    await world.close();
  }
});

// D-SLC-12, D3 (R1): the process id of a killed manager is given to a live process before the manager starts again. The
// restarted manager finds alice's pad lock naming a live process, serves that link no more, and `cloneLink` says so and why.
test('cloneLink names a link the restarted manager could not take back', async () => {
  const world = await World.create({ slices: 256 });
  try {
    const padDir = world.padDir('alice', 'w1', 'person');
    let injected = 0;
    let error: Error | undefined;
    try {
      await cloneLink(world, 'alice', padDir, 'alice-w1', undefined, ({ clonePid }) => {
        assert.ok(clonePid !== null, 'the clone manager has a process id');
        injected = clonePid;
        writeFileSync(join(padDir, 'lock'), String(clonePid));
      });
    } catch (e) {
      error = e as Error;
    }
    assert.ok(error !== undefined, 'cloneLink rejects');
    assert.ok(injected > 0);
    assert.match(error.message, new RegExp(`did not take back ${LINK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'it names the link');
    assert.ok(error.message.includes('link unavailable at startup (PAD_LOCKED)'), `it carries the restarted manager's stderr: ${error.message}`);
    assert.ok(error.message.includes(`"lock":"${injected}","pid":${injected},"alive":true`), `and shows the injected id as alive: ${error.message}`);
  } finally {
    await world.close();
  }
});
