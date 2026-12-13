# Threat model for security scanning: chitpad-reference

Written for an automated security scanner. Every statement points to the file that makes it. Where this file and the
repository differ, the repository wins: the specs in `docs/specs/` are normative, and the ledger
`docs/specs/assumptions-ledger.md` defines what counts as a claim (README intro; SECURITY.md, "What counts as a finding").

## 1. What the system is

- **A research reference for evaluation, not for production use.** Nothing is deployed, supported or released, and it has
  not been independently reviewed or audited. "Do not use it to protect anything real, with any entropy source." (README
  status box; SECURITY.md, "Status")
- **The aim** is security that does not depend on any computation being hard (information-theoretic) (README §1):
  - one-time pads for secrecy: each link has one pad in two copies, used in 32-byte slices, one half per direction
    (README §2);
  - Wegman-Carter one-time authentication for integrity: Poly1305 keyed with fresh pad bytes for each frame, written in
    pure TypeScript without `BigInt`, with libsodium used only as a test oracle (README §1 and §4; `link-layer.md`
    D-LNK-01);
  - a witness quorum in place of signatures: 5 witnesses, 3 to confirm a signing, 3 to authenticate, 2 to uphold a
    dispute (README §2, "Witnesses, and the three thresholds"; D-WIT-01).
- **The core-path rule.** Files matching `packages/*/src/**/*.ts` may not contain a hash, a pseudo-random generator or
  public-key code. The one pinned exception is `packages/provision/src/sources/placeholder-os.ts` (ledger L-09) (README §4;
  `core-manifest.json`; `PINNED_EXCEPTION` in `tools/check-core.mjs`). It is enforced in layers: zero runtime dependencies,
  the manifest and ledger, the static checker `tools/check-core.mjs` (`npm run lint:core`), and the run-time trap
  `tools/trap-primitives.mjs`, which is the primary control against primitives that Node provides (README §4).
- **Demo pads are computational by construction.** They come from the OS generator through `node:crypto`, so no security
  bound holds for any pad this repository creates (README, "Read this first"; ledger A-01, R-01).
- **Everything runs on one machine** as local processes: 7 pad managers, 5 witness nodes, 2 client commands, 10 link pads
  and 7 capability pads (README §3).

## 2. Trust boundaries

Sources: README §4, "The pad manager and its local API"; ledger component table.

- **Pad manager (`packages/padmgr`).** The only program that opens pad files after provisioning. Its HTTP API listens on
  `127.0.0.1` only and checks every request at the door (REQ-PAD-08): `Host` must be exactly
  `127.0.0.1:<port>`; any `Origin` header, or a `Sec-Fetch-Site` other than `none`, is refused; the content type must match
  the route; no CORS header is sent.
- **Capability tokens (REQ-PAD-10).** Every route except `GET /health` needs the call token in `X-Chitpad-Call`, and every
  admitted answer carries a reply token. Both are 16-byte values drawn from a capability pad at each start and written
  only to `endpoint.json` in the pad manager's data directory.
- **Witness node.** Binds `127.0.0.1` only (`packages/witness/src/node/server.ts`, line 1). Its `/v1/frames` route takes
  frames from any local caller with no capability, because every frame is authenticated by the link it names (ledger
  R-18).
- **Clients and witness nodes never open a pad file.** They reach pads only through their own pad manager (README §4).
- **Transport** is plain HTTP on loopback, treated as a public channel, with no TLS (ledger L-15).
- **The user account is the boundary.** Any process running as the owner is inside it (ledger A-03, R-13).

## 3. Attacker models the repository assumes

Source: ledger "Threat model", restated in README §5.

- **In scope:** unlimited computation; full control of the network between every pair of processes (read, drop, delay,
  reorder, duplicate, inject); at most 1 of the 5 witnesses corrupt (Byzantine); either person corrupt, possibly colluding
  with that witness; a copy (clone) of an honest party's pad; a web page open in a browser on the party's machine
  (cross-site requests to loopback, DNS rebinding); another local user or process that cannot read the party's files.
