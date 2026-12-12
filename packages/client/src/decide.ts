// The three decisions (REQ-WIT-01, 05, 07, 08): pure functions of per-witness outcomes. No I/O.
// A witness contributes at most one outcome per decision, identified by the link its answer was authenticated on
// (`Vote.link`), never by the `witness` field inside the answer. The first outcome seen on a link counts.
import { sameBytes } from '@chitpad/link';

export const N_WITNESSES = 5;
/** Receipts needed to treat a signing as confirmed (D-WIT-01 properties 1, 2, 4). */
export const Q_CONFIRM = 3;
/** Vouches needed to authenticate. */
export const Q_AUTH = 3;
/** Matching answers needed to uphold a dispute (D-WIT-01 properties 3, 4). */
export const D_UPHOLD = 2;

export interface Vote<T> {
  /** The id of the link the answer arrived on. */
  link: string;
  outcome: T;
}

function onePerLink<T>(votes: readonly Vote<T>[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const vote of votes) {
    if (seen.has(vote.link)) continue;
    seen.add(vote.link);
    out.push(vote.outcome);
  }
  return out;
}

// ---- verify (REQ-WIT-07) ----

export type VerifyOutcome =
  | { kind: 'RECORDED'; doc: Uint8Array; conflicts: number }
  | { kind: 'NO_RECORD' }
  | { kind: 'UNREACHABLE' };

export interface VerifyDecision {
  result: 'CONFIRMED' | 'PENDING';
  /** Size of the counted group of byte-identical documents. */
  receipts: number;
  conflict_seen: boolean;
}

/**
 * Groups the RECORDED outcomes by document, comparing byte for byte. With `claimed`, only the group equal to it counts;
 * without, the largest group counts (the first of equals).
 */
export function decideVerify(votes: readonly Vote<VerifyOutcome>[], claimed: Uint8Array | null): VerifyDecision {
  const groups: { doc: Uint8Array; count: number }[] = [];
  let anyConflicts = false;
  for (const outcome of onePerLink(votes)) {
    if (outcome.kind !== 'RECORDED') continue;
    if (outcome.conflicts > 0) anyConflicts = true;
    const group = groups.find((g) => sameBytes(g.doc, outcome.doc));
    if (group === undefined) groups.push({ doc: outcome.doc, count: 1 });
    else group.count++;
  }
  let counted = 0;
  if (claimed !== null) {
    counted = groups.find((g) => sameBytes(g.doc, claimed))?.count ?? 0;
  } else {
    for (const g of groups) if (g.count > counted) counted = g.count;
  }
  return {
    result: counted >= Q_CONFIRM ? 'CONFIRMED' : 'PENDING',
    receipts: counted,
    conflict_seen: groups.length > 1 || anyConflicts,
  };
}

/** The document of the counted group, for `--out`: the claimed one, or the largest group's. Null when no group counts. */
export function countedDocument(votes: readonly Vote<VerifyOutcome>[], claimed: Uint8Array | null): Uint8Array | null {
  const recorded: Uint8Array[] = [];
  for (const outcome of onePerLink(votes)) if (outcome.kind === 'RECORDED') recorded.push(outcome.doc);
  if (claimed !== null) return recorded.some((d) => sameBytes(d, claimed)) ? claimed : null;
  let best: Uint8Array | null = null;
  let bestCount = 0;
  for (const doc of recorded) {
    const count = recorded.filter((d) => sameBytes(d, doc)).length;
    if (count > bestCount) {
      best = doc;
      bestCount = count;
    }
  }
  return best;
}

// ---- dispute (REQ-WIT-08) ----

export type DisputeOutcome = 'MATCH' | 'DIFFERENT' | 'NO_RECORD' | 'UNREACHABLE';

export interface DisputeDecision {
  verdict: 'UPHELD' | 'REFUTED' | 'INCONCLUSIVE';
  match: number;
  unreachable: number;
}

/** A witness's verify outcome, read against the document in dispute. */
export function disputeOutcome(outcome: VerifyOutcome, claimed: Uint8Array): DisputeOutcome {
  if (outcome.kind !== 'RECORDED') return outcome.kind;
  return sameBytes(outcome.doc, claimed) ? 'MATCH' : 'DIFFERENT';
}

export function decideDispute(votes: readonly Vote<DisputeOutcome>[]): DisputeDecision {
  let match = 0;
  let unreachable = 0;
  for (const outcome of onePerLink(votes)) {
    if (outcome === 'MATCH') match++;
    else if (outcome === 'UNREACHABLE') unreachable++;
  }
  const verdict = match >= D_UPHOLD ? 'UPHELD' : match + unreachable < D_UPHOLD ? 'REFUTED' : 'INCONCLUSIVE';
  return { verdict, match, unreachable };
}

// ---- authenticate (REQ-WIT-05) ----

export type AuthOutcome = 'ASSERTED' | 'NO_ASSERTION' | 'UNREACHABLE';

export interface AuthDecision {
  result: 'AUTHENTICATED' | 'NOT_AUTHENTICATED';
  vouches: number;
}

/** A closed or unknown session is never authenticated, whatever the witnesses say. */
export function decideAuth(votes: readonly Vote<AuthOutcome>[], sessionOpen: boolean): AuthDecision {
  let vouches = 0;
  for (const outcome of onePerLink(votes)) if (outcome === 'ASSERTED') vouches++;
  return { result: sessionOpen && vouches >= Q_AUTH ? 'AUTHENTICATED' : 'NOT_AUTHENTICATED', vouches };
}
