// B3 smoke test against the REAL pad manager: confirms that the fake pad port the witness and client were built
// against matches the real contract. Real @chitpad/padmgr (one per party), pads from @chitpad/provision with the
// placeholder source, real witness node adapters, and the real client command line, all in one process on loopback.
// Not the B4 end-to-end test (no separate processes, a small pad, no drills).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PadManager } from '@chitpad/padmgr';
import { PlaceholderOsSource, provision, provisionCapability } from '@chitpad/provision';
import { run as chitpad } from '@chitpad/client/cli';
import { run as witnessCli } from '../../packages/witness/src/node/cli.ts';
import { FileEnrollment, FileRecordStore } from '../../packages/witness/src/node/files.ts';
import { HttpPadPort } from '../../packages/witness/src/node/http-pad.ts';
import { createWitnessServer, listen } from '../../packages/witness/src/node/server.ts';
import type { Server } from 'node:http';
import { padCall } from '../support/harness.ts';

const WITNESSES = ['w1', 'w2', 'w3', 'w4', 'w5'];
const root = mkdtempSync(join(tmpdir(), 'chitpad-b3-real-'));
const managers: PadManager[] = [];
const servers: Server[] = [];
after(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  for (const m of managers) await m.close();
  rmSync(root, { recursive: true, force: true });
});

async function cli(argv: string[]): Promise<{ code: number; json: Record<string, unknown> | null; stderr: string }> {
  let out = '';
  let err = '';
  const code = await chitpad(argv, { out: (t) => (out += t), err: (t) => (err += t) });
  return { code, json: out.startsWith('{') ? (JSON.parse(out) as Record<string, unknown>) : null, stderr: err };
}

