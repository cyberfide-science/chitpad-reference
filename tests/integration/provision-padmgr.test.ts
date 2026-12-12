// B2 integration: pads made by @chitpad/provision are used in place by two @chitpad/padmgr managers, each started
// on a data directory that holds a capability pad made by the same tool (REQ-PRV-05, REQ-PAD-10).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PLACEHOLDER_ENTROPY_WARNING } from '@chitpad/link';
import { PadManager } from '@chitpad/padmgr';
import { PlaceholderOsSource, provision, provisionCapability } from '@chitpad/provision';
import { endpointOf, padCall } from '../support/harness.ts';

const root = mkdtempSync(join(tmpdir(), 'chitpad-b2-'));
const managers: PadManager[] = [];
after(async () => {
  for (const m of managers) await m.close();
  rmSync(root, { recursive: true, force: true });
});

test('two managers exchange a tagged frame and a sealed frame over a provisioned placeholder pad', async () => {
  const outA = join(root, 'alice');
  const outB = join(root, 'w1');
  const summary = provision({ a: 'alice', b: 'w1', epoch: 1, slices: 256, outA, outB, sources: [new PlaceholderOsSource()] });
  assert.equal(summary.linkId, 'alice.w1.1');
  const padA = readFileSync(join(outA, 'a2b.pad'));
  const padB = readFileSync(join(outA, 'b2a.pad'));

  const logs: string[] = [];
  const start = async (party: string): Promise<string> => {
    const dataDir = join(root, `data-${party}`);
    provisionCapability({ party, starts: 8, out: dataDir, sources: [new PlaceholderOsSource()] });
    const mgr = await PadManager.start({ party, dataDir, port: 0, log: (l) => logs.push(l) });
    managers.push(mgr);
    return dataDir;
  };
  const A = await start('alice');
  const B = await start('w1');
  const post = (dir: string, path: string, body: Uint8Array | object): ReturnType<typeof padCall> =>
    padCall(dir, 'POST', path, { body: body instanceof Uint8Array ? body : JSON.stringify(body) });

  assert.equal((await post(A, '/v1/links', { pad_dir: outA })).status, 201);
  const regB = await post(B, '/v1/links', { pad_dir: outB });
  assert.equal(regB.status, 201);
  assert.equal((regB.json() as { warning: string }).warning, PLACEHOLDER_ENTROPY_WARNING);

  const tagged = await post(A, '/v1/links/alice.w1.1/send?type=16&sealed=0', new TextEncoder().encode('hello'));
  assert.equal(tagged.status, 200);
  assert.equal(tagged.headers['x-chitpad-reply'], endpointOf(A).reply, 'the answer carries the reply token of the manager that was asked');
  const got = await post(B, '/v1/links/alice.w1.1/receive', tagged.body);
  assert.equal(new TextDecoder().decode(got.body), 'hello');
  assert.equal(got.headers['x-chitpad-sealed'], '0');

  const body = new Uint8Array(1000).map((_, i) => (i * 7 + 3) & 0xff);
  const sealed = await post(B, '/v1/links/alice.w1.1/send?type=16&sealed=1', body);
  assert.equal(sealed.status, 200);
  assert.equal(Buffer.from(sealed.body).includes(Buffer.from(body.subarray(0, 32))), false, 'the frame does not contain the body');
  const back = await post(A, '/v1/links/alice.w1.1/receive', sealed.body);
  assert.deepEqual(back.body, body);
  assert.equal(back.headers['x-chitpad-sealed'], '1');

  // The managers' output holds the warning text and no pad window and neither token. Each manager logs the warning for
  // its capability pad at start and for the link it registers: two lines each.
  assert.equal(logs.filter((l) => l === PLACEHOLDER_ENTROPY_WARNING).length, 4);
  const text = logs.join('\n');
  for (const pad of [padA, padB]) {
    for (let i = 0; i + 16 <= pad.length; i += 8) {
      assert.equal(text.includes(pad.subarray(i, i + 16).toString('hex')), false);
    }
  }
  for (const dir of [A, B]) {
    const { call, reply } = endpointOf(dir);
    assert.equal(text.includes(call) || text.includes(reply), false, 'no token in the log');
  }
});
