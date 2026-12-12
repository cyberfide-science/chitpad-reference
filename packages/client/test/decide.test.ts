// REQ-WIT-01, 05, 07, 08: the decision functions, table by table.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  D_UPHOLD,
  decideAuth,
  decideDispute,
  decideVerify,
  N_WITNESSES,
  Q_AUTH,
  Q_CONFIRM,
} from '../src/index.ts';
import type { AuthOutcome, DisputeOutcome, Vote, VerifyOutcome } from '../src/index.ts';

const links = (outcomes: readonly unknown[]) => outcomes.map((_, i) => `alice.w${i + 1}.1`);
function votes<T>(outcomes: readonly T[]): Vote<T>[] {
  const ids = links(outcomes);
  return outcomes.map((outcome, i) => ({ link: ids[i] as string, outcome }));
}

const D = new Uint8Array([1, 2, 3, 4]);
const X = new Uint8Array([9, 9, 9, 9]);
const rec = (doc: Uint8Array, conflicts = 0): VerifyOutcome => ({ kind: 'RECORDED', doc, conflicts });
const NO: VerifyOutcome = { kind: 'NO_RECORD' };
const UN: VerifyOutcome = { kind: 'UNREACHABLE' };

test('Constants have the specified values', () => {
  assert.equal(N_WITNESSES, 5);
  assert.equal(Q_CONFIRM, 3);
  assert.equal(Q_AUTH, 3);
  assert.equal(D_UPHOLD, 2);
});

test('A witness cannot vote twice', () => {
  const twice: Vote<VerifyOutcome>[] = [
    { link: 'alice.w1.1', outcome: rec(D) },
    { link: 'alice.w1.1', outcome: rec(D) },
    { link: 'alice.w1.1', outcome: rec(D) },
  ];
  assert.deepEqual(decideVerify(twice, D), { result: 'PENDING', receipts: 1, conflict_seen: false });
  const dispute: Vote<DisputeOutcome>[] = [
    { link: 'alice.w1.1', outcome: 'MATCH' },
    { link: 'alice.w1.1', outcome: 'MATCH' },
  ];
  assert.equal(decideDispute(dispute).match, 1);
  const auth: Vote<AuthOutcome>[] = [1, 2, 3].map(() => ({ link: 'alice.w1.1', outcome: 'ASSERTED' as const }));
  assert.equal(decideAuth(auth, true).vouches, 1);
});

test('Confirmation decision (7 examples)', () => {
  const rows: [string, VerifyOutcome[], Uint8Array | null, string, number, boolean][] = [
    ['D x5', [rec(D), rec(D), rec(D), rec(D), rec(D)], D, 'CONFIRMED', 5, false],
    ['D, D, D, NO_RECORD, UNREACHABLE', [rec(D), rec(D), rec(D), NO, UN], D, 'CONFIRMED', 3, false],
    ['D, D, D, X, UNREACHABLE', [rec(D), rec(D), rec(D), rec(X), UN], D, 'CONFIRMED', 3, true],
    ['D, D, NO_RECORD, NO_RECORD, UNREACHABLE', [rec(D), rec(D), NO, NO, UN], D, 'PENDING', 2, false],
    ['D, D, X, X, X (claimed D)', [rec(D), rec(D), rec(X), rec(X), rec(X)], D, 'PENDING', 2, true],
    ['D, D, X, X, X (no claimed document)', [rec(D), rec(D), rec(X), rec(X), rec(X)], null, 'CONFIRMED', 3, true],
    ['UNREACHABLE x 5', [UN, UN, UN, UN, UN], D, 'PENDING', 0, false],
  ];
  for (const [name, outcomes, claimed, result, k, conflict] of rows) {
    assert.deepEqual(decideVerify(votes(outcomes), claimed), { result, receipts: k, conflict_seen: conflict }, name);
  }
});

test('A conflicts count above zero is a conflict even when every document agrees', () => {
  assert.equal(decideVerify(votes([rec(D, 1), rec(D), rec(D), UN, UN]), D).conflict_seen, true);
});

test('Documents differing in one byte are different', () => {
  const last = D.slice();
  last[last.length - 1] = (last[last.length - 1] ?? 0) ^ 1;
  assert.deepEqual(decideVerify(votes([rec(D), rec(D), rec(D), rec(last), rec(last)]), null), {
    result: 'CONFIRMED',
    receipts: 3,
    conflict_seen: true,
  });
  // A document that is a prefix of another is also different.
  assert.equal(decideVerify(votes([rec(D), rec(D), rec(D.slice(0, 3)), rec(D.slice(0, 3)), rec(D.slice(0, 3))]), D).receipts, 2);
});

test('Dispute decision (11 examples)', () => {
  const rows: [number, number, number, number, string][] = [
    [5, 0, 0, 0, 'UPHELD'],
    [3, 0, 1, 1, 'UPHELD'],
    [2, 0, 3, 0, 'UPHELD'],
    [2, 1, 0, 2, 'UPHELD'],
    [1, 0, 3, 1, 'INCONCLUSIVE'],
    [0, 0, 3, 2, 'INCONCLUSIVE'],
    [0, 0, 0, 5, 'INCONCLUSIVE'],
    [1, 0, 4, 0, 'REFUTED'],
    [1, 1, 3, 0, 'REFUTED'],
    [0, 0, 4, 1, 'REFUTED'],
    [0, 1, 4, 0, 'REFUTED'],
  ];
  for (const [match, different, none, unreachable, verdict] of rows) {
    const outcomes: DisputeOutcome[] = [
      ...Array<DisputeOutcome>(match).fill('MATCH'),
      ...Array<DisputeOutcome>(different).fill('DIFFERENT'),
      ...Array<DisputeOutcome>(none).fill('NO_RECORD'),
      ...Array<DisputeOutcome>(unreachable).fill('UNREACHABLE'),
    ];
    assert.deepEqual(decideDispute(votes(outcomes)), { verdict, match, unreachable }, JSON.stringify([match, different, none, unreachable]));
  }
});

test('Authentication decision (4 examples), and a closed session', () => {
  for (const [asserted, result] of [[5, 'AUTHENTICATED'], [3, 'AUTHENTICATED'], [2, 'NOT_AUTHENTICATED'], [0, 'NOT_AUTHENTICATED']] as const) {
    const outcomes: AuthOutcome[] = [
      ...Array<AuthOutcome>(asserted).fill('ASSERTED'),
      ...Array<AuthOutcome>(N_WITNESSES - asserted).fill('NO_ASSERTION'),
    ];
    assert.equal(decideAuth(votes(outcomes), true).result, result);
    assert.equal(decideAuth(votes(outcomes), true).vouches, asserted);
    assert.equal(decideAuth(votes(outcomes), false).result, 'NOT_AUTHENTICATED');
  }
});