- **Out of scope, with no claim made:** compromise of an honest party's host, OS, process memory or account; side channels
  other than tag comparison; denial of service; traffic analysis; witness independence.

## 4. In scope for findings

SECURITY.md defines a finding as either:

- a result that breaks a claim row's bound (C-01 to C-17) under that row's stated assumptions; or
- a way past a control (checker, trap, refusal, lock, capability check) that the ledger does not already concede.

Attack the design as if the pads came from a physical source (README §7). The claims and controls live in these areas:

1. **Core path code** (README §4; `core-manifest.json`):

   | Package | What it holds |
   |---|---|
   | `link` | frame format, pad XOR, Poly1305, tag comparison, send/receive engine |
   | `local` | locks, endpoint file, capability calls, durable-write helper |
   | `padmgr` | file storage and the local API |
   | `provision` | XOR combiner and entropy sources |
   | `witness` | `src/core` handler and `src/node` adapter |
   | `client` | decision rules, flows and CLI |

   A core file that gets a hash, a random value or a public-key result, passes `lint:core` and leaves the trap log empty is
   a finding (README §7, row 4).
2. **Slice reuse or exhaustion** (ledger C-04, C-07; README §2 rules table and §7 row 9; `link-layer.md` REQ-LNK-06, -07,
   -11): a crash sequence that reuses a slice or lowers a counter; a frame past the end of a half not refused
   `OUT_OF_RANGE`; a send on an exhausted half that changes state instead of failing `PAD_EXHAUSTED`; an all-zero slice
   used as a key.
3. **Tag forgery and timing** (README §7, row 5; ledger C-02, C-03, R-08): an input on which the TypeScript Poly1305
   differs from the oracles; a forgery beyond the C-02 or C-03 bounds; a measurable timing leak in `poly1305` or
   `tagsEqual`.
4. **Replay, ordering, clone detection and quorum logic** (ledger C-05, C-06, C-08 to C-12, C-15 to C-17; README §7,
   rows 2, 3 and 11): an accepted replayed or overtaken frame; an active clone undetected under C-06's conditions;
   confirmation with 2 colluders, framing with 1, or repudiation below `k - 1` issuers; false authentication with fewer
   than 3 colluders; a counted answer from an earlier run; more than `2n + 2` notice slices spent per half.
5. **Parsing of untrusted input.** Frames are parsed strictly before any pad access, with authenticated length capped at
   2^24 bytes (`link-layer.md`, REQ-LNK-03, `MAX_AUTH_BYTES`). The witness node parses a request target once
   (`witness-flows.md`, REQ-WIT-03, lane G); targets with a backslash or a percent-encoded segment are untested (README §6,
   "Test gaps").
6. **State files and durable writes.** One helper does every state write (D-SLC-19 lane E;
   `packages/local/src/durable.ts`). The counter is persisted before a slice is read, and slices are zeroed in place
   (README §2; REQ-LNK-06, REQ-PAD-03).
7. **POSIX file modes and locks** (README §8; REQ-PAD-04, REQ-PAD-09; `docs/verification/posix-run.md`): files are
   created 0600 and directories 0700; files and directories that group or others can reach are refused; each data
   directory has one process, enforced by lock files. A process that cannot read `endpoint.json` but gets a request or a
   forged answer accepted breaks C-14.
8. **Gate files and CI** (README §8, "CI"; CONTRIBUTING.md, "Files only the maintainer changes").
   `.github/workflows/gate.yml` runs with `contents: read`, actions pinned by commit SHA and `persist-credentials: false`.
   `.github/workflows/guard.yml` uses `pull_request_target`, checks out no pull-request code and refuses fork pull
   requests that touch the gate files.
9. **Build supply chain.** There are no runtime dependencies. Development dependencies are pinned by the committed
   `package-lock.json` and installed with `npm ci --ignore-scripts` (README §4 "Stack"; CONTRIBUTING.md "Dependencies";
   ledger R-19).

## 5. Out of scope, and limits the repository already states

None of the following is a finding (SECURITY.md).