test('sign and verify through real pad managers, and the fake matched the contract', async () => {
  const mgrDir = new Map<string, string>();
  for (const party of ['alice', 'bob', ...WITNESSES]) {
    const dataDir = join(root, `padmgr-${party}`);
    provisionCapability({ party, starts: 8, out: dataDir, sources: [new PlaceholderOsSource()] });
    const mgr = await PadManager.start({ party, dataDir, port: 0, log: () => undefined });
    managers.push(mgr);
    mgrDir.set(party, dataDir);
  }

  // Witness nodes, each on its own real pad manager.
  const witnessUrl = new Map<string, string>();
  const witnessDir = new Map<string, string>();
  for (const w of WITNESSES) {
    const dataDir = join(root, `witness-${w}`);
    witnessDir.set(w, dataDir);
    const server = createWitnessServer({
      witness: w,
      pad: new HttpPadPort(mgrDir.get(w) as string),
      records: new FileRecordStore(join(dataDir, 'records')),
      enrollment: new FileEnrollment(dataDir),
      now: () => new Date().toISOString(),
      log: () => undefined,
    });
    servers.push(server);
    witnessUrl.set(w, `http://127.0.0.1:${await listen(server, 0)}`);
  }

  // Provision ten pads (placeholder source), enroll each person with each witness, and record the links in the clients.
  const clientDir = new Map<string, string>();
  for (const person of ['alice', 'bob']) {
    const dir = join(root, `client-${person}`);
    clientDir.set(person, dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'client.json'), JSON.stringify({ party: person, padmgr_dir: mgrDir.get(person), witnesses: [] }));
    for (const w of WITNESSES) {
      const outA = join(root, 'pads', person, w, 'person');
      const outB = join(root, 'pads', person, w, 'witness');
      provision({ a: person, b: w, epoch: 1, slices: 256, outA, outB, sources: [new PlaceholderOsSource()] });
      const io = { out: () => undefined, err: () => undefined };
      assert.equal(await witnessCli(['enroll', '--data-dir', witnessDir.get(w) as string, '--padmgr-dir', mgrDir.get(w) as string, '--pad-dir', outB], io), 0);
      const added = await cli(['link', 'add', '--pad-dir', outA, '--url', witnessUrl.get(w) as string, '--data-dir', dir]);
      assert.equal(added.code, 0, `link add ${person} ${w}`);
      assert.deepEqual(added.json, { link_id: `${person}.${w}.1`, peer: w });
      // Registering the same directory again returns the existing link (the contract change of D-SLC-04 W8).
      assert.equal((await cli(['link', 'add', '--pad-dir', outA, '--data-dir', dir])).code, 0);
    }
  }

  const alice = ['--data-dir', clientDir.get('alice') as string];
  const bob = ['--data-dir', clientDir.get('bob') as string];

  const enrolled = await cli(['enroll-confirm', ...alice]);
  assert.equal(enrolled.code, 0, JSON.stringify(enrolled.json));
  assert.equal((enrolled.json?.witnesses as { enrolled: boolean }[]).filter((x) => x.enrolled).length, 5);
  assert.match(enrolled.stderr, /PLACEHOLDER ENTROPY/);
  assert.equal((await cli(['enroll-confirm', ...bob])).code, 0);

  const docPath = join(root, 'doc.bin');
  const doc = new Uint8Array(2000).map((_, i) => (i * 31 + 5) & 0xff);
  writeFileSync(docPath, doc);
  const signed = await cli(['sign', '--counterparty', 'bob', '--doc', docPath, ...alice]);
  assert.equal(signed.code, 0, JSON.stringify(signed.json));
  assert.deepEqual([signed.json?.act_id, signed.json?.recorded], ['alice:1', 5]);

  const outPath = join(root, 'out.bin');
  const verified = await cli(['verify', '--signer', 'alice', '--act', 'alice:1', '--out', outPath, ...bob]);
  assert.equal(verified.code, 0, JSON.stringify(verified.json));
  assert.deepEqual([verified.json?.result, verified.json?.receipts, verified.json?.conflict_seen], ['CONFIRMED', 5, false]);
  assert.deepEqual(new Uint8Array(readFileSync(outPath)), doc);

  const upheld = await cli(['dispute', '--signer', 'alice', '--act', 'alice:1', '--doc', docPath, ...bob]);
  assert.deepEqual([upheld.code, upheld.json?.result, upheld.json?.match], [0, 'UPHELD', 5]);

  // Contract details the fake had to guess: the listing, the replay answer and the unknown-link answer.
  const links = (await padCall(mgrDir.get('alice') as string, 'GET', '/v1/links')).json() as { links: Record<string, unknown>[] };
  const l1 = links.links.find((l) => l.link_id === 'alice.w1.1');
  assert.equal(l1?.peer, 'w1');
  assert.equal(l1?.status, 'ACTIVE');
  assert.equal(typeof l1?.tx_next, 'number');
  assert.equal(typeof l1?.rx_next, 'number');
  assert.equal(l1?.entropy_class, 'PLACEHOLDER_COMPUTATIONAL');

  const port = new HttpPadPort(mgrDir.get('alice') as string);
  const unknown = await port.send('nobody.none.1', 16, false, new Uint8Array(1));
  assert.equal(unknown.ok, false);
  assert.deepEqual([(unknown as { status: number }).status, (unknown as { code: string }).code], [404, 'UNKNOWN_LINK']);

  // A replayed witness answer: the frame alice's manager already accepted is refused with 409 STALE_COUNTER and detail.rx_next.
  const frame = await port.send('alice.w1.1', 16, false, new Uint8Array([0, 0, 0, 0]));
  assert.ok(frame.ok);
  const wPort = new HttpPadPort(mgrDir.get('w1') as string);
  assert.equal((await wPort.receive('alice.w1.1', (frame as { frame: Uint8Array }).frame)).ok, true);
  const replay = await wPort.receive('alice.w1.1', (frame as { frame: Uint8Array }).frame);
  assert.equal(replay.ok, false);
  assert.deepEqual([(replay as { status: number }).status, (replay as { code: string }).code], [409, 'STALE_COUNTER']);
  assert.equal(typeof ((replay as { detail: { rx_next?: unknown } }).detail).rx_next, 'number');
  // REQ-LNK-15: the stale answer carries the authenticated notice, which a witness hands back as its reply.
  assert.equal(typeof ((replay as { detail: { notice_frame?: unknown } }).detail).notice_frame, 'string');
});