- **Everything the residual rows R-01 to R-19 concede**, including: placeholder entropy voids every bound; a read-only
  clone is never detected, and a clone's first frame is accepted; tags are symmetric; JavaScript has no constant-time
  guarantee; buffers and token strings cannot be zeroed; witnesses see documents in clear; the core-path rule's limits
  (R-12: hand-written primitives, clock-derived entropy, an `http:` redirect); the pad manager API is a signing oracle for
  any process of the owner; locks are lock files judged by whether a process id is alive (R-14, R-15); OS memory can be
  copied to disk; 2^20 bad frames lock a direction (a denial of service); compromised development tools (R-19).
- **Predicting a placeholder pad** (A-01, R-01).
- **Assumptions the demo does not meet** (README status box; ledger "Assumptions"): A-01, physical entropy; A-05, erasure
  on flash, copy-on-write or journaled media; A-06, at most one corrupt witness (five processes, one operator).
- **Operational matters out of scope by decision** (README §7): hiding documents from witnesses; relay introductions; the
  registry; device ranges and hardware tokens; real entropy delivery; independent witnesses and their network; recovery
  and refill; a hardened implementation.
- **Windows** (README status box and §8; ledger A-03, R-13, R-15): no file permission is enforced and no program sets or
  checks an access list; lock sharing errors fail closed after about 1 s; the full suite is unreliable under load, so
  POSIX is the authoritative run; directories are not fsynced, so a power cut could roll back a rename (REQ-PAD-02;
  README §9, lane E).
- **Rollback or deletion of client files** such as `seq.json` and `sessions.json` is not detected (ledger A-04, C-16,
  C-17).
- **The `file:` entropy source** (README §4; REQ-PRV-03): its lock is per name, so a hard link defeats it; special files
  are not refused; zeroing is not erasure.
- **The guard** (README §8; CONTRIBUTING.md): its path pattern is case-sensitive; same-named checks from a fork's own
  workflow are untested, so the maintainer reads the guard's run itself before merging a fork pull request.
- **Test code and fixtures.** `tests/`, `tools/` and the test oracles are outside the core path and may use computational
  primitives (ledger, after the component table). `tests/support/byzantine-witness.ts` lies on purpose, and "no fault
  switch exists in product code" (README §3). Tests create placeholder pads in throwaway temp directories (README §8).
- **The test network is loopback only.** It also uses the reserved name `chitpad-probe.invalid`, which never resolves
  (`docs/verification/posix-run.md`, "Network"). The gate test clones the repository and installs from npm
  (CONTRIBUTING.md).
- **Limits no test can reach** (README §5): erasure on real flash, constant time, entropy quality, and the Windows access
  list check.

## 6. Build, test and report

- **Requirements:** Node.js 24 or later, npm and git (README §8).
- **Container:** the root `Dockerfile` builds the audit image. Its base is pinned to the `node:26` digest in
  `docs/verification/posix-run.md` (Node 26.14.0). The source tree, `.git` included because `tests/e2e/gate.test.ts` uses
  `git ls-files`, is owned by uid 1000. The build runs `npm ci --ignore-scripts`, then `npm run build`, then sets npm
  offline. Build it with `docker build -t chitpad-reference .` and test it with
  `docker run --rm --network none chitpad-reference npm test` (768 tests, 0 skipped; passes offline).
- **Gate** (README §8; CONTRIBUTING.md "The gate"):

  ```bash
  npm ci --ignore-scripts
  npm run build
  npm run typecheck
  npm run lint        # ESLint, then lint:core (tools/check-core.mjs)
  npm test            # node --test over tools/, packages/*/test and tests/
  ```

  On POSIX nothing is skipped, and after the tests `git status --porcelain` must print nothing.
  `node --test tests/e2e/trap.test.ts` runs the slice under the run-time trap.
- **Reporting** (SECURITY.md "How to report"). A finding the ledger does not concede goes through GitHub private
  vulnerability reporting, <https://github.com/cyberfide-science/chitpad-reference/security/advisories/new>; there is no
  security mailbox. Conceded items and questions about a claim go in a public issue. Include the commit tested, the claim
  or control concerned, and the smallest test that shows the problem.
