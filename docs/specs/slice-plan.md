# Feature: Vertical Slice Plan (stack, build order, QA, review focus, gates, decisions)
**ID:** FEAT-SLC-01
**Status:** Spec Ready (amended through D-SLC-19; the open questions are listed in Open Questions below)
**Created:** 2026-12-05

## Overview

The goal is one vertical slice: two people and five witnesses enroll, authenticate, sign a document, verify it and resolve a dispute, with no computational assumption in the code path. Everything runs as local processes on one machine. No deployment and no Cloudflare. This document describes the slice as built in a private development repository (D-SLC-01); this public evaluation edition is a reviewed snapshot of it (D-SLC-18).

This document ties the other four specs together: the stack, the repository layout, the build order for `@dev-backend`, the test plan for `@qa`, the focus list for `@reviewer` and `@security`, the local gate, the places where this spec departs from the design session, and the user's decisions on the questions the spec raised.

| Spec | Covers |
|---|---|
| `assumptions-ledger.md` | Threat model, assumptions, claims with bounds, the core-path rule |
| `link-layer.md` | Frame format, one-time pad, one-time authentication, counters, replay and clone handling |
| `pad-manager.md` | Pad files, the pad manager process and API, the provisioning tool |
| `witness-flows.md` | Witness node, client, the five flows, thresholds, failure drills |

**Background, not normative:** `docs/session/design-rationale.md` (the reasoning of the design session of 2026-12-05; the transcript is not part of this edition) and the two pages in `docs/artifacts/` explain why the design looks the way it does. The specs stand on their own; no requirement is defined by pointing at the session. Where they differ, the specs win. The differences are listed in "Departures from the design session" below.

![Slice topology](../architecture/slice-topology.svg)
*Twelve local processes: seven pad managers, five witness nodes; the two clients are commands. Alice and Bob share no pad. Witnesses never talk to each other. Only a pad manager opens pad files. Source: `docs/architecture/slice-topology.mmd`, rendered with `npx --yes @mermaid-js/mermaid-cli -i docs/architecture/slice-topology.mmd -o docs/architecture/slice-topology.svg -c docs/architecture/diagrams.json -b transparent`.*

![Sign, verify, dispute](../architecture/sign-verify-dispute.svg)
*Source: `docs/architecture/sign-verify-dispute.mmd`, rendered the same way.*

## Requirements

### REQ-SLC-01: Stack
**Type:** Non-Functional
**Priority:** Must

- TypeScript, strict mode, ES modules, on Node.js 24 or later (`engines.node` is `>=24`).
- Source files use only erasable TypeScript syntax (`erasableSyntaxOnly`), so Node runs them directly. Tests run from source with the built-in runner (`node --test`) and `node:assert`. No test framework dependency.
- **Zero third-party runtime dependencies** (REQ-LED-03). This rules out Hono and Zod, which the usual backend stack would bring. HTTP serving uses `node:http`; HTTP calls use the global `fetch`; validation is hand-written.
- Development dependencies at the repository root only: `typescript` pinned to 6.x (`^6.0.3`; D-SLC-02), `@types/node`, `eslint` with `typescript-eslint`, and `libsodium-wrappers-sumo` (test oracle, OQ-SLC-08), which is added in step B1 with the first test that uses it. The lockfile is committed.
- ESLint uses the `typescript-eslint` recommended configuration only. The core-path rules are enforced by `tools/check-core.mjs`, not by ESLint rules.
- npm workspaces. Scripts are run with `npm run`.
- No `wrangler` configuration exists in the slice.

**Acceptance Criteria:**
```gherkin
Scenario: No third-party runtime dependency anywhere
  Given the repository at HEAD
  When every packages/*/package.json is read
  Then no dependencies, optionalDependencies or peerDependencies entry names a package outside @chitpad/

Scenario: Tests run from source without a build
  Given a fresh clone after "npm ci" with no dist directory
  When "npm test" runs
  Then it exits 0
```

### REQ-SLC-02: Repository layout
**Type:** Non-Functional
**Priority:** Must

```
chitpad/
  package.json            workspaces: ["packages/*"]; scripts: build, typecheck, lint, lint:core, test
  core-manifest.json      REQ-LED-02
  eslint.config.js
  tsconfig.json           one config for typecheck; allowJs and checkJs cover tools/*.mjs
  .gitattributes          "* text=auto eol=lf" and "*.pad binary"
  .gitignore              node_modules, dist, *.pad, demo and test data directories
  packages/
    link/                 @chitpad/link       pure library                         (link-layer.md)
    local/                @chitpad/local      lock files, endpoint file reader     (pad-manager.md, D-SLC-06)
    padmgr/               @chitpad/padmgr     bin: chitpad-padmgr                  (pad-manager.md)
    provision/            @chitpad/provision  bin: chitpad-provision               (pad-manager.md)
    witness/              @chitpad/witness    src/core, src/node; bin: chitpad-witness (witness-flows.md)
    client/               @chitpad/client     bin: chitpad                         (witness-flows.md)
  tools/
    check-core.mjs        the core-path checker, with check-core.test.mjs
    trap-primitives.mjs   the run-time trap (REQ-LED-08)
    posix/                the POSIX container run and its mutants (D-SLC-19, lane J1)
  tests/
    e2e/                  multi-process tests
    drills/               failure drills
    support/              test harness, including byzantine-witness.ts
  docs/
```

Each package has `src/` (core path) and `test/` (not core). Dependency direction: `link` depends on nothing; `padmgr` and `provision` depend on `link`; `witness` and `client` depend on `link` for frame parsing and for the protocol message codec (`packages/link/src/messages.ts`; D-SLC-04), and reach pads only through the pad manager's HTTP API. `local` is Node-side and depends on `link` only. `padmgr`, `provision` and `client` may import `link` and `local`. `witness` may import `link` anywhere and `local` only outside `src/core`. Nothing else is allowed. The checker enforces this as `CORE-IMPORT` (REQ-LED-04, D-SLC-06).

`packages/.gitkeep` and `tests/.gitkeep` hold those directories in git while they have no other file.

Packages are consumed as source: each `package.json` `exports` points at `./src/index.ts`, and `dist/` exists only as the output of `npm run build`. No package is published (D-SLC-01, D-SLC-18: every manifest keeps `"private": true`), so no built entry point is declared. Test support that another package's tests need (the in-memory storage of REQ-LNK-13) is imported by relative path from that package's `test/` directory, never through a package export (D-SLC-03).

**Acceptance Criteria:**
```gherkin
Scenario: Package dependency direction
  Given the repository at HEAD
  When the imports of packages/link/src are listed
  Then none refers to another @chitpad package
  And packages/witness/src and packages/client/src import nothing from @chitpad/padmgr or @chitpad/provision
  And packages/witness/src/core and packages/link/src import nothing from @chitpad/local
  And a core file that imports against the direction makes the checker exit non-zero and print "CORE-IMPORT"
```

### REQ-SLC-03: The local gate
**Type:** Non-Functional
**Priority:** Must

Four npm scripts at the repository root are the gate. All four exit 0 on a commit before that commit is handed to review, and again before it is called done. Every run that is reported names the commit SHA it ran on.

| Script | Does | Fails when |
|---|---|---|
| `npm run build` | Runs `npm run build --workspaces --if-present`: npm runs each workspace's `build` (`tsc -p tsconfig.build.json`, to `dist/` with declarations) in the order of the `packages/*` glob, skipping a package without one. `tools/build.mjs`, the wrapper of D-SLC-02 for a tree with no workspace yet, was removed by D-SLC-19 (lane C). | Any compile error |
| `npm run typecheck` | Type-checks `src`, `test`, `tests` and `tools` without emitting. `tools/*.mjs` is included through `allowJs` and `checkJs`. | Any type error |
| `npm run lint` | ESLint, then `npm run lint:core` (REQ-LED-07) | Any lint error or core-path finding |
| `npm test` | Unit tests, checker tests, end-to-end tests and drills | Any failing test |

**Acceptance Criteria:**
```gherkin
Scenario: Gate passes on a clean clone
  Given a fresh clone at the commit under test, after "npm ci"
  When "npm run build", "npm run typecheck", "npm run lint" and "npm test" are run in that order
  Then each exits 0

Scenario: No unexplained skips
  Given the output of "npm test" at the commit under test
  Then every skipped test gives one of two reasons: it can assert only on POSIX, or the platform will not create a symbolic link
  And on POSIX no test is skipped for the first reason

Scenario: Built binaries start
  Given "npm run build" has completed
  When each of the four built binaries is run with --help
  Then each exits 0 and prints its usage
```

### REQ-SLC-04: The slice runs end to end
**Type:** Functional
**Priority:** Must

One test drives the whole slice with real processes: seven pad managers, five witness nodes, and client commands for `alice` and `bob`, in a temporary directory, on ports chosen by the operating system.

**Acceptance Criteria:**
```gherkin
Scenario: Enroll, authenticate, sign, verify, dispute
  Given ten pads provisioned with --slices 4096 --source placeholder-os, one for each person and witness pair
  And seven capability pads provisioned with --capability --starts 64 --source placeholder-os, one for each pad manager
  And seven pad managers and five witness nodes running, with every pad registered and every person enrolled at every witness
  When alice and bob each run "chitpad enroll-confirm"
  Then both exit 0 with 5 witnesses enrolled
  When bob opens an authentication session for alice, alice asserts it, and bob checks it
  Then bob's result is "AUTHENTICATED"
  When alice signs a 2,000-byte document D for bob
  Then signing exits 0 with recorded 5
  When bob runs verify for that act with --out F
  Then the result is "CONFIRMED" with receipts 5 and F is byte-identical to D
  When bob runs dispute for that act with --doc D
  Then the verdict is "UPHELD" with match 5
  When alice runs dispute for that act with a different document
  Then the verdict is "REFUTED"
  And every pad manager's stderr contains PLACEHOLDER_ENTROPY_WARNING
  And "npm run lint:core" exits 0 on the same commit
```

## Component breakdown and build order

For `@dev-backend`. Each step ends with the four gate scripts passing at a named commit. Unit tests listed against a package in the traceability tables are written with the code, before or alongside it. Tests marked `@qa` are written by `@qa`.

| Step | Deliverable | Depends on | Done when |
|---|---|---|---|
| **B0** | Repository scaffold: workspaces, TypeScript, ESLint, `.gitattributes`, `.gitignore`. `tools/check-core.mjs` with its tests and probe fixtures. Empty `core-manifest.json` with the one pinned exception. | Nothing | Every REQ-LED scenario passes. The rule exists before any core file does. |
| **B1** | Adds `libsodium-wrappers-sumo` to the root development dependencies. `@chitpad/link`: constants (including `PLACEHOLDER_ENTROPY_WARNING`), frame encode and parse, `poly1305`, `tagsEqual`, XOR, the engine (`send`, `receive`, recovery) over the storage port, an in-memory storage with fault injection, kept under `packages/link/test/` as test support (D-SLC-03). | B0 | Every REQ-LNK scenario passes. Write `crash.test.ts` and the counter-order tests first. |
| **B2** | `@chitpad/padmgr`: file storage (atomic state, erasure, locks), HTTP API, `chitpad-padmgr`. `@chitpad/provision`: sources, XOR writer, verification, `chitpad-provision`. | B1 | Every REQ-PAD and REQ-PRV scenario owned by the packages passes. Two managers exchange a tagged and a sealed frame. |
| **B3** | `@chitpad/witness`: message codec, `src/core` handler, `src/node` adapter, `chitpad-witness`. `@chitpad/client`: decision functions, flows, `chitpad`. | B1 for types; B2's API contract (can be built in parallel with B2 against a fake pad port) | Every package-owned REQ-WIT scenario passes. |
| **B4** | `@qa`: `tests/e2e/`, `tests/drills/`, `tests/support/byzantine-witness.ts`. | B2, B3 | REQ-SLC-04 and every REQ-DRL scenario pass. |
| **B5** | `@reviewer`, then `@security`, against the focus list below. | B4 | No critical or high finding. |
| **B6** | The three additions the user decided on: caller capability, authenticated stale notice, one process per data directory. Eight steps, by package, in D-SLC-06. | B5 findings ruled (D-SLC-05) | Every scenario of REQ-LNK-15, REQ-PAD-10, REQ-PRV-05, REQ-WIT-11 and REQ-DRL-08 to REQ-DRL-10 passes; then `@reviewer` and `@security` again. |

B2 and B3 may run in parallel after B1. They share the pad manager API contract in `pad-manager.md`; that contract is the handshake.

## QA plan

For `@qa`.

1. **Traceability first.** Every Gherkin scenario in the four specs has a row naming its test file. A scenario without a passing test is a failure of the step that owns it.
2. **Unit level** (owned by `@dev-backend`, checked by `@qa`): Poly1305 vectors and the two differential oracles; frame parser probe table; engine step order; fork table; decision tables; provisioning XOR and refusal cases.
3. **Property level:** REQ-LNK-12's generated sequences. `@qa` adds a second generator of its own design; the invariants are "no slice index in two frames", "no frame accepted twice", "no false `SUSPECT_CLONE`".
4. **Process level:** `tests/e2e/` with real processes on OS-chosen ports in a temporary directory. Each test starts and stops what it needs and leaves no process behind.
5. **Drills:** `tests/drills/`, one file per REQ-DRL requirement. The lying witness is a separate test program holding real pads.
6. **Negative checks on the tests themselves.** For the three properties that matter most, `@qa` shows the test fails when the code is wrong, by applying each change below to a scratch copy and confirming a red run:
   - move the send-side counter write (S2) to after the slice read (S3);
   - replace `tagsEqual` with a comparison that returns at the first differing byte (the single-bit tests must still pass; this one is expected to survive, and the report says so, since timing is not observable by a functional test);
   - remove the fork check (R5).
7. **What cannot be tested and is reported as such:** erasure on real flash media; constant-time behaviour; the quality of any entropy source; the Windows access list of a data directory, which is a manual check (Pipeline Contract).
8. **D-SLC-06.** `@qa` owns the drills REQ-DRL-08 to REQ-DRL-10, the amended REQ-DRL-04 and REQ-DRL-05, the rewritten witness pad-cost test, and a second notice-aware sequence generator asserting ledger C-15. For the stale notice `@qa` repeats the three mutants named in D-SLC-06 against the real engine in a scratch copy and reports that each turns a test red.
9. **POSIX.** Every run so far was on Windows, where the permission scenarios of REQ-PAD-09 and REQ-PAD-10 are skipped. `@qa` makes the POSIX run described in the Pipeline Contract and records it; a tally from Windows is never reported as covering those scenarios. A test that can assert something only on POSIX is declared with the runner's `skip` option when the platform is not POSIX, with a reason, and never returns early as passed. On Windows such a test then shows as skipped; on POSIX it shows as run (D-SLC-08).
10. **No unexplained failure** (D-SLC-10). A test that fails in any run, by any agent, on any platform, is investigated until its cause is named with evidence: a log line, a stack, or a reproduction. It is never put down to chance, and the slice is not declared done while one is open. If the cause is in the test, `@qa` fixes the test; the fix may not loosen what the test asserts. If the cause is in the product, `@qa` reports it, with the reproduction, to the orchestrator for `@dev-backend` (and for `@architect` if a requirement must change). If it does not recur in the runs D-SLC-10 lists, `@qa` reports that as an open item with what was run. The orchestrator takes it to the user, and the slice is not declared done on `@qa`'s word alone.

## Review and security focus

For `@reviewer` and `@security`. Each item names where the rule lives.

| # | Focus | What to confirm | Requirement |
|---|---|---|---|
| 1 | Slice reuse | No path lets a slice key two frames: step order S1 to S7, strict serialization per link, no retry inside `send`, no cached slice, recovery never lowers a counter. | REQ-LNK-06, REQ-LNK-12, REQ-LNK-13 |
| 2 | Counter persistence | Temp file, fsync, rename, directory fsync where allowed. Missing or damaged state throws; no default is ever substituted. The body is released only after the receive-side write. | REQ-PAD-02, REQ-LNK-07 |
| 3 | Constant-time tag comparison | `tagsEqual` has no early exit and is the only comparison of a computed tag with a received one. No `BigInt`, no secret-dependent branch or index in `poly1305`. | REQ-LNK-01, REQ-LNK-02 |
| 4 | Erasure | Zeroing is in place and fsynced on both sides; recovery zeroes what a crash left; buffers are zero-filled; no output claims "secure" erasure; the flash caveat is in the help text. | REQ-PAD-03, REQ-PAD-07 |
| 5 | Placeholder entropy labelling | No default source. The one exception file is the only importer of `node:crypto`. The warning constant is defined once and emitted at all four surfaces. `pad.json` carries the class. | REQ-PRV-02, REQ-PAD-06, REQ-LED-06 |
| 6 | Nothing computational in the core | Manifest complete; no dependency; a hand-written hash, checksum or generator in any core file is a finding (the checker cannot see this, ledger R-12). | REQ-LED-02 to REQ-LED-05, REQ-WIT-10 |
| 7 | Unauthenticated input | No pad read for malformed or stale frames. No state change except the reject counter before a tag verifies. No alarm from unauthenticated input. A witness spends no slice on it. | REQ-LNK-03, REQ-LNK-08, REQ-WIT-03 |
| 8 | Fork check and terminal states | The table in REQ-LNK-09 is implemented exactly. `SUSPECT_CLONE` and `LOCKED` cannot be left. An all-zero slice is refused. | REQ-LNK-09 to REQ-LNK-11 |
| 9 | Thresholds | Constants in one place. Decisions are pure. One vote per link. Sender identity comes from the link, never from the body. Documents compared byte for byte. | REQ-WIT-01, REQ-WIT-06 to REQ-WIT-08 |
| 10 | Leakage | No pad bytes in logs, errors or responses. No `allocUnsafe`. Loopback binding only. | REQ-PAD-04, REQ-PAD-07 |
| 11 | Entropy handling | Sources are never stretched or reused; a file source is zeroed after reading; two copies verified by read-back. | REQ-PRV-03, REQ-PRV-04 |
| 12 | Ledger honesty | Every claim in the ledger is matched by a requirement and a test, or is listed as a non-claim. | REQ-LED-01 |
| 13 | Caller capability | Start slice persisted before use and zeroed after; tokens only in `endpoint.json` (0600), never in output; call token checked in constant time before anything but the header checks; reply token on every admitted answer and none on a refusal; callers discard an answer without it; no generator call added anywhere. | REQ-PAD-10, REQ-PRV-05 |
| 14 | Stale notice | One notice per `rx.next`, re-sent byte for byte; rebuilt when `rx.next` changes; a second `LINK_STALE` in a row refused before any pad access; the fork rule exactly as written; the alarm's counter taken only from a verified notice; skipped slices zeroed. | REQ-LNK-15 |
| 15 | One process per directory | One lock implementation, in `@chitpad/local`; no copy left in the pad manager; witness and client take their locks before reading state; the portable directories do not import the package. | REQ-PAD-04, REQ-WIT-11, REQ-LED-04 |

## Departures from the design session

| # | The session said | This spec says | Where |
|---|---|---|---|
| 1 | libsodium's one-time Poly1305 "already ships" as the authenticator. | One-time Poly1305 is the right primitive and needs no computational assumption here. **libsodium is not in the core path**; the core implements Poly1305 in TypeScript. libsodium's JavaScript build, as measured on 2026-12-05 with `libsodium-wrappers-sumo` 0.8.4 (libsodium 1.0.22), exposes the function only in its "sumo" bundle, which contains hashes, a stream cipher and public-key code, and calls the OS generator 73 times at load. It is a test-only oracle. | D-LNK-01 |
| 2 | A tag of "a couple of hundred bits"; no bound stated. | The tag is 128 bits. **The forgery bound depends on message length**: `8 * ceil(L/16) / 2^106`, which is 2^-83 at the 16 MiB cap. Attempts are capped, giving 2^-63 per link direction. | D-LNK-01, ledger C-02, C-03 |
| 3 | "A slice number that comes up twice means a copied stick." "A cloned pad is flagged on first use." | A repeated counter cannot be told from a replay, because the slice is erased. **Replays are refused silently. Clones are caught by an authenticated chain check** (each frame carries the tag of the sender's previous frame). The clone's first frame is accepted; the alarm fires at the genuine holder's next accepted frame. | REQ-LNK-08, REQ-LNK-09, ledger R-03 |
| 4 | One threshold: "five witnesses, three to confirm"; "repudiating takes corrupting n - t + 1". | **Two thresholds: 3 receipts to confirm, 2 matching answers to uphold a dispute.** With a single threshold of 3, a signer with one corrupt witness can repudiate. The price: 2 colluding witnesses can frame a signer in a dispute. | D-WIT-01; decided by the user, OQ-SLC-01 |
| 5 | A registry needs 4 of 5. | Correct, and **it applies to no flow in the slice**. It is the threshold for single-valued state, which signing is not. | D-WIT-01 |
| 6 | "No computational assumption anywhere in the path." | True of the code. **Not true of demo pads**: the placeholder entropy source is computational, and every bound is void for such a pad. | Ledger A-01, R-01 |
| 7 | Each witness "issues a receipt to the counterparty". | The counterparty fetches receipts. A receipt carries the whole document, because no digest can stand in for it. Receipts convince only their recipient. | REQ-WIT-07, ledger R-05 |
| 8 | TypeScript, with the usual stack implied. | No Hono, no Zod: zero runtime dependencies. | REQ-SLC-01; decided by the user, OQ-SLC-09 |
| 9 | "The last slices are held in reserve" (artifact). | Not implemented. The gauge and a `low` flag are. | REQ-PAD-06 |
| 10 | "Openness: the spec is published", and a final step 7 that releases the spec, the ledger and a recorded demo. | **User decision: the development repository is never made public** (D-SLC-01). The plan ends at review and security audit (B5). **A later user decision (D-SLC-18) publishes a reviewed snapshot as an evaluation edition from a new repository**, with no recorded demo and no release step. | D-SLC-01, D-SLC-18 |

## Decision D-SLC-02: rulings on step B0

Ruled 2026-12-05 by `@architect` at commit `5dad1be` on `feature/b0-scaffold`, where the four gate scripts exit 0 and 83 tests pass. Every behaviour recorded here is already implemented and tested at that commit. **This ruling obligates no source or test change.**

| # | Question from B0 | Ruling | Recorded in |
|---|---|---|---|
| 1 | TypeScript version | **Pinned to 6.x (`^6.0.3`).** TypeScript 7.0.2 cannot be used: its package ships no JavaScript compiler API, which the checker needs to read syntax trees (REQ-LED-04), and it is outside the peer range of `typescript-eslint` 8.74.0 (`>=4.8.4 <6.1.0`). A move to 7 is a spec amendment. | REQ-SLC-01, Verified facts |
| 2 | `tools/build.mjs` and `.gitkeep` files | **Accepted.** `npm run build` runs the wrapper. It builds each package under `packages/` in name order and stops at the first failure. With no package it exits 0 and says there is nothing to compile, because npm refuses `--workspaces` when no workspace exists. `packages/.gitkeep` and `tests/.gitkeep` only hold the empty directories in git. **Removed by D-SLC-19 (lane C):** the root `build` script is now `npm run build --workspaces --if-present` and `tools/build.mjs` is deleted. | REQ-SLC-02, REQ-SLC-03 |
| 3 | ESLint configuration | **Accepted:** the `typescript-eslint` recommended set and nothing else. Every core-path rule is enforced by `tools/check-core.mjs`, not by ESLint. | REQ-SLC-01 |
| 4 | `allowJs` and `checkJs` | **Accepted.** `npm run typecheck` type-checks `tools/*.mjs` along with the TypeScript sources. | REQ-SLC-03 |
| 5 | `libsodium-wrappers-sumo` not installed at B0 | **Accepted.** It is added to the root development dependencies in step B1, with the first test that uses it. | REQ-SLC-01, build order |
| 6 | Checker stricter than the spec in three places | **Accepted, and now the spec.** (a) A relative import into another package's `src` fails `CORE-IMPORT`. (b) The manifest's `format` and `core` must equal the normative values exactly, else `CORE-MANIFEST`. (c) A `@chitpad/*` import against the dependency direction fails `CORE-IMPORT`. Existing rule ids cover all three; none is added. | REQ-LED-02, REQ-LED-04, REQ-SLC-02 |
| 7 | The `Function` ban | **Value references only.** `Function` as a type annotation is allowed. | REQ-LED-05 |

## Decision D-SLC-03: rulings on step B1

Ruled 2026-12-05 by `@architect` at commit `a127f90` on `feature/b1-link`, where the four gate scripts exit 0 and 148 tests pass. Points 6, 7, 9 and 10 change a requirement and oblige a follow-up on B1; the table after this one lists every file.

| # | Question from B1 | Ruling | Recorded in | Follow-up |
|---|---|---|---|---|
| 1 | The checker tests' skeleton repository now empties the manifest's `files` map instead of copying it. | **Accepted.** The skeleton has none of the real core files, so the real map would fail every probe for an unrelated reason. No assertion changed, every other manifest field is the real one, and the real repository with its full map is still checked by "Ledger at HEAD passes". This does not weaken the gate. | REQ-LED-07 | None |
| 2 | A received frame carries another link's id. The spec named no code. | **`MALFORMED`.** Same code the pad manager API already specifies for this case. | REQ-LNK-07 (R1) | None |
| 3 | The parser accepts any `dir` byte; the engine answers `WRONG_DIRECTION`. | **Accepted.** The parser has no role to judge `dir` against. The engine rejects any `dir` other than the peer's sending direction, which covers a reflected frame and the undefined values `0x02` to `0xff`. | REQ-LNK-03, REQ-LNK-05 | One test |
| 4 | On a fork, `SUSPECT_CLONE` is written in the same atomic write as the alarm's counter (S2), not in a later write. | **Accepted, and now the rule.** It removes the moment at which the alarm's slice is spent and the link is still `ACTIVE`. | REQ-LNK-09 | None |
| 5 | After a crash before S2, the retry uses the same counter. The crash test asserts that no slice the crashed attempt read is reused. | **Confirmed.** Before S2 no slice was read and no counter moved, so there is nothing to reuse. The test also asserts that after S2 the retry starts at or above `c + k`; together these are the property. The scenario wording is corrected to say so. | REQ-LNK-12 | None |
| 6 | `rx.erased_to` lags by one frame until the next receive or recovery. | **Confirmed as designed, with one gap closed.** The lag is safe only if recovery runs after every interrupted operation. A storage call that throws without the process dying was not covered: the same engine carried on, and the next operation moved the watermark past slices that were never zeroed. **New rule: a storage failure is a crash**; the engine runs recovery before its next operation. | REQ-LNK-07, REQ-LNK-12 | Engine change, two tests |
| 7 | `MemoryStorage` lives in `packages/link/src` as a core file tagged L-16 and is exported by the package. | **Move it.** It is a test double with fault injection and back doors that return pad bytes, and it does not persist counters. The core path is what runs in production; a storage that forgets its counters must not be one import away from production code. It goes to `packages/link/test/memory-storage.ts`, leaves the package's exports and the manifest, and other packages' tests import it by relative path. | REQ-LNK-13 | Move, import lines |
| 8 | `@chitpad/link` exports `./src/index.ts` and is consumed as source. | **Confirmed.** No package is published (D-SLC-01, D-SLC-18), so no built entry point is declared. Checked: `import('@chitpad/link')` from the repository root resolves through the workspace link and loads. | REQ-SLC-02 | None |
| 9 | `send` accepts any type byte, including the reserved `0x00` to `0x0f`. | **`send` refuses the reserved range** with `RangeError`, as it already does for a value that is not a byte. Only the engine's own alarm path emits a link-layer type. The pad manager's own refusal (400 `MALFORMED`) is unchanged. On receive, only `0x01` has a link-layer meaning; other reserved types are delivered like any other frame. | REQ-LNK-06 | Engine change, one test, one test rewritten |
| 10 | A sealed send checks only the authentication slice for all-zero. | **REQ-LNK-11 is tightened: every slice read for use is checked**, on send (all `k` slices, in S3) and on receive (the authentication slice in R4, each body slice in R8). A rollback is already caught by the authentication slice, because zeroed slices form a prefix of each half; this closes the remaining case of a pad damaged in the middle, where a zero body slice would send 32 bytes in clear or return ciphertext as plaintext. | REQ-LNK-06, REQ-LNK-07, REQ-LNK-11 | Engine change, two tests |

**The pad manager API contract in `pad-manager.md` is unchanged by this ruling.** Every code used above (`MALFORMED`, `WRONG_DIRECTION`, `ERASED_SLICE`) is already in it with the same status.

### Files this decision obligates

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/link/src/engine.ts` | `@dev-backend` | (a) `send` throws `RangeError` when `type` is `0x00` to `0x0f`; the alarm path, which does not go through `send`, is unaffected. (b) S3 applies the all-zero check to each of the `k` slices read, before S4. (c) R8 applies the all-zero check to each body slice of a sealed frame before the XOR; on a hit it persists status `LOCKED` with reason `ERASED_SLICE` and returns `ERASED_SLICE` with no body. (d) When any storage-port call throws inside `send`, `receive` or recovery, the engine rethrows and runs recovery before its next `send` or `receive`. |
| `packages/link/src/memory-storage.ts` | `@dev-backend` | Moved to `packages/link/test/memory-storage.ts`. Content unchanged apart from its own import paths. |
| `packages/link/src/index.ts` | `@dev-backend` | Remove the `memory-storage.ts` export line. `MemoryStorage`, `InjectedCrash`, `FaultOp`, `FaultPhase`, `CallRecord` and `MemoryStorageInit` are no longer package exports. |
| `core-manifest.json` | `@dev-backend` | Remove the `packages/link/src/memory-storage.ts` entry from `files`. |
| `packages/link/test/support.ts`, `packages/link/test/crash.test.ts`, `packages/link/test/frame.test.ts` | `@dev-backend` | Import those six names from `./memory-storage.ts`. Import lines only; no assertion changes. |
| `packages/link/test/fork.test.ts` | `@dev-backend` | The test "a LINK_ALARM from a frame that fails tag verification changes nothing" obtains its frame through `send(TYPE_LINK_ALARM, ...)`, which point 9 now refuses. Rewrite it to build the alarm-typed frame with `encodeFrame` (type `0x01`, the peer's direction, counter at the receiver's `rx.next`, an arbitrary tag) and rename it "a hand-built LINK_ALARM frame with a wrong tag is BAD_TAG and changes nothing". Same two assertions. It maps to no Gherkin scenario. |
| `packages/link/test/engine.test.ts` | `@dev-backend` | Add four tests, one per new scenario: "Undefined direction value is rejected" (REQ-LNK-05), "Reserved type is refused" (REQ-LNK-06), "Zeroed body slice on send is caught" and "Zeroed body slice on receive is caught" (REQ-LNK-11). No existing test in this file changes. |
| `packages/link/test/crash.test.ts` | `@dev-backend` | Add the two cases of "Storage failure without a restart is recovered before the next operation" (REQ-LNK-12). Apart from the import line above, no existing test changes; the existing crash tests create a fresh engine and stay valid. |

Explicitly unaffected: `tools/check-core.mjs` and `tools/check-core.test.mjs` (neither names the moved file or its exports; searched at `a127f90`); `packages/link/test/poly1305.test.ts` and `packages/link/test/tags-equal.test.ts`. No test in another package references the moved names at `a127f90`. Steps B2 and B3, being built in parallel, import the in-memory storage from `packages/link/test/memory-storage.ts` by relative path if they use it.

Acceptance for the follow-up: the four gate scripts exit 0 at the follow-up commit, run over the whole workspace, and `npm run lint:core` reports no `CORE-MANIFEST` finding.

## Decision D-SLC-04: rulings on steps B2 and B3

Ruled 2026-12-05 by `@architect`. B3 was read at `c53b856` (`feature/b3-witness`) and B2 at `4852db8` (`feature/b2-padmgr`); both were built on `a127f90`, before the B1 follow-up (`52aa275`). The tables after the rulings list every file to change, by branch.

**This ruling changes the pad manager API contract in three places**, all additive except the first: registering the same directory again now succeeds (W8); a link with unusable state is listed with status `INVALID_STATE` and null counters (P1); and the codes `NOT_FOUND`, `METHOD_NOT_ALLOWED` and `INTERNAL` are named (P4, W3).

### Witness and client (B3)

| # | Question | Ruling | Recorded in |
|---|---|---|---|
| W1 | The client needs the message codec but may import only `@chitpad/link`. The developer kept two byte-identical copies with a drift test. | **One copy, in `@chitpad/link`.** REQ-SLC-02 already said witness and client take "message constants and types" from `link`. The codec moves to `packages/link/src/messages.ts`; both packages import it from `@chitpad/link`; the two copies and the drift test go. Not chosen: keeping two copies of validation code in the core path, or letting the client import the witness package. | REQ-WIT-02, REQ-SLC-02, ledger L-04 |
| W2 | REQ-WIT-07 said a `RECORDED` answer counts when `counterparty` is the client's party. The signer's own dispute then never counts. | **A `RECORDED` answer counts when the client is the requested signer or the answer's `counterparty`.** As built. | REQ-WIT-07 |
| W3 | The witness's mapping of pad manager refusals was not in the contract. | **Accepted as built and now in the contract**: `PEER_ALARM`, `ERASED_SLICE`, `LINK_NOT_ACTIVE` answer 423 `LINK_NOT_ACTIVE`; a fork with an alarm frame answers 200 with that frame, without one 423; a pad manager that is unreachable or answers anything else (`UNKNOWN_LINK`, `INVALID_STATE`, `INTERNAL`) answers 503 `PADMGR_UNAVAILABLE`. | REQ-WIT-03, witness API |
| W4 | `rx_seq` was undefined. | **A per-witness count of records, starting at 1, made durable before the record is written.** A crash leaves a gap, never a repeat. As built. | REQ-WIT-06 |
| W5 | Output keys: `result` or `outcome`; `dispute` prints `result` and `verdict`; a `suspect_clone` list. | **Top-level key `result` on `auth-check`, `verify` and `dispute`. `verdict` is removed from the output.** Per witness: `result` where the witness acknowledges (`auth-assert`, `sign`), `outcome` where the client classifies an answer (`auth-check`, `verify`, `dispute`). `suspect_clone` (list of link ids) is accepted. | Client commands table |
| W6 | Reason codes `BAD_SESSION`, `UNKNOWN_VERIFIER`, `SESSION_NOT_OPEN`. | **Accepted.** The first two are `AUTH_ACK` refusals; the third is the client's own reason when a session is closed or unknown. | REQ-WIT-05 |
| W7 | State files `enrollment.json`, `records/`, `sessions.json`; a later enrollment drops the earlier link. | **Files accepted. Replacement is by epoch only**: a higher epoch replaces, the same link again is a no-op, a lower epoch is refused (`OLDER_EPOCH`). As built, any enrollment replaces, so an old stick enrolled by mistake would silently displace the live link. | REQ-WIT-04, "State on disk" |
| W8 | `link add --url`, and a failed `link add` leaving a registered pad so that the retry fails with `LINK_EXISTS`. | **`--url` is the witness node's base URL; it is validated before any request.** The stuck retry is a contract defect, shared by `chitpad-witness enroll`: both register the pad and then write their own table, and the first step could not be repeated. **Registering the same directory again now returns the existing link** (pad manager, 200). `LINK_EXISTS` remains for a different directory carrying an already registered link id. | REQ-WIT-04, REQ-PAD-05 |
| W9 | `auth-check` on a closed or unknown session answers without contacting witnesses. | **Accepted.** No pad is spent on a question whose answer is fixed. | REQ-WIT-05 |

### Pad manager and provisioning (B2)

| # | Question | Ruling | Recorded in |
|---|---|---|---|
| P1 | A link with a bad `state.json` is listed with status `INVALID_STATE` and null numeric fields; `send` and `receive` answer 500 `INVALID_STATE`. | **Accepted.** Hiding the link would hide the fault. Callers must treat `tx_next`, `rx_next`, `tx_remaining`, `rx_remaining` and `rejects` as number or null. | REQ-PAD-02, REQ-PAD-06, pad manager API |
| P2 | The placeholder warning is also logged when a placeholder link is registered at run time. | **Accepted.** The rule is "each time such a link is loaded", at startup or through the API. | REQ-PAD-06, REQ-PRV-02 |
| P3 | At startup a link with bad state still loads; a link with a bad `pad.json`, wrong file sizes or a held lock is logged and skipped. | **Accepted, with one correction: a skipped directory stays in `links.json`.** As built, the next registration rewrites `links.json` from the loaded links only, so a link skipped once (a lock held at that moment, for instance) is silently forgotten. | REQ-PAD-04 |
| P4 | Routes answer 404 `NOT_FOUND` and 405 `METHOD_NOT_ALLOWED`, which the contract did not name. | **Accepted and added**, for the pad manager and the witness node. | Both API contracts |
| P5 | The frame's link id is compared with the path only when the frame parses. | **Confirmed.** A frame that does not parse is `MALFORMED` from the engine; the status and code are the same either way. | Pad manager API |
| P6 | `node:net` is not on the built-in allowlist; the pad manager typed the listening address locally. | **Accepted.** The allowlist is unchanged. | None |
| P7 | The file source opens its file on first read; a missing or unreadable file exits 3; after a failure the tool deletes the files it created and leaves empty directories. | **Accepted.** An empty directory is a valid output location for the retry. One consequence is now stated: the file must be writable, because consumed bytes are zeroed, so a hardware generator is used through a dump of its output, not as a read-only device. | REQ-PRV-02, REQ-PRV-03 |
| P8 | The code for an unexpected storage I/O failure (the gap noted in D-SLC-03). | **500 `INTERNAL` with an empty `detail`**, as both programs already answer for any unexpected fault. The engine runs recovery on that link before its next operation (REQ-LNK-12). The witness maps it to 503; the client records the witness as unreachable. | Both API contracts |

### Files this decision obligates

Order: the `feature/b1-link` change first; B2 and B3 then build on it. Both were built before `52aa275`, so each also picks up D-SLC-03's move of the in-memory storage.

**`feature/b1-link`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/link/src/messages.ts` | `@dev-backend` | New file: the content of `packages/witness/src/core/messages.ts` at `c53b856`, with the comment about the second copy removed. |
| `packages/link/src/index.ts` | `@dev-backend` | Export it. (No exported name clashes with the existing exports; checked.) |
| `packages/link/test/messages.test.ts` | `@dev-backend` | New file: `packages/witness/test/messages.test.ts` at `c53b856`, importing from `../src/index.ts`. Covers "Encode and decode round trip for every type" (REQ-WIT-02). |
| `core-manifest.json` | `@dev-backend` | Add `packages/link/src/messages.ts` with ledger id `L-04`. |

**`feature/b2-padmgr`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/padmgr/src/server.ts` | `@dev-backend` | (a) `POST /v1/links` for a directory that is already registered returns 200 with the existing link and changes nothing; 409 `LINK_EXISTS` only when a different directory carries a registered link id (W8). (b) `links.json` keeps every directory that was skipped at startup (P3). |
| `packages/padmgr/test/api.test.ts` | `@dev-backend` | The test "registering the same link twice is LINK_EXISTS" is rewritten and renamed "registering the same directory again returns the same link with 200". Its original Given (a second registration that must be refused) stays covered by a new test, "a second directory carrying a registered link id is LINK_EXISTS". Add tests for: a link with unusable state listed with status `INVALID_STATE` and null counters; the warning on stderr after a run-time registration; 404 `NOT_FOUND` and 405 `METHOD_NOT_ALLOWED`; a storage fault answering 500 `INTERNAL` and the next request succeeding; a skipped directory still in `links.json` after another registration (extend "a pad directory locked by another live process is unavailable at startup"). |
| `packages/padmgr/test/support.ts` | `@dev-backend` | Import the in-memory storage from `../../link/test/memory-storage.ts` (D-SLC-03). Import line only. |
| `packages/provision/test/provision.test.ts` | `@dev-backend` | Add "Missing source file" (exit 3, no pad file) and "Failed run leaves no file" if not already present. No source change. |

Unaffected on B2: `packages/padmgr/src/fs-storage.ts`, `lock.ts`, `cli.ts`; all of `packages/provision/src/`; `tools/pad-boundary.test.mjs`.

**`feature/b3-witness`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/witness/src/core/messages.ts`, `packages/client/src/messages.ts` | `@dev-backend` | Deleted (W1). |
| `packages/witness/src/core/handler.ts`, `packages/witness/src/node/cli.ts`, `packages/client/src/cli.ts`, `decide.ts`, `exchange.ts`, `flows.ts`, `state.ts` | `@dev-backend` | Import the codec names from `@chitpad/link`. |
| `packages/witness/src/index.ts`, `packages/client/src/index.ts` | `@dev-backend` | Drop the `messages.ts` re-export. |
| `core-manifest.json` | `@dev-backend` | Remove the two deleted files. (The `packages/link/src/memory-storage.ts` entry goes with D-SLC-03.) |
| `packages/client/src/flows.ts` | `@dev-backend` | Remove the `verdict` key from the `dispute` output (W5). |
| `packages/client/src/pad-port.ts` | `@dev-backend` | `LinkInfo.tx_next` and `rx_next` are `number or null` (P1). |
| `packages/client/src/cli.ts` | `@dev-backend` | `link add`: reject a `--url` that is not an absolute `http:` URL with exit 2 before any request; apply the epoch rule (same link: update the URL if given; lower epoch: exit 1 with `{"error":"OLDER_EPOCH"}`, configuration unchanged) (W7, W8). |
| `packages/witness/src/node/files.ts`, `packages/witness/src/node/cli.ts` | `@dev-backend` | `enroll`: apply the epoch rule (same link: no-op, exit 0; lower epoch: exit 1, `OLDER_EPOCH` on stderr, table unchanged) (W7). |
| `packages/witness/test/messages.test.ts` | `@dev-backend` | Deleted; it now lives in the link package. |
| `packages/client/test/sequence.test.ts` | `@dev-backend` | Remove the drift test. Its subject, a second copy, no longer exists. It maps to no Gherkin scenario. The sequence tests stay. |
| `packages/witness/test/core.test.ts`, `node.test.ts`, `support.ts` | `@dev-backend` | Import codec names from `@chitpad/link`. Import lines only. Add to `core.test.ts` any missing case of "Pad manager refusals map to witness responses" (REQ-WIT-03), and to `node.test.ts` "An earlier epoch does not replace a later one" (REQ-WIT-04). The existing test "a later epoch replaces an earlier one" stays valid. |
| `packages/witness/test/fake-padmgr.ts`, `support.ts`, `packages/client/test/flows.test.ts` | `@dev-backend` | Import the in-memory storage from the link package's `test/memory-storage.ts` by relative path (D-SLC-03). The fake pad manager answers a repeated registration of the same directory with 200, like the real one. |
| `packages/client/test/cli.test.ts` | `@dev-backend` | Add "link add can be repeated after a failure" and the invalid `--url` case (REQ-WIT-04). |

Unaffected on B3: `packages/client/test/decide.test.ts` (it asserts the decision function's `verdict` field, which is internal and stays); `packages/witness/src/core/records.ts`, `ports.ts`; `packages/witness/src/node/server.ts`, `http-pad.ts`.

Acceptance for each follow-up: the four gate scripts exit 0 at the follow-up commit, run over the whole workspace.

## Decision D-SLC-05: rulings on the B5 review and security audit

Ruled 2026-12-05 by `@architect` on the findings reported at `f2a08dd` (`feature/b4-qa`). Review: changes required, no high finding. Security: one high finding (S1). Three points were left to the user as OQ-SLC-11 to OQ-SLC-13. **The user has since decided all three against the defaults. D-SLC-06 supersedes this section wherever it says that a capability, a stale notice, or witness and client locks are not built**: that is, in the rulings on S1, S5 and R6 below, in the row for `tests/drills/clone-jump.test.ts`, and in the `padmgr_url` and `--padmgr` URL rules, which give way to `padmgr_dir` and `--padmgr-dir`.

| Finding | Ruling | Recorded in |
|---|---|---|
| **S1 high, R3.** The pad manager API is a signing oracle for any caller that reaches the loopback port, including a web page (simple cross-site request, DNS rebinding). | **The part about a caller capability is superseded by D-SLC-06, which builds it.** Accepted. **Requests are checked at the door** (403 unless `Host` is exactly `127.0.0.1:<bound port>`; 403 on any `Origin`; 403 on `Sec-Fetch-Site` other than `none`; 415 unless the content type is the one the route expects; no CORS header ever), on the pad manager and the witness node. That closes the browser vector. **A caller capability is not added in the slice**: local processes, and other local users on a shared machine, can still use the API. This is now stated as a non-claim (R-13) and the slice is declared to be for a single-user machine (A-03). Reason for not adding it now: a token needs a random secret, which the core path may not generate without a second exception to its own rule; an owner-only socket or named pipe needs none but replaces the transport in three programs and every test. OQ-SLC-11. | REQ-PAD-04, REQ-PAD-08, REQ-WIT-03, ledger A-03, R-13, L-07, threat model |
| **R1, S4 medium.** Lock takeover is not atomic: an empty lock counts as stale, and a stale takeover can delete another manager's fresh lock. Two managers can then own one pad. | **Accepted; the lock procedure is replaced.** An empty or unreadable lock is held. A stale lock is replaced, never deleted, by whoever holds an exclusive `lock.takeover` file and re-reads the lock first. Before every `send` and `receive` the manager checks that the pad's lock still names it. **Not the reviewer's hard-link scheme**: pad directories stand for removable media, which are commonly FAT or exFAT and have no hard links. | REQ-PAD-04, ledger C-04, R-15 |
| **R2, S3 medium.** The checker misses `process.getBuiltinModule`, computed access on `process` and `Math`, destructuring of `Math`, reaching `Function` through `.constructor`, `process` under an import alias; it scans only `.ts` files and ignores symlinks. | **Accepted, in a form that converges.** `Math` and `process` are allowed only through an allowlist of literal members. Four property names are banned on any object. `node:process` leaves every built-in allowlist (no core file imports it). Anything under `packages/*/src` that is not a regular `.ts` file fails (`CORE-FILE`). **And a run-time control is added as the primary one**: the whole slice runs with every Node-provided primitive trapped and code generation from strings disabled, and must record no call (REQ-LED-08). A name list over source cannot be completed; this round found six ways round the last one. | REQ-LED-02, REQ-LED-04, REQ-LED-05, REQ-LED-08, ledger R-12 |
| **S2 medium, R4 low.** The same file given twice as a source cancels to zeros, labelled physical; with a placeholder, a placeholder pad is labelled physical. | **Accepted, all three checks.** The same file twice is exit 2. Two sources delivering identical bytes for a chunk is exit 3. An all-zero 32-byte block in the output is exit 3. | REQ-PRV-02, REQ-PRV-03 |
| **S5 medium.** A clone can blind the alarm: one frame at a far higher counter is accepted as a gap, and every genuine frame is then `STALE_COUNTER`. | **Superseded by D-SLC-06, which adds the authenticated stale notice.** As ruled at the time: the claim is restated; no gap limit and no automatic sender jump are added. A gap limit does not give detection (the clone walks forward in several frames) and it kills an honest link after a long outage, since a sender cannot lower its counter. A sender that jumps on a `STALE_COUNTER` hint can be made to burn its pad by anyone on the network, because the hint is not authenticated. What would close it is an authenticated stale notice, a protocol addition: OQ-SLC-12. Until then: operating rule, and a drill that shows the blind spot. Legitimate gaps, the crash scenarios and the 1,000-sequence property test are untouched, because nothing in the engine changes. | REQ-LNK-09, REQ-DRL-08, ledger C-06, R-03 |
| **S6 medium.** Pad, state, record and client-state files use default permissions. | **Accepted.** Files 0600 and directories 0700 in every program; on POSIX the pad manager refuses a pad directory whose pad files are readable by group or others. On Windows mode bits do nothing and no access list is set; said so. | REQ-PAD-09, ledger A-03 |
| **R5 low.** `auth-check` on a closed session omits `suspect_clone`; `authAssert` uses `Q_CONFIRM` where `Q_AUTH` is meant. | **Fix both.** `suspect_clone` is present, as an empty list, whenever the command lists it. | Client commands table |
| **R6 low.** Witness and client data directories have no one-process lock. | **Superseded by D-SLC-06, which builds the locks in a shared package.** As ruled at the time: documented, not built, in the slice (R-14). The lock code lives in the pad manager package, which witness and client may not import; sharing it needs a new shared package, a structural change at audit stage. Consequences are bounded: a repeated `rx_seq` decides nothing, and a repeated act id is caught by witnesses as `CONFLICT`. OQ-SLC-13. | REQ-WIT-06, ledger R-14 |
| **R7 low.** A traceability row names a test file that does not exist. | **Fixed here**: the row points at `packages/link/test/frame.test.ts`. | `pad-manager.md` traceability |
| **S low a.** The client accepts a witness or pad manager URL that is not loopback. | **Restricted.** Every URL the slice is configured with must be exactly `http://127.0.0.1:<port>`. `localhost` is refused too: it changes the `Host` header and may resolve elsewhere. | REQ-WIT-03, REQ-WIT-09 |
| **S low b.** The client prints no warning when it cannot read the entropy label. | **It must warn.** A second fixed text, `ENTROPY_CLASS_UNKNOWN_WARNING`. | REQ-PRV-02, REQ-WIT-09 |

### Files this decision obligates

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/padmgr/src/lock.ts` | `@dev-backend` | The lock procedure of REQ-PAD-04: empty or unreadable lock is held; takeover through an exclusive `lock.takeover`, re-read, then rename over `lock`; never delete a lock during takeover. A lock can report whether it still names this process. |
| `packages/padmgr/src/server.ts` | `@dev-backend` | (a) Request admission of REQ-PAD-08 before routing: 403 `FORBIDDEN`, 415 `UNSUPPORTED_MEDIA_TYPE`, no `Access-Control-*` header. (b) Before every `send` and `receive`, check the pad lock still names this process; if not, 423 `PAD_LOCKED`, no pad or state access, stop serving the link. (c) `links.json` and its temporary file are created with mode 0600. |
| `packages/padmgr/src/fs-storage.ts` | `@dev-backend` | `state.json.tmp` created with mode 0600. On POSIX, a pad directory whose `a2b.pad` or `b2a.pad` has any group or other permission bit is `INVALID_PAD`. |
| `packages/padmgr/src/cli.ts` | `@dev-backend` | Data directory created with mode 0700. |
| `packages/provision/src/provision.ts`, `packages/provision/src/sources/index.ts`, `packages/provision/src/sources/file.ts` | `@dev-backend` | Output directories 0700; pad, `pad.json` and `state.json` files 0600. Refuse two `file:` sources that are the same file (resolved path, and device and inode where the platform gives them): exit 2 before anything is written. Refuse a chunk for which two sources returned identical bytes: exit 3. Refuse an all-zero 32-byte block in the XOR output: exit 3. |
| `packages/witness/src/node/server.ts` | `@dev-backend` | Request admission as REQ-PAD-08 (`/v1/frames` requires `application/octet-stream`), made in the Node adapter before the body is read. (Amended by D-SLC-07. This row first named the portable handler and its ports; the adapter is the right place, and the handler and ports are not involved.) |
| `packages/witness/src/node/files.ts`, `packages/witness/src/node/cli.ts` | `@dev-backend` | Files 0600, directories 0700. `--padmgr` must be `http://127.0.0.1:<port>`, else exit 2. |
| `packages/client/src/cli.ts`, `packages/client/src/state.ts` | `@dev-backend` | `padmgr_url`, every witness `url` and `--url` must be `http://127.0.0.1:<port>`, else exit 2 (validated in `loadConfig` and before any request). State files 0600, data directory 0700. Print `ENTROPY_CLASS_UNKNOWN_WARNING` to stderr once when the entropy class of any link the command uses could not be read. |
| `packages/client/src/flows.ts` | `@dev-backend` | `auth-check` on a closed or unknown session outputs `suspect_clone: []`. `authAssert` compares with `Q_AUTH`. |
| `packages/link/src/constants.ts` | `@dev-backend` | Add `ENTROPY_CLASS_UNKNOWN_WARNING` with the text of REQ-PRV-02. |
| `tools/check-core.mjs` | `@dev-backend` | Member allowlists for `Math` and `process`; banned property names; `CORE-FILE` for anything under `packages/*/src` that is not a regular `.ts` file or a directory. |
| `core-manifest.json` | `@dev-backend` | Remove `node:process` from the four built-in lists. |
| `tools/check-core.test.mjs` | `@dev-backend` | Add the new probe rows of REQ-LED-02, REQ-LED-04 and REQ-LED-05. The test "Node globals are allowed outside the portable directories" uses `process.env`, which is no longer an allowed member: rewrite it to use `process.argv` and rename it "Buffer and allow-listed process members are allowed outside the portable directories". Its original Given, that `process` is usable outside the portable directories, stays covered by that rewritten test and by the new "Allowed members pass". |
| `packages/padmgr/test/lock.test.ts` | `@dev-backend` | The test "a lock file with unreadable content counts as stale" asserts what this ruling reverses: rewrite it as "a lock file with empty or unreadable content counts as held and is left untouched". Add tests for the takeover file and for a lock that no longer names the process. The other tests in the file stay valid. |
| `packages/padmgr/test/api.test.ts`, `packages/padmgr/test/storage.test.ts` | `@dev-backend` | Add the REQ-PAD-08 refusals, the `PAD_LOCKED` answer on `send` and `receive`, and (POSIX only) the REQ-PAD-09 cases. |
| `packages/provision/test/provision.test.ts` | `@dev-backend` | Add the three refusal cases and (POSIX only) the modes of the written files. |
| `packages/witness/test/core.test.ts`, `packages/witness/test/node.test.ts` | `@dev-backend` | Add the admission refusals and the `--padmgr` URL rule. |
| `packages/client/test/cli.test.ts`, `packages/client/test/flows.test.ts` | `@dev-backend` | Add the URL refusals, the unknown-label warning, and `suspect_clone` on a closed session. `flows.test.ts` builds its configuration in memory with `padmgr_url: 'unused'`; it is unaffected as long as the URL rule is applied in `loadConfig`. |
| `packages/link/test/frame.test.ts` | `@dev-backend` | The existing test "constants: derived limits and the placeholder warning text" also asserts the exact text of `ENTROPY_CLASS_UNKNOWN_WARNING`. |
| Every test that calls a pad manager or witness directly: `packages/padmgr/test/cli.test.ts`, `lock.test.ts`, `support.ts`; `packages/witness/test/node.test.ts`; `tests/drills/clone.test.ts`, `crash-mid-send.test.ts`, `pad-refusals.test.ts`, `replay.test.ts`; `tests/e2e/exchange.test.ts`, `padmgr-lock.test.ts`, `padmgr-restart.test.ts`; `tests/integration/provision-padmgr.test.ts`, `witness-real-padmgr.test.ts`; `tests/support/harness.ts` | `@dev-backend` for `packages/`, `@qa` for `tests/` | Send the content type the route requires on every request with a body. Header lines only; no assertion changes. (None uses `localhost`; checked.) |
| `tools/trap-primitives.mjs`, `tests/e2e/trap.test.ts` | `@qa` | New: the trap preload and the trapped run of REQ-LED-08, with its self-test. |
| `tests/e2e/padmgr-lock.test.ts` | `@qa` | Add the two concurrent-start cases of REQ-PAD-04 (eight processes, exactly one wins). |
| `tests/drills/clone-jump.test.ts` | `@qa` | New: REQ-DRL-08. |

Acceptance: the four gate scripts exit 0 at the follow-up commit, over the whole workspace; then `@reviewer` and `@security` re-run on that commit.

## Decision D-SLC-06: caller capability, stale notice, one process per data directory

**Decision (user, 2026-12-05, relayed by the orchestrator): OQ-SLC-11 yes, build the caller capability now; OQ-SLC-12 yes, add the authenticated stale notice now; OQ-SLC-13 yes, enforce one process per witness and client data directory, with a shared lock package.** The recommended defaults (state the gap, build later) were not chosen. This section is the design; the requirements it names are normative. It supersedes D-SLC-05 wherever that section says one of the three is not built.

### 1. Caller capability (OQ-SLC-11)

| Choice | Decision |
|---|---|
| Mechanism | **Two secret 16-byte values per pad manager start, read through an owner-only file**, over the existing loopback HTTP. The call token admits a caller; the reply token proves the answer came from the real pad manager. REQ-PAD-10. |
| Why not a socket or named pipe | A Unix socket in a 0700 directory would serve on POSIX. On Windows, the development and demonstration machine, Node has only named pipes: other users cannot write to one, but any user can create a pipe name first, and Node gives a caller no way to check who serves it. A caller could then be fed forged pad results by an impostor. Tokens work identically on both systems and keep one transport. (The Windows pipe behaviour is from the platform's documentation; it was not tested here with a second account.) |
| Why two tokens | With one, a process that takes the port while the pad manager is down could answer callers. A witness would then record acts on an impostor's word. |
| Source of the tokens | **A provisioned capability pad**, written by `chitpad-provision --capability` from the ordinary entropy sources (REQ-PRV-05). One 32-byte slice per start, counter persisted before use, slice zeroed after use. **No second exception to the core-path rule**: the only caller of the operating system generator remains the labelled placeholder source. |
| How callers find the pad manager | By its data directory. `client.json` has `padmgr_dir`, the witness commands have `--padmgr-dir`. The URL settings `padmgr_url` and `--padmgr` are removed. |
| What rests on what | Ledger C-14: 2^-128 per attempt, on the privacy of the owner's files (A-03). On Windows that privacy is the directory's access list, checked by hand (Pipeline Contract). A process running as the owner is inside the boundary (R-13). |

### 2. Authenticated stale notice (OQ-SLC-12)

| Requirement from the decision | How REQ-LNK-15 meets it |
|---|---|
| Authenticated by a tag from the pad | The notice is an ordinary frame of link-layer type `0x02`, built with the normal send steps on the receiver's send half. |
| Unauthenticated input must not let an attacker burn pad | A stale frame can trigger a notice, so the cost is not zero; it is bounded. One notice per value of `rx.next`, re-sent byte for byte on every further stale frame; a second `LINK_STALE` in a row is refused; so at most `2n + 2` notices per half for `n` non-notice frames accepted (ledger C-15). A stale frame is the only signal the receiver ever gets in the scenario to be closed, so a design that spends nothing on it cannot close it. |
| Must not break legitimate gaps, the crash scenarios or the 1,000-sequence test | Nothing changes for frames at or above `rx.next`. The notice is judged against the sender's own last sent frame, which makes every honest history harmless: lost frames, duplicates, late frames, crashes. The property test gains notices in its generator and two invariants. |
| Must close S5: one clone frame at the last slice | The genuine holder's next frame is stale; the receiver's notice states `rx_next` above that frame's counter with a `last` that is not that frame; the holder raises `CLONE_DETECTED`. When slices remain, the holder's alarm is sent at the counter the notice names and the receiver stops too. |

The rules were checked on a scratch model of counters and tags before being written down: 20,000 random honest histories under an adversary that drops, duplicates, reorders, replays, fabricates and ferries notices (no false alarm, bound held); 20,000 random clone strategies, including notice-typed frames, jumps and notices triggered and thrown away in advance (every one detected at the genuine holder's next command); and three mutants, each of which the model caught (no notice: 13,476 undetected; no refusal of a second notice: bound broken; notice not rebuilt when `rx.next` changes: 4,473 undetected). See Verified facts in `link-layer.md`.

### 3. One process per data directory (OQ-SLC-13)

| Choice | Decision |
|---|---|
| Package | **`@chitpad/local`**, in `packages/local/`. Node-side, core path. It holds the lock procedure of REQ-PAD-04 (moved out of the pad manager) and the reader of the pad manager's `endpoint.json`. |
| Ledger | New component row **L-17**, tag `CUSTODY`. Its files are listed in `core-manifest.json` under L-17. |
| What it may import | `@chitpad/link` only, and the built-ins `node:fs` and `node:path`. |
| Who may import it | `padmgr`, `provision`, `client`; and `witness` outside `src/core`. The two portable directories still import nothing but `@chitpad/link` (REQ-LED-04, REQ-SLC-02). |
| Locks | `witness.lock` for `serve`, `enroll.lock` for `enroll`, `client.lock` for every client command. Exit code 3 when held. REQ-WIT-11. |

### Files this decision obligates, in build order

Each step ends with the four gate scripts passing over the whole workspace. Steps 3 to 7 depend on 1 and 2; 5, 6 and 7 can run in parallel once 3 and 4 are done.

**Step 1: checker and manifest**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/check-core.mjs` | `@dev-backend` | Dependency direction of REQ-LED-04 as amended: `local` imports `link` only; `padmgr`, `provision`, `client` may import `link` and `local`; `witness` may import `local` outside `src/core`; portable directories import no workspace package but `link`. |
| `core-manifest.json` | `@dev-backend` | Add `"packages/local/src/": ["node:fs", "node:path"]` to `builtins`. Files of the new package are added under `L-17` as they are created. The exception list does not change. |
| `tools/check-core.test.mjs` | `@dev-backend` | Add the two new rows of "Import across packages is rejected" and the scenario "The shared package is importable where allowed". No existing test changes. |

**Step 2: `packages/local` (new)**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/local/package.json`, `tsconfig.build.json`, `src/index.ts` | `@dev-backend` | New package `@chitpad/local`, consumed as source like the others. |
| `packages/local/src/lock.ts` | `@dev-backend` | The lock procedure of REQ-PAD-04, moved from `packages/padmgr/src/lock.ts`. |
| `packages/local/src/endpoint.ts` | `@dev-backend` | File names of the capability pad, its state and the endpoint file; reading and validating `endpoint.json`; constant-time comparison of a 16-byte token. |
| `packages/local/test/lock.test.ts`, `endpoint.test.ts` | `@dev-backend` | `lock.test.ts` is `packages/padmgr/test/lock.test.ts` moved, minus the tests that start a pad manager, which stay in the pad manager package. |

**Step 3: `packages/link`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/link/src/constants.ts`, `types.ts` | `@dev-backend` | `TYPE_LINK_STALE = 0x02`; the 24-byte notice body; `rx.notice` and `rx.after_notice` in the link state and in `freshLinkState()`. |
| `packages/link/src/engine.ts` | `@dev-backend` | REQ-LNK-15: notice on a stale frame (stored, rebuilt when `rx.next` changed, none when the send half is exhausted); refusal of a second `LINK_STALE` in a row; evaluation against `tx.last`; alarm at the counter the notice names; `rx.after_notice` cleared by every other accepted frame. New results `STALE_NOTICE` and `NOTICE_REFUSED`; `STALE_COUNTER` carries the notice. |
| `packages/link/test/notice.test.ts` | `@dev-backend` | New: the eight scenarios of REQ-LNK-15. |
| `packages/link/test/engine.test.ts` | `@dev-backend` | The replay test asserts that the state after a replayed frame equals the state before. REQ-LNK-08 now allows one notice: rewrite it as "a replayed frame gets a stale notice, moves no receive counter, and a third copy changes nothing". Its original Given, a frame the receiver already accepted arriving again, stays covered by that rewritten test. Other tests in the file that assert `STALE_COUNTER` keep passing; none asserts the send counter after a stale frame except this one. |
| `packages/link/test/crash.test.ts` | `@dev-backend` | The generated-sequence test delivers or drops every notice and asserts the two added invariants of REQ-LNK-12. Add crash boundaries inside the notice's send steps. |
| `packages/link/test/fork.test.ts`, `frame.test.ts`, `memory-storage.ts` | `@dev-backend` | Unaffected in behaviour. They compile against the widened state type through `freshLinkState()`. |

**Step 4: `packages/provision`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/provision/src/cli.ts`, `provision.ts` | `@dev-backend` | The `--capability` mode of REQ-PRV-05. The initial `state.json` gains `"notice": null` and `"after_notice": false` (it already comes from `freshLinkState()`). |
| `packages/provision/test/provision.test.ts` | `@dev-backend` | Add the four scenarios of REQ-PRV-05. The test that compares the whole initial `state.json` with a literal object gains the two new fields. |

**Step 5: `packages/padmgr`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/padmgr/src/lock.ts` | `@dev-backend` | Deleted; `index.ts` and `server.ts` import the lock from `@chitpad/local`. |
| `packages/padmgr/src/cli.ts`, `server.ts` | `@dev-backend` | REQ-PAD-10: the start sequence (capability slice, exit code 4, `endpoint.json`), the call-token check after the REQ-PAD-08 header checks, the reply token on every answer to an admitted request, `GET /health` exempt, `endpoint.json` removed on a clean stop, no token in any output. The placeholder warning once at start when the capability pad is a placeholder. New result mappings: `STALE_COUNTER` detail with `notice_frame`, 409 `STALE_NOTICE`, 409 `NOTICE_REFUSED`. |
| `packages/padmgr/src/fs-storage.ts` | `@dev-backend` | `state.json` parsing and writing with the two new fields; a file without them is `INVALID_STATE`. |
| `packages/padmgr/test/api.test.ts`, `storage.test.ts`, `support.ts`, `cli.test.ts`, `lock.test.ts` | `@dev-backend` | Every pad manager started in a test gets a capability pad, and every request carries the call token: put both in `support.ts`. State literals written with an explicit `rx: {...}` gain the two fields. Add the seven scenarios of REQ-PAD-10 and the two new rows of the result mapping. `lock.test.ts` keeps only the tests that start a pad manager. |

**Step 6: `packages/witness`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/witness/src/node/cli.ts`, `http-pad.ts`, `server.ts` | `@dev-backend` | `--padmgr-dir` replaces `--padmgr` on `serve` and `enroll`. The pad port reads `endpoint.json` for every request and follows the caller rule of REQ-PAD-10. `serve` takes `witness.lock` and checks it before each frame (503 `WITNESS_LOCKED`); `enroll` takes `enroll.lock`. |
| `packages/witness/src/core/handler.ts` | `@dev-backend` | Mapping of REQ-WIT-03 as amended: a `STALE_COUNTER` with a notice frame is answered 200 with that frame; `STALE_NOTICE` and `NOTICE_REFUSED` are answered 409. |
| `packages/witness/test/core.test.ts`, `node.test.ts`, `support.ts`, `fake-padmgr.ts` | `@dev-backend` | The fake pad manager writes an `endpoint.json` and checks and returns tokens like the real one. Add the four new mapping rows, the scenarios of REQ-WIT-11 for the witness, and "The witness reaches its pad manager through the endpoint file". The test for "The witness's pad manager address must be loopback" is removed with its scenario: the setting it tested no longer exists. Any test that asserts a 409 for a replayed frame at the witness now expects 200 with a notice on the first replay. |

**Step 7: `packages/client`**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/client/src/state.ts`, `cli.ts`, `pad-port.ts` | `@dev-backend` | `padmgr_dir` replaces `padmgr_url` in `client.json`. The pad port reads `endpoint.json` for every request and follows the caller rule. Every command takes `client.lock`; exit code 3 and `{"error":"CLIENT_BUSY"}` when held. |
| `packages/client/src/exchange.ts`, `flows.ts` | `@dev-backend` | REQ-WIT-09 as amended: `STALE_NOTICE` allows the one retry; `CLONE_DETECTED` with an alarm frame makes the client post that frame to the witness once; a notice frame from the client's own pad manager is posted to the witness once. |
| `packages/client/test/cli.test.ts`, `flows.test.ts`, `sequence.test.ts` | `@dev-backend` | Configurations use `padmgr_dir`. Add the two new scenarios of REQ-WIT-09 and the client scenarios of REQ-WIT-11. The first example of "A URL that is not loopback is refused" now names a witness URL. |

**Step 8: `tests/` (`@qa`)**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tests/support/harness.ts`, `byzantine-witness.ts` | `@qa` | Provision a capability pad for every pad manager; pass data directories, not URLs; send the call token and check the reply token in any direct request. |
| `tests/e2e/slice.test.ts`, `trap.test.ts` | `@qa` | REQ-SLC-04 as amended (seven capability pads). The trapped run provisions them without the trap, like the link pads. |
| `tests/e2e/witness-pad-cost.test.ts` | `@qa` | Rewritten to "Unauthenticated input costs the witness at most one slice": 100 bad tags cost nothing; 100 replays cost exactly one slice and return the same notice. Its original Given stays covered by the first half of the rewritten test. |
| `tests/drills/replay.test.ts` | `@qa` | REQ-DRL-05 as amended: the first replay is answered with a notice and costs one slice; a further replay costs nothing. |
| `tests/drills/clone.test.ts` | `@qa` | REQ-DRL-04 as amended: detection comes with the stale notice on alice's first request, not on a retry; the stale clone's own pad manager reports `CLONE_DETECTED` when given the notice. |
| `tests/drills/clone-jump.test.ts` | `@qa` | REQ-DRL-08 as rewritten: two scenarios, both ending in an alarm. If the file already exists in its D-SLC-05 form (no alarm), it is replaced. |
| `tests/drills/capability.test.ts`, `one-process.test.ts` | `@qa` | New: REQ-DRL-09 and REQ-DRL-10. |
| `tests/drills/link-properties.test.ts` | `@qa` | The second generator of the QA plan delivers and drops notices and asserts the bound of ledger C-15. |
| `tests/drills/crash-mid-send.test.ts`, `pad-refusals.test.ts`, `lying-and-offline.test.ts`, `witness-lies.test.ts`, `witness-offline.test.ts`, `threshold-boundary.test.ts`; `tests/e2e/auth.test.ts`, `enroll.test.ts`, `exchange.test.ts`, `gate.test.ts`, `padmgr-lock.test.ts`, `padmgr-restart.test.ts`, `retry.test.ts`; `tests/integration/*.test.ts` | `@qa` | No change of what they assert, except where one asserts a 409 `STALE_COUNTER` from a witness for a replay (now 200 with a notice) or posts to a pad manager directly (now with the call token). They start their processes through the harness. |

After step 8: `@reviewer`, then `@security`, on the resulting commit.

## Decision D-SLC-07: rulings on the final review and security audit

Ruled 2026-12-05 by `@architect` on the findings reported at `67e5156` (`origin/feature/hardening-qa`). Review: changes required, four low findings. Security: clean on critical and high, four medium and three low findings. Nothing here needs a decision from the user.

| Finding | Ruling | Recorded in |
|---|---|---|
| **SEC M1, the run-time trap.** It lets through any call whose nearest caller is Node's own code, so a trapped primitive handed to a timer runs unrecorded; and it does not cover `process.getBuiltinModule`, through which `node:sqlite` and its random function can be reached. | **The exemption by call stack is removed, and nothing replaces it.** Security proposed letting through one named call, `node:crypto.getHashes`. That is not enough: tried here, a trap with only that exemption stops every program at once, because Node itself compiles two WebAssembly modules on its own account, one to strip TypeScript types and one for the HTTP parser behind `fetch`. **The trap therefore works by phase.** Before it installs anything it makes Node do those things once (it imports a TypeScript file of its own and makes one `fetch` to a throwaway loopback server of its own). No program code has run at that point. After that, every trapped call is recorded and throws, whoever the caller is: a core file, a timer, an event, Node. `process.getBuiltinModule`, `process.binding` and `process.dlopen` are trapped the same way, and so is every function of `WebAssembly`. Refusing `getBuiltinModule` by the calling directory's allowlist, as proposed, would bring the stack back in; no core file may call it at all, so it is trapped outright. | REQ-LED-08 |
| **SEC M1, the checker.** `process.once(...)` returns `process`, and a computed key on that result reaches `getBuiltinModule`. | **A call of a listed `process` member must stand alone as a statement**; using its value fails `CORE-GLOBAL`. `once` and `kill` stay on the allowlist: the pad manager needs both, and both are used as statements today. **A ban on every element access with a computed key is not adopted.** Every array and byte index in the core is one, and without type information the checker cannot tell `bytes[i]` from `object[name]`. What a computed key can reach at run time is what REQ-LED-08 now traps. | REQ-LED-05, ledger R-12 |
| **SEC M2.** Group or other permission bits on the capability files, or a data directory others can write to, are not refused. | **Accepted and widened to every program.** On POSIX the pad manager exits with code 4 when `capability.pad` or `capability.json` has any group or other bit, or its data directory is writable by group or others. The witness node and the client exit with code 2 on a data directory writable by group or others: a witness's records and enrollment table are as sensitive as a capability. A caller treats `endpoint.json` as absent when the file has any group or other bit or its directory is writable by group or others, since anyone who can write there can point callers at an impostor. | REQ-PAD-09, REQ-PAD-10 |
| **SEC M3.** No run of the suite on POSIX exists. | **A POSIX run is required and recorded before the slice is called done; it is not claimed to have happened.** A hosted pipeline stays out of scope. The run is local: a container with the repository mounted read-only and cloned inside it, or WSL on its own ext4 file system (never under `/mnt/c`, where permission bits are not real). Owner `@qa`, on a container engine the user has started; evidence in `docs/verification/posix-run.md`. | Pipeline Contract |
| **SEC M4.** A relative `padmgr_dir` is resolved against the directory the command is run from. | **`padmgr_dir` in `client.json` must be absolute; a relative value is exit 2.** A stored setting must not change meaning with the working directory. `--padmgr-dir` on the witness commands is typed by the operator and may be relative; it is resolved once, at start. | REQ-WIT-03, REQ-WIT-09 |
| **SEC L1.** After a crash, `endpoint.json` stays behind, and a process that takes the port receives the body of the next request. | **Prove first.** Before a caller sends a request that carries a body, it makes an authenticated `GET /v1/links` to the same port and checks the reply token. A body goes only to an endpoint that has just proved itself. And at start the pad manager deletes any `endpoint.json` left by an earlier run, as soon as it holds the data directory lock. What remains is a race of one request's length, and the call token of the dead run, which is worthless. | REQ-PAD-10 |
| **SEC L2.** A `lock.takeover` left by a crash blocks every takeover, with a message that does not say so. | **The failure names the file and what to do.** It is not treated as stale automatically: that would bring back the race the takeover file exists to prevent. | REQ-PAD-04, ledger R-15 |
| **SEC L3.** `/health/` is treated as the health route. | **Exact match.** Only the path `/health` is exempt from the capability. | REQ-PAD-10 |
| **REV 1.** The two R5 fixes of D-SLC-05 were never made. | **Still required**: `suspect_clone: []` in the `auth-check` output for a session that is not open, and `Q_AUTH` in `authAssert`. A test for the first; the second cannot be told apart by a test while both constants are 3, so it is a review item. | REQ-WIT-05 |
| **REV 2.** The witness's door checks are in `node/server.ts`, not in the portable handler and its ports as D-SLC-05's table said. | **The adapter is the right place; the table is amended.** The checks need the bound port and must run before the body is read, both of which belong to whatever terminates HTTP. A port to another runtime repeats them in its own adapter; `handle` assumes they were applied. | REQ-WIT-03, D-SLC-05 table |
| **REV 3.** The traceability row for "An empty lock is held, not stale" names the pad manager's lock test file, but the test is in `packages/local`. | **The scenario keeps its wording and its row.** It is about a pad manager starting, so its test belongs with the pad manager, and that test is still to be written. The unit test in `packages/local/test/lock.test.ts` covers the lock function, not this scenario. | `pad-manager.md` traceability |
| **REV 4.** The checker skips a package directory that is a symbolic link. | **Every entry directly under `packages/` must be a real directory** (`.gitkeep` excepted); anything else is `CORE-FILE`. | REQ-LED-02 |

What was tried before ruling on M1 (see Verified facts in `assumptions-ledger.md`): a copy of `tools/trap-primitives.mjs` changed as ruled above, run against the real pad manager, an authenticated `fetch` caller and the `--help` of the client and witness programs, at `67e5156`. With the warm-up the trap log stayed empty and everything ran; the three reported bypasses were each recorded and failed. The whole slice was not run under the changed trap. If it shows another call that Node makes on its own account, the warm-up is extended by a ruling that names the call and the log line; an exemption is not added.

### Files this decision obligates, in order

**Developer**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/check-core.mjs` | `@dev-backend` | (a) A call of `process.once` or `process.kill` whose value is used in any way is `CORE-GLOBAL`. (b) An entry directly under `packages/` that is not a real directory, other than `.gitkeep`, is `CORE-FILE`. |
| `tools/check-core.test.mjs` | `@dev-backend` | Add the two new rows of "Banned global is rejected" and the scenario "A linked package directory is rejected". No existing test changes. |
| `packages/local/src/lock.ts` | `@dev-backend` | When `lock.takeover` already exists, the error names that file and says it must be removed by hand once no chitpad process uses the directory. |
| `packages/local/src/endpoint.ts` | `@dev-backend` | On POSIX `readEndpoint` returns nothing when `endpoint.json` has any group or other permission bit or its directory is writable by group or others. One exported check for "this directory is not writable by group or others", used by the three programs. |
| `packages/local/test/lock.test.ts`, `endpoint.test.ts` | `@dev-backend` | Add tests for the two items above (POSIX only where modes are involved). |
| `packages/padmgr/src/server.ts` | `@dev-backend` | The health exemption applies to the exact path `/health` only. |
| `packages/padmgr/src/cli.ts`, `capability.ts` | `@dev-backend` | On POSIX, exit 4 when either capability file has a group or other bit or the data directory is writable by group or others. Delete a left-over `endpoint.json` immediately after taking the data directory lock. |
| `packages/padmgr/test/lock.test.ts`, `capability.test.ts`, `api.test.ts` | `@dev-backend` | Add: a pad manager started on a data directory whose `padmgr.lock` is zero bytes exits 3 and leaves the file empty (the test REV 3 found missing); the three POSIX refusals; `GET /health/` without a token is 403; a left-over `endpoint.json` is gone before the new one is written. |
| `packages/witness/src/node/http-pad.ts`, `cli.ts` | `@dev-backend` | Prove first: an authenticated `GET /v1/links` with a verified reply token before any request that carries a body. Exit 2 on a data directory writable by group or others (POSIX). `--padmgr-dir` resolved to an absolute path once, at start. |
| `packages/witness/test/node.test.ts` | `@dev-backend` | Add: an impostor on the pad manager's port receives no request body; the directory refusal. |
| `packages/client/src/state.ts`, `pad-port.ts`, `cli.ts` | `@dev-backend` | A `padmgr_dir` that is not absolute is a configuration error (exit 2). Prove first, as for the witness. Exit 2 on a data directory writable by group or others (POSIX). |
| `packages/client/src/flows.ts` | `@dev-backend` | `suspect_clone: []` in the `auth-check` output when the session is not open. `authAssert` compares with `Q_AUTH`. |
| `packages/client/test/cli.test.ts`, `flows.test.ts` | `@dev-backend` | Add: relative `padmgr_dir` is exit 2 before any request; "A closed session's output is complete"; the directory refusal. Any test configuration that uses a relative `padmgr_dir` is given an absolute one (path only, no assertion change). |

The prove-first step may be written once in `@chitpad/local` and used by both callers; that is the developer's choice.

**QA**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/trap-primitives.mjs`, new `tools/trap-warm.mts` | `@qa` | REQ-LED-08 as amended: the warm-up (import of the TypeScript file, one `fetch` POST to a throwaway loopback server), then traps with no exemption; `process.getBuiltinModule`, `process.binding`, `process.dlopen` and every function of `WebAssembly` trapped. |
| `tests/e2e/trap.test.ts` | `@qa` | The row for `process.getBuiltinModule('node:crypto')` now expects the log to name `process.getBuiltinModule`. Add the three new rows. The trapped slice run must still pass with an empty log; if it does not, stop and report the log line for a ruling. |
| `tests/drills/capability.test.ts` | `@qa` | Add to REQ-DRL-09: the process on the dead pad manager's port receives no request body from a client command or a witness. |
| `docs/verification/posix-run.md` | `@qa` | New, after the developer follow-ups are in: the POSIX run of the Pipeline Contract, with everything that item lists. If no container engine is running, say so and stop; the user starts one. |

After these: `@reviewer`, then `@security`, on the resulting commit.

## Decision D-SLC-08: rulings on the delta review and audit

Ruled 2026-12-05 by `@architect` on the findings reported for `67e5156..16d0eb5` (`origin/feature/hardening-qa2`). Audit: clean, one medium and two low findings. Review: changes required, two medium and four low findings.

| Finding | Ruling | Recorded in |
|---|---|---|
| **SEC M-1.** Node hands out fresh randomness through plain globals and an allowlisted built-in, past both the trap and the checker: `URL.createObjectURL` (a random UUID per call), the multipart boundary Node gives a `FormData` body, and `fs.mkdtemp`. | **Both controls are extended, and the limit is stated.** Checker: `FormData` and `WebSocket` join the banned globals; `createObjectURL`, `formData` and any name beginning with `mkdtemp` join the banned property names. Trap: it replaces `URL.createObjectURL`, the `FormData` and `WebSocket` constructors, `formData` on `Response` and `Request`, and the `mkdtemp` functions of `node:fs`. **The trap cannot reach the place where Node draws the boundary**; what is feasible and sound is to keep a core file from ever holding a `FormData`, which is the only way to make Node draw one. Tried here on a copy of the trap: all four routes were recorded and failed, and the real pad manager still ran with an empty log. **The honest part goes in R-12**: these lists come from audit, and nothing proves them complete. | REQ-LED-05, REQ-LED-08, ledger R-12 |
| **REV 2, SEC L-1.** Inside a `function` listener of `process.once`, `this` is `process`. | **The listener must be an arrow function written in place**, and `process.once` and `process.kill` may appear only as the function called in a statement, never as a value. An arrow function has no `this` of its own, so the route does not exist; an identifier, a member or a `function` expression is refused because the checker cannot see what it does with `this`. A ban on `this` outside classes is not added: with this rule, and in an ES module, no core function is ever called with `this` set to `process` or to the global object. That premise is now checked: a core package without `"type": "module"` fails `CORE-DEP`. | REQ-LED-05 |
| **REV 1, the flake.** The warm-up binds port 0 and then fetches it; if the operating system hands out a port that `fetch` refuses, the preload throws before the program starts. | **Confirmed as a defect of the warm-up, not of the product.** The warm-up binds again when `fetch` refuses the port, up to 50 times. | REQ-LED-08 |
| **REV 1, note.** A pad manager or witness node on such a port is unreachable by every caller, with nothing to say why. | **Yes: such a port is never used.** `--port` with one is exit code 2; with `--port 0` the program binds again. A witness URL that names one is a configuration error. One list, in `@chitpad/local`, checked against Node by a test. Nineteen of its 82 ports are at or above 1024, where the operating system can hand them out. | REQ-PAD-04, REQ-WIT-03, REQ-WIT-09 |
| **REV 3.** The trap silently skips a function property it cannot replace. | **It throws at install instead**, unless the property is on a list in the trap that names it and the trapped primitive it calls. One entry today: `node:crypto.getRandomValues`, which calls the global `crypto.getRandomValues` (confirmed here: the call is recorded under that name). | REQ-LED-08 |
| **REV 4, SEC L-2.** On Windows `/padmgr` and `\padmgr` count as absolute but resolve against the current drive. | **`padmgr_dir` must be fully qualified**: on Windows a drive letter, colon and separator, or a UNC path; on POSIX a leading `/`. Anything else is exit 2. | REQ-PAD-10, REQ-WIT-09 |
| **REV 5.** In the POSIX record, "skipped 0" proves little, because POSIX-only tests return early on Windows and count as passed; no raw log is committed; the run predates the final commit. | **Three rules.** POSIX-only tests are declared skipped off POSIX, with a reason, and never return early as passed. The record is two files: the summary and the complete raw log. A record stands only for the commit it names, so the run is repeated at the commit on which the slice is declared done. The mutants already recorded stay a requirement, each with a time limit. | Pipeline Contract, QA plan |
| **REV 6.** A test helper creates a directory without a mode, which fails under umask 0002; a test loop spawns without a time limit and hangs 150 seconds when its refusal is mutated. | **Fix both.** | Files table |
| **Recorded: prove first.** The request does not reuse the connection of the proof. | **Accepted, and now said exactly.** | REQ-PAD-10 |
| **Recorded: a witness test flakes** when the node closes the connection on an oversized body while the sender is still writing. | **Both outcomes are correct refusals**; the test accepts a 413 or a closed connection, and asserts that nothing was recorded. | REQ-WIT-03 |

### Files this decision obligates

**Developer**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/check-core.mjs` | `@dev-backend` | Banned globals gain `FormData` and `WebSocket`. Banned property names gain `createObjectURL`, `formData`, and any name beginning with `mkdtemp`. `process.once` and `process.kill` only as the callee of a call statement. The second argument of `process.once` must be an arrow function literal. A core package whose `package.json` lacks `"type": "module"` is `CORE-DEP`. |
| `tools/check-core.test.mjs` | `@dev-backend` | The nine new rows of "Banned global is rejected", "An arrow listener passes", and "A core package must be an ES module". No existing test changes: the one `process.once` in core, in the pad manager, already passes an arrow function. |
| `packages/local/src/ports.ts` (new), `src/index.ts`, `core-manifest.json` | `@dev-backend` | `FETCH_BLOCKED_PORTS`, the 82 ports of REQ-PAD-04, and one function that says whether a port is on it. Manifest entry under `L-17`. |
| `packages/local/test/ports.test.ts` (new) | `@dev-backend` | "The blocked list matches this Node". |
| `packages/link/test/ports.ts` | `@dev-backend` | Takes the list from `packages/local/src/ports.ts` instead of holding its own copy. The helper stays. |
| `packages/padmgr/src/cli.ts`, `server.ts` | `@dev-backend` | `--port` on the list is exit 2 before anything is bound; with `--port 0`, bind again (up to 50 times) while the port handed out is on the list. |
| `packages/witness/src/node/cli.ts`, `server.ts` | `@dev-backend` | The same for `serve`. |
| `packages/client/src/state.ts`, `cli.ts` | `@dev-backend` | `padmgr_dir` fully qualified as REQ-PAD-10 defines it, else exit 2. A witness `url` or `--url` whose port is on the list is exit 2. |
| `packages/padmgr/test/cli.test.ts`, `packages/witness/test/node.test.ts`, `packages/client/test/cli.test.ts` | `@dev-backend` | The new scenarios of REQ-PAD-04 and REQ-WIT-09. |
| `packages/padmgr/test/support.ts` | `@dev-backend` | `makeCapability` creates its directory with mode 0700. |
| `packages/padmgr/test/capability.test.ts` | `@dev-backend` | The exit-4 loop spawns with a time limit, so that a wrong refusal fails in seconds. |

**QA**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/trap-primitives.mjs` | `@qa` | The new traps of REQ-LED-08. The install rule for a function property that cannot be replaced: on the named list, or throw. |
| `tools/trap-warm.mts` | `@qa` | Bind again when `fetch` refuses the port, up to 50 times. A way for a test to make the first bind land on a refused port. |
| `tests/e2e/trap.test.ts` | `@qa` | The five new rows of "The trap bites"; "The warm-up survives a port that fetch refuses"; "The trap refuses to install over a function it cannot replace". |
| Every test that asserts something only POSIX can show, in `packages/*/test/` and `tests/` | `@qa` | Declared with the runner's `skip` option off POSIX, with a reason; no early return that counts as passed. No assertion changes. |
| `packages/witness/test/node.test.ts` | `@qa` | The oversized-body test accepts a 413 or a closed connection, and asserts that nothing was recorded and no pad request was made. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa`, or the user (see the owner line of the Pipeline Contract) | The run repeated at the commit on which the slice is declared done, with the complete raw log. |

After these: `@reviewer`, then `@security`, on the resulting commit.

## Decision D-SLC-09: rulings on the last delta review and audit

Ruled 2026-12-05 by `@architect` on the findings reported for `16d0eb5..08f9ffc` (`origin/feature/hardening-qa3`). Nothing here needs a decision from the user.

| Finding | Ruling | Recorded in |
|---|---|---|
| **SEC M-1.** `tools/trap-warm.mts` imports `packages/local/src/ports.ts` during the warm-up, before any trap exists. That core module is evaluated untrapped, and the program later receives the same module instance with whatever it captured. | **No file under `packages/` may be evaluated before the trap is installed, and the trap tools import nothing from there.** The warm-up keeps no port list at all: it treats any failure of its one `fetch` as a refused port and binds again. That needs no copy of the list to keep in step. A test reads the import specifiers of `tools/trap-*.mjs` and `tools/trap-*.mts` and fails on anything that is not a `node:` built-in or the other trap file. Re-importing the core module under a query string is not a remedy: the two instances would still share every global. | REQ-LED-08 |
| **SEC L-1.** `node:http` exports the same `WebSocket` constructor; `http.WebSocket` passes the checker and the trap on the global. | **`WebSocket` and `FormData` join the banned property names. The trap replaces the `WebSocket` export of `node:http`**, and any other export of an allowlisted built-in that is one of the objects it replaces. Checked here on Node 26.13.1: across `node:fs`, `node:fs/promises`, `node:path`, `node:http`, `node:url` and `node:util`, that export is the only such alias of a replaced constructor. | REQ-LED-05, REQ-LED-08 |
| **SEC L-2.** Clock values, process ids and ports chosen by the operating system can be used as entropy. | **Stated in R-12; neither trapped nor banned.** Core code uses clocks legitimately. Review only. | Ledger R-12 |
| **REV 5.** REQ-PAD-10 refuses any directory that is not fully qualified; REQ-WIT-03 lets the witness resolve a relative `--padmgr-dir` once at start, and the code does that. | **REQ-WIT-03 stands; REQ-PAD-10 is narrowed.** The fully qualified rule is for stored settings, which today means `padmgr_dir` in `client.json`. A directory given on a command line may be relative and is resolved once, at start, against the directory the command was started in. No code changes. | REQ-PAD-10 |
| **REV 1.** The POSIX record lacks parts of what D-SLC-08 requires. | **A QA obligation, now listed item by item** in the Pipeline Contract: the run date; the raw-log line number of every POSIX-only test; the POSIX-only mutants (endpoint file modes, capability file modes, the data-directory check of each of the three programs, pad file modes), each made in a scratch copy inside the container, run with a per-test time limit, with the failing test named; the `docker run` command and the image digest in the log, or marked as taken on the host. | Pipeline Contract |
| **REV 2.** The port-list test only shows that listed ports are refused. | **Both directions, as far as a test can go**: every listed port is refused, and a sample of unlisted ports, on which the test starts its own server, is not. Completeness of the list cannot be shown and is said so. | REQ-PAD-04 |
| **REV 3.** A `packages/<name>/src` without a `package.json` is not reported. | **`CORE-DEP`.** Without that file nothing declares the package an ES module or lists its dependencies. | REQ-LED-03 |
| **REV 4.** The re-bind tests hard-code port 6000, which an X server may hold. | **They take a free blocked port at or above 1024 from one shared helper** in `packages/link/test/ports.ts`. | REQ-PAD-04 |
| **REV 6.** On Windows the gate test does not bound what may be skipped. | **By reason, not by number.** Every skipped test must give one of the two known reasons (it can assert only on POSIX; the platform will not create a symbolic link). Any other skip fails the gate test. A count would go stale with the next test added. | REQ-SLC-03 |
| **REV 7.** The witness node answers 413 on a kept-alive connection and then drops it. | **An answer sent without reading the whole request body carries `Connection: close`**, and the node closes the connection once it is sent. That covers the 413 and the refusals at the door. | REQ-WIT-03 |

### Files this decision obligates

**Developer**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/check-core.mjs` | `@dev-backend` | Banned property names gain `WebSocket` and `FormData`. A directory `packages/<name>` with a `src` directory and no `package.json` is `CORE-DEP`. |
| `tools/check-core.test.mjs` | `@dev-backend` | The new row `new http.WebSocket(u)` of "Banned global is rejected"; "A package without a package.json is rejected". |
| `packages/link/test/ports.ts` | `@dev-backend` | One helper that returns a free port from `FETCH_BLOCKED_PORTS` at or above 1024. |
| `packages/padmgr/test/cli.test.ts`, `packages/witness/test/node.test.ts` | `@dev-backend` | The re-bind tests use that helper instead of port 6000. (The test that `--port 6000` is refused binds nothing and keeps its number.) |
| `packages/witness/src/node/server.ts` | `@dev-backend` | `Connection: close` on every answer sent without reading the whole request body, then close the connection. |
| `packages/witness/test/node.test.ts` | `@dev-backend` | "A refusal with an unread body closes the connection". |

Item REV 5 changes no code: `packages/witness/src/node/cli.ts` already resolves `--padmgr-dir` once at start, and `packages/client/src/state.ts` already refuses a `padmgr_dir` that is not fully qualified.

**QA**

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/trap-warm.mts` | `@qa` | Remove the import from `packages/local`. On any failure of the warm-up `fetch`, close the server and bind again, up to 50 times; no port list. |
| `tools/trap-primitives.mjs` | `@qa` | Replace the `WebSocket` export of `node:http`, and any export of an allowlisted built-in that is identical to an object the trap replaces, before the ES-module view is refreshed. |
| `tests/e2e/trap.test.ts` | `@qa` | The new row of "The trap bites"; "The trap tools import no product code". |
| `packages/local/test/ports.test.ts` | `@qa` | "The blocked list matches this Node", both directions. |
| `tests/e2e/gate.test.ts` | `@qa` | "No unexplained skips". |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | Everything item 2 of the Pipeline Contract lists, at the commit on which the slice is declared done. |

After these: `@reviewer`, then `@security`, on the resulting commit.

## Decision D-SLC-10: rulings on the final delta review and audit

Ruled 2026-12-05 by `@architect` on the findings reported for `f0df3a2` (`origin/feature/hardening-qa4`). Audit: clean, one medium and one low finding. Review: changes required, minor findings only. Nothing here needs a decision from the user.

| Finding | Ruling | Recorded in |
|---|---|---|
| **SEC M-2** (present since D-SLC-08). A replacement is a `Proxy` with no `get` handler, so `trapped.prototype.constructor` is the untrapped original. A core file reaches it with computed keys, which the checker cannot read. | **The trap's remedy (b), widened to the whole surface of a replacement.** Checked here first, under the trap at `f0df3a2`: seven routes ran and none was recorded (table below). Two of them go past the auditor's case. `crypto.Hash.prototype.constructor` is not `crypto.Hash` but an inner class Node does not export, and `Object.getPrototypeOf(crypto.Hash)` is that same class. Both produce a working SHA-256. Static functions such as `Certificate.verifySpkac` and `ECDH.convertKey` pass straight through the Proxy. So redefining `prototype.constructor` only where it equals the original would leave three routes open. Every replacement now: reports `Function.prototype` as its prototype; has its original's `prototype.constructor` redefined to it, whatever that held; has its own function-valued properties replaced by the same rules; and is made once per original. Anything it cannot redefine makes the installation throw. Remedy (a) is rejected: for a class, `prototype` is neither writable nor configurable, and a `get` handler must then return the target's own value; checked, it throws. **R-12 gets wording**: computed keys are named, together with the three routes closed and the two kinds of route not shown closed. | REQ-LED-08 (rules 1 to 5, seven new rows of "The trap bites", "No replaced function leads back to an untrapped function", "The trap refuses to install" widened to three examples); ledger R-12 |
| **SEC L-1.** REQ-WIT-03 promises `Connection: close` on every answer given without reading the body, but a non-`POST` with a body (a 405, or `GET /health`) keeps the connection. No smuggling was shown. | **Widen the code, not narrow the sentence.** The rule now turns on the request, not the method: a request that announces a body (`Transfer-Encoding` of any value, or `Content-Length` above zero) and is answered before that body is read to its end gets `Connection: close` and a closed connection, whatever its method and path. A `POST` read in full, and every request with no body, keeps the connection. One rule is simpler to state, to test and to port than a list of methods. | REQ-WIT-03 |
| **REV 1.** No test pins `Connection: close` on the 503 `WITNESS_LOCKED` (a mutant survived); the `Transfer-Encoding` branch of `announcesBody` is untested. | **Two outlines replace the single scenario**: seven rows that must close, including the 503 from a lock whose `holds()` returns false and a door refusal sent chunked with no `Content-Length`, and three rows that must not close. `@qa` then shows three mutants each turn a row red (Files table). | REQ-WIT-03 |
| **REV 2.** The full-range scan fetches `http://127.0.0.1:<port>/` for about 65,450 ports, sending real requests to whatever listens on the developer's loopback, and takes about 58 s. | **The refusal direction asks `chitpad-probe.invalid`**, a name RFC 6761 reserves to never resolve. The connected direction stays on `127.0.0.1` with servers the test starts. Measured on Node 26.13.1, Windows: all 82 listed ports gave `bad port`, all 65,453 others `ENOTFOUND`, no mismatch, 10.1 s. An unlisted port must fail with a name-resolution error, which proves no connection was made. `EAI_AGAIN` is accepted too, since a machine without a resolver gives that. **The time limit and the name-resolution codes are superseded by D-SLC-11**: the scan goes through a refusing dispatcher, an unlisted port fails with cause code `CHITPAD_PROBE`, and the limit is 30 s. The reserved host stays. | REQ-PAD-04 |
| **REV 3.** `posix-run.md` miscounts (line 71 lists seven tests for "six") and miscites (`lo` and `eth0` are log lines 42 and 43, not 41 and 42). The mutant method appears only in the summary, not in the raw log. | **The method goes into the log, and citations are checked.** Every script the container runs is printed into the log before it runs, and each mutant's commands are echoed as they run; the record cites those lines. Before commit, every cited line and every count is checked against the log. The errors themselves go with the next record, which replaces this one. | Pipeline Contract, item 2 |
| **Unexplained failure.** `tests/drills/clone.test.ts`, "A clone with a stale counter is refused without an alarm", failed once in the auditor's Windows run (`enroll-confirm` exit 1, at line 123). It passed 3 of 3 alone, the file is unchanged since `08f9ffc`, and QA's five runs never saw it. | **Investigated to a cause before the slice is done** (QA plan, item 10). The minimum runs, all on Windows at the lane's head: the file alone 30 times; the full `npm test` 3 times; and 5 rounds in each of which the full `npm test` runs while 4 copies of `node --test tests/drills/clone.test.ts` run at the same time. On a failure the stdout and stderr of the failing command are kept. `@qa` may make the drill's failure message carry them; no assertion changes. The cause is named with evidence. A cause in the test is fixed by `@qa`. A cause in the product goes to `@dev-backend` through the orchestrator, with the reproduction. If it never recurs, `@qa` reports what was run, and the item goes to the user as open. | QA plan, item 10 |
| **Housekeeping.** `.gitignore` lacks `.env*`. | **Add it.** No tracked file matches today (checked: `git ls-files` lists none). | Files table |

**Measured before ruling** (Node 26.13.1, Windows 11; scratch copy of `tools/trap-primitives.mjs` with rules 1 to 5 added, against the trap at `f0df3a2`; the walk is the new scenario of REQ-LED-08):

| Item | Trap at `f0df3a2` | Trap with D-SLC-10 | Gate |
|---|---|---|---|
| `fs['mkdtempSync'].prototype['constructor'](prefix)` | ran, made a directory, log empty | recorded `node:fs.mkdtempSync`, threw | recorded |
| `URL['createObjectURL'].prototype['constructor'](blob)` | ran, minted a UUID, log empty | recorded `URL.createObjectURL`, threw | recorded |
| `new crypto.Hash.prototype.constructor('sha256')` | ran, digest `ca978112…`, log empty | recorded `node:crypto.Hash`, threw | recorded |
| `new (Object.getPrototypeOf(crypto.Hash))('sha256')` | ran, digest `ca978112…`, log empty | `TypeError`: not a constructor | no digest |
| `crypto.ECDH.convertKey(P-256 point)` | ran, log empty | recorded `node:crypto.ECDH.convertKey`, threw | recorded |
| `crypto.Certificate.verifySpkac(Buffer.from(''))` | ran, log empty | recorded `node:crypto.Certificate.verifySpkac`, threw | recorded |
| `process.binding.prototype.constructor('crypto')` | reached the original, log empty | recorded `process.binding`, threw | recorded |
| Walk: functions visited / not a replacement | 234 / 111 (fail) | 128 / 1, the delegating `node:crypto.getRandomValues` (pass) | ≥ 100 / 0 outside the delegating list |
| `fetch` POST to a loopback server ("Node's own calls are not counted") | log empty | log empty | log empty |
| Full-range scan on `chitpad-probe.invalid` | — | 82 `bad port`, 65,453 `ENOTFOUND`, 0 mismatches, 10.1 s | 0 mismatches (the time limit is D-SLC-11's) |

Not measured here: the full trapped slice run of REQ-LED-08 with the new trap. `@qa` runs it, and an entry in its trap log is a finding, never an exemption.

### Files this decision obligates

One lane, `feature/hardening-qa5`, cut from the commit that holds this decision. In order: `@dev-backend`, then `@qa`, then `@reviewer` and `@security` on the lane's head.

**Developer** (first)

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `packages/witness/src/node/server.ts` | `@dev-backend` | Every answer to a request that announces a body, sent before that body was read to its end, carries `Connection: close`. That means the door refusals, the 413, the 503 `WITNESS_LOCKED`, every answer to a method other than `POST` (its body is never read), and a 500 sent before the body was read. An answer to a `POST` whose body was read in full, and to a request with no body, does not. `announcesBody` keeps its present definition. |
| `packages/witness/test/node.test.ts` | `@dev-backend` | The two outlines of REQ-WIT-03, "An answer that leaves the body unread closes the connection" (7 rows) and "An answer with nothing unread keeps the connection" (3 rows), replacing the test "a refusal with an unread body closes the connection". The 503 row starts the server with a lock whose `holds()` returns false. The chunked row sends `Transfer-Encoding: chunked` and no `Content-Length`. |
| `.gitignore` | `@dev-backend` | Add `.env*`. |

**QA** (second, on the developer's commit)

| Path | Owning agent | What must change |
| ---- | ------------ | ---------------- |
| `tools/trap-primitives.mjs` | `@qa` | Rules 1 to 5 of REQ-LED-08, in the one function that makes replacements. The map of rule 4 replaces the separate map of replaced constructors that the alias loop reads. The loop that sets `prototype.constructor` of `FormData` and `WebSocket` becomes redundant and is removed. |
| `tests/e2e/trap.test.ts` | `@qa` | The seven new rows of "The trap bites"; "No replaced function leads back to an untrapped function"; "The trap refuses to install over a function it cannot replace", 3 examples. The walk's list of starting places is the list in REQ-LED-08, written out in the test. It is not read from the trap, which exposes nothing to programs. |
| `packages/local/test/ports.test.ts` | `@qa` | Both refusal-direction checks ask `http://chitpad-probe.invalid:<port>/`; the connected direction is unchanged. **Superseded by D-SLC-11** for the full-range test: a refusing dispatcher, cause code `CHITPAD_PROBE` for every unlisted port, time limit 30 s. |
| `tests/drills/clone.test.ts`, and whatever the cause turns out to be | `@qa` | The investigation of QA plan item 10, with the runs listed above. Report the cause, the evidence and the fix, or route a product cause as that item says. |
| none committed (scratch copies) | `@qa` | Mutants, each in a scratch copy, each turning a named test red, all reported. Witness: the 503 branch sends without `Connection: close`; `announcesBody` ignores `Transfer-Encoding`; an answer to a non-`POST` with a body keeps the connection. Trap: remove rule 1, rule 2 and rule 3, one at a time. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | Last, at the lane's final code commit: the run of Pipeline Contract item 2, with the scripts and mutant commands in the log and the citation check. If `@reviewer` or `@security` then cause a change to anything else, the run is made again. |

After these: `@reviewer`, then `@security`, on the commit that adds the record. The slice is declared done at that commit only if both pass, QA plan item 10 has nothing open, and the record's run commit differs from it only in `docs/verification/` (widened to `docs/verification/` and `docs/specs/` by D-SLC-12; Pipeline Contract item 2).

## Decision D-SLC-11: the full-range port scan, the trap caveats, the clone drill

Ruled 2026-12-06 by `@architect` on what `@qa` reported from `origin/feature/hardening-qa5` at `751663e`. One item needs the user: OQ-SLC-14.

| Finding | Ruling | Recorded in |
|---|---|---|
| **The full-range scan overruns 60 s beside the rest of `npm test`** (Windows). Alone it takes about 10 s and 14 CPU-seconds; in 3 full runs at `46e2797` two hit the 60 s limit and one took 59.9 s; beside overlapped suites it took 83 s and 92 s. `@qa` raised the limit to 120 s (`4353a5b`), assertions unchanged. | **120 s does not stand; the scan becomes cheaper and keeps all 65,535 ports.** A wall-time limit is meant to catch a hang, and 120 s set from four loaded runs is only a guess at the next, busier one. The cost is not `fetch`: it is one name lookup per port, run through the operating system's resolver on libuv's small thread pool, so it grows with whatever else the machine is doing and 256 requests in flight do not help it. The test now hands `fetch` a **refusing dispatcher**: a plain object written in the test whose `dispatch` fails the request at once (through `handler.onResponseError`) with an error whose `code` is `CHITPAD_PROBE`. `fetch` makes its bad-port check before it hands a request to a dispatcher, so the completeness proof is unchanged, and no lookup and no connection is made. Two guards keep it a proof. (1) **Every** port is asked through the dispatcher, the listed ones included, and each listed port must come back as `bad port`. That shows, on this Node, that the check comes before the dispatcher; if a later Node moved it into its own dispatcher, the listed ports would come back as `CHITPAD_PROBE` and the test would fail rather than pass blind. (2) An unlisted port must fail with `CHITPAD_PROBE` and nothing else. If a later Node ignored the `dispatcher` option, the answer would be `ENOTFOUND` and the test would fail, and the host is still `chitpad-probe.invalid`, so even then nothing is connected to. No per-request `AbortSignal` is needed. **Time limit 30 s** (**40 s since D-SLC-14**, which applied the rule below to `@qa`'s measured times; the reporting line is half the limit, now 20 s). **Rule for the limit**: it is set by `@architect`, at least 20 times the wall time of the scan alone and at least twice the slowest time `@qa` measures under the heaviest load the spec asks for (today, D-SLC-10's 5 rounds of the full `npm test` beside 4 copies of the clone drill). A run that comes within half of the limit is reported, and nobody changes the number but `@architect`. The other two port tests (every listed port without a dispatcher, and the connected direction) are unchanged. | REQ-PAD-04 ("The blocked list matches this Node") |
| **Trap caveat: `crypto.subtle.constructor.supports` stays untrapped.** | **Accepted, recorded.** It is reached from an instance (`crypto.subtle`), which is the first of the two kinds of route R-12 already names as not shown closed. It is `SubtleCrypto.supports(operation, algorithm)` and returns a boolean; it yields no hash, no random value and no key. | Ledger R-12 |
| **Trap caveat: inherited statics of a parent class are not shown closed.** A static function defined on the parent of an original class, reached other than through the replacement, is not shown to be replaced or recorded. | **Accepted, recorded.** Rule 2 of REQ-LED-08 makes a replacement report `Function.prototype` as its prototype, so the parent is not reached from the replacement; other routes to it are the second kind R-12 names. Stated in R-12 by name so that a reader does not take rule 3 (own function-valued properties) to cover inherited ones. | Ledger R-12 |
| **Unexplained failure, still open.** `tests/drills/clone.test.ts:43` failed with `link alice.w1.1 is not registered` after `cloneLink` restarted the genuine pad manager. About 1 failure in 650 runs on Windows; no cause named. `@qa` added evidence capture (`325763e`): `cloneLink` now fails at once, with the restarted pad manager's stderr, when that manager could not take back a link at startup. | **An open item for the user, not noise** (QA plan item 10). It is not closed by the rarity, by a retry, or by the evidence capture, which only makes the next failure explain itself. The slice is not declared done on `@qa`'s word while it is open; the user decides, OQ-SLC-14. | Pipeline Contract, item 3; OQ-SLC-14 |

**Measured before ruling** (Node 26.13.1, Windows 11, 2026-12-06; scratch script outside the repository with the scan's loop and either the reserved host alone or the reserved host with the refusing dispatcher; 256 in flight unless stated). The scan inside `npm test` was not measured here: `@qa` measures it under the load named in the rule above, and the 30 s limit is unmeasured in that setting until then.

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| D-SLC-10 scan, reserved host, alone | 82 `bad port`, 65,453 `ENOTFOUND`, 10.3 s wall, 16.0 CPU-s | 60 s | pass alone; fails beside `npm test` (QA) |
| D-SLC-10 scan, 2 copies beside 8 dispatcher scans | 29.6 s and 33.1 s wall, about 22 CPU-s each | — | (the load-sensitivity the ruling removes) |
| Dispatcher scan, alone, 3 runs | 82 `bad port`, 65,453 `CHITPAD_PROBE`, 0.8 to 0.9 s wall, 1.7 to 1.9 CPU-s | 30 s | pass |
| Dispatcher scan, 1 request in flight | same counts, 0.8 s wall, 1.8 CPU-s | 30 s | pass |
| Dispatcher scan, 8 copies at once beside 2 D-SLC-10 scans | same counts in each, 2.5 s wall each, 4.0 to 4.6 CPU-s | 30 s | pass |
| Dispatcher scan, alone, on a busy host later | same counts, 3.3 s wall, 4.4 CPU-s | 30 s | pass |
| Known-bad case: the `dispatcher` option ignored (the reserved-host run without it, read against the new rule) | 65,453 `ENOTFOUND`, 0 `CHITPAD_PROBE` | every unlisted port `CHITPAD_PROBE` | fail, as it must |

### Files this decision obligates

One lane, `feature/hardening-qa6`, cut from the commit that holds this decision. `@qa`, then `@reviewer` and `@security` on the lane's head.

| Path | Owning agent | What must change |
|---|---|---|
| `packages/local/test/ports.test.ts` | `@qa` | The full-range test of the REQ-PAD-04 scenario as amended: a refusing dispatcher written in the test; all 65,535 ports asked through it, listed ones included; listed ports `bad port`, all others cause code `CHITPAD_PROBE`; host `chitpad-probe.invalid`; no per-request signal; time limit 30 s, and the comment that names 120 s goes. It passes `npm run typecheck` and `npm run lint` with no `@ts-` directive and no lint-disable comment. The listed-port test and the connected-direction test are unchanged. |
| none committed (scratch copies) | `@qa` | Two mutants, each turning the full-range test red, reported: remove one port from `FETCH_BLOCKED_PORTS`; make the dispatcher fail with a different code. |
| none committed | `@qa` | The scan's time under D-SLC-10's load (5 rounds of the full `npm test` beside 4 copies of `node --test tests/drills/clone.test.ts`), reported with the slowest run. If it exceeds 15 s, report it to `@architect`; do not change the limit. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | Last, at the lane's final code commit, as Pipeline Contract item 2 requires. |

After these: `@reviewer`, then `@security`, on the commit that adds the record.

## Decision D-SLC-12: the trap's replacements, the record of a call, `node:util`, the run commit, the clone drill

Ruled 2026-12-06 by `@architect` on the final audit at `751663e` (SECURITY: CLEAN, one medium finding, M-3, and one low, L-2) and the final review at `751663e` (CHANGES_REQUIRED, two minor issues). It also records the user's decision on OQ-SLC-14 (2026-12-06, relayed by the orchestrator): **keep investigating**. The alternative, declaring the slice done with the failure recorded as open, was rejected. The ruling was written on `feature/hardening-qa7-spec`, cut from `a7d45b0` (D-SLC-11), which differs from `751663e` only in `docs/specs/`.

| Finding | Ruling | Recorded in |
|---|---|---|
| **SEC M-3 (medium).** Every replacement is `new Proxy(original, …)`. `util.inspect(f, { showProxy: true })` formats the Proxy's target and calls a custom inspect function found on the target's prototype chain, `Object.prototype[inspect.custom]` included, with `this` set to the original. The auditor's proof of concept was a core file in `packages/client/src/` that imports `inspect` from `node:util` and reaches `URL[k]` with `k = 'create' + 'ObjectURL'`. The checker passed it, and it got back the original, which minted a UUID with an empty trap log. The same worked for `fs.mkdtempSync`, the `WebSocket` of `node:http`, `crypto.randomBytes` and `crypto.createHash`. | **A replacement is no longer a Proxy** (rule 1 of REQ-LED-08 rewritten). It is an ordinary function made by the trap: a `function` expression with the original's `prototype` object where the original has one, a method otherwise. Its `name` and `length` are copied, its prototype is `Function.prototype`, and the original is held only in the trap's map. Rule 3 now copies the original's own properties onto the replacement, function-valued ones as their replacements, so nothing a program read through the Proxy is lost. Rules 2, 4 and 5 stand. **The route is wider than reported.** Checked under the trap at `751663e`: `showProxy` is not needed. With default options `inspect` reads the custom-inspect key from the Proxy's target, so an accessor at `Object.prototype[Symbol.for('nodejs.util.inspect.custom')]` receives the original as `this`, and `console.log(f)` does the same with **no import at all**. So a ban on `inspect` or on `node:util` would not close it. Only taking away the Proxy does, and with it every other part of Node that looks inside one. **`util.inspect` is not patched**: its options are shared with all of Node, and `console` reaches it regardless. **Other ways of looking inside a function** are judged in REQ-LED-08 (`util.types.isProxy`, `process.binding('util')`, `internalBinding`, `structuredClone`, `node:v8`, `node:vm`, stack traces). With no Proxy none of them returns an original, so the list need not be complete. **`node:util` is narrowed to `parseArgs`** (REQ-LED-04). The core uses it for nothing else: the four `cli.ts` files import `parseArgs` and only that. This is defence in depth, not the control. **The walk grows** (REQ-LED-08, "No replaced function leads back to an untrapped function"). A capture module loaded before the trap records the originals, so the test no longer depends on `util.types.isProxy`. Every function visited is inspected three ways with a collector on `Object.prototype`, and no visited or collected function may be an original. **Five new rows of "The trap bites"**, the auditor's proof of concept first. | REQ-LED-08 (rules 1, 3 and 5; five rows; the walk and "The walk bites"; "Other ways of looking inside a function"); REQ-LED-04; ledger R-12 |
| **SEC L-2 (low).** `crypto.Certificate.prototype.verifySpkac`, `exportPublicKey` and `exportChallenge` are the same function objects as the statics the trap replaces, but are left untouched. | **Rule 6 of REQ-LED-08.** Once all replacements exist, a property of an original's `prototype` object whose value is an original in the trap's map (rule 4) is redefined to its replacement. One that cannot be redefined, or a getter or setter in the map, makes the installation throw. On Node 26.13.1 it changes exactly these three properties (measured). The walk gains the edge from a function to every function held by its `prototype` object, and that edge is what shows rule 6 is needed: under the trap at `751663e` the walk finds the three originals by it. Prototype methods that are not originals in the map (`Hash.prototype.update`) still need an instance, as R-12 says. | REQ-LED-08 (rule 6; three rows; fourth example of "The trap refuses to install"; the walk's edge); ledger R-12 |
| **Found while ruling: a caught trapped call can leave no record.** The trap looks up its caller through `new Error().stack` and string methods before it writes the record. A program that sets `Error.prepareStackTrace` to throw, or to return an object, or that replaces `String.prototype.split`, makes that lookup throw before the record is written. If it then catches the trap's error, the log stays empty. Measured: 3 of 5 attempts under the trap at `751663e`. No primitive is reached, but the trapped run of REQ-LED-08 is judged by an empty log. | **Rule 7 of REQ-LED-08.** The caller lookup sits inside a guard, and on any failure the caller is recorded as empty. The primitive's name is written on every call. New outline "A call is recorded whatever the program has changed", three rows. | REQ-LED-08 (rule 7; the outline) |
| **REV Issue 1.** The spec says 60 s for the port scan, the test at `751663e` says 120 s, and D-SLC-11 ruled a refusing dispatcher with a 30 s limit. | **D-SLC-11 governs.** The scan goes through a refusing dispatcher, an unlisted port fails with cause code `CHITPAD_PROBE`, and the limit is 30 s (40 s since D-SLC-14). `pad-manager.md` (REQ-PAD-04, "The blocked list matches this Node") already says 30 s and the dispatcher; checked, no 60 s and no `ENOTFOUND` left there. D-SLC-10's finding row, its measured table and its Files row are now marked superseded and no longer state 60 s. The 120 s at `4353a5b` goes when D-SLC-11's Files table is done: no `feature/hardening-qa6` branch exists on `origin` (checked 2026-12-06), so this decision's lane carries that table. **Pipeline Contract item 2 is amended.** The slice-done commit may differ from the POSIX run's commit in `docs/verification/` and `docs/specs/`, so a ruling written after the run does not force another run. A change to any other file does. | Pipeline Contract item 2; D-SLC-10 (rows marked) |
| **REV Issue 2, and the clone drill's failure** (QA plan item 10, OQ-SLC-14). | **The user decided: keep investigating.** OQ-SLC-14 is closed as a question; the investigation below is open work. It has a closing condition, and a bound after which `@qa` stops and the user is asked again. The capture at `harness.ts:547-548` is replaced, because it can miss the line it looks for. The auditor's lead, a reused process id, is tested, not assumed. Two more leads in the lock code are named. A product change is ruled out for the first lead and left to a ruling with evidence for the other two. | Pipeline Contract item 3; OQ-SLC-14; ledger R-15 |

### The clone drill: what is known

The failure, about once in 650 Windows runs: `tests/drills/clone.test.ts:43` (`world.link('alice', LINK)`) throws `link alice.w1.1 is not registered at <alice's data directory>` (`harness.ts:300`). That happens after `cloneLink` has killed alice's pad manager with `SIGKILL`, removed its `padmgr.lock`, copied the pad directory without its lock files, started the clone's manager, and started alice's manager again. D-SLC-10's run saw the same file fail once at `enroll-confirm` (exit 1, line 123), also after a `cloneLink`. Both are what a restarted manager that did not take back `alice.w1.1` would cause.

**The capture can miss its line.** At startup the manager registers each pad directory from `links.json`. When one cannot be registered it writes `link unavailable at startup (<code>): <dir>` to stderr and skips the directory (`packages/padmgr/src/server.ts:217`). `cloneLink` reads `restarted.err` at the moment the ready line arrives on stdout (`harness.ts:547-548`). stdout and stderr are separate pipes, and nothing orders the two arrivals at the test process, so the stderr line can arrive after the check has passed. The capture then shows nothing, and the failure surfaces later at line 43 as before.

**Three leads in the code.** They are leads, not causes. All three end with the manager skipping the link, and each leaves different evidence:

| Lead | Path in the code | Startup line | `<pad dir>/lock` at failure | Process the lock names |
|---|---|---|---|---|
| **H1, a reused process id** (the auditor's and reviewer's lead). `cloneLink` removes `padmgr.lock` but not the `lock` of alice's pad directories, which still name the killed manager. If the operating system gives that id to a live process before the restart (the clone's manager is the next process started), `isProcessAlive` says it is held. | `packages/local/src/lock.ts:139`, `LockedError`, then `server.ts:247-251` `PAD_LOCKED` | `(PAD_LOCKED)` | the killed manager's id | alive |
| **H2, a takeover rename that Windows refuses.** The lock names the dead manager, so the restarted one takes it over: it writes a temporary file and renames it over `lock`. If another process has `lock` open without sharing delete (a scanner, an indexer, or the dying manager's handle), the rename fails with `EPERM`, `EACCES` or `EBUSY`. That counts as a lost takeover, and after five tries in a row with no pause it ends in `LockedError`. | `lock.ts:150-156` and `:162` | `(PAD_LOCKED)` | the killed manager's id | not alive |
| **H3, a lock file Windows will not let it read.** `readOwner` rethrows any read error other than `ENOENT`. That is not an `ApiError`, so the startup line carries the error's name. | `lock.ts:67-71`, `server.ts:214-217` | `(Error)` | the killed manager's id | not alive |

**Measured against H1** (Windows 11, 2026-12-06, scratch `reuse.mjs`): a process was started and killed, then up to 5,000 short-lived processes (`cmd.exe /d /c exit 0`) were started in turn, about 53 s each time. In 3 attempts no process was given the killed id. Immediate reuse is therefore not the rule on this machine, and H1 is less likely than it looked. It is not ruled out: a busy machine allocates differently.

### The investigation (`@qa`)

**D1. Capture that cannot miss** (`tests/support/harness.ts`, committed). In `cloneLink`:
1. Before the kill, read the link ids of `party` through its running manager (`listLinks`) and the id of that manager's process.
2. After `restartPadmgr`, read the link ids again through the restarted manager. Every id from step 1 must be there. The check at lines 547-548 is removed.
3. If an id is missing, or `listLinks` fails, wait until the restarted manager's stderr has had no new data for 1,000 ms, and at most 10 s. Then throw an error that carries:
   - the missing ids;
   - the restarted manager's whole stderr as read then;
   - the record of D2;
   - for each pad directory in `party`'s `links.json`, the text of its `lock`, whether the process it names is alive (`isProcessAlive` of `@chitpad/local`), and whether `lock.takeover` exists.

`cloneLink` never retries, restarts again or registers a link again to make the drill pass.

**D2. A record of process ids** (same file, committed). Each `cloneLink` call makes one record:
- the killed manager's id;
- the clone manager's id;
- the restarted manager's id;
- for each of `party`'s pad directories, the id in its `lock` just before the restart, and whether that process was alive then.

The record goes into every failure of D1. When the environment variable `CHITPAD_DRILL_PIDLOG` names a file, the record is also appended to it as one JSON line on every call, pass or fail. Investigation runs set it; `npm test` does not.

**D3. Reproductions.** Scratch, Windows. Each is run at least 5 times, and each run reports the startup line, the drill's failure text and the D2 record.
- **R1 (H1, injected).** After the kill and before the restart, write into the `lock` of alice's `w1` pad directory the id of a live process: the clone manager's, which is what an immediate reuse would look like. Expected: the startup line `(PAD_LOCKED)` for that directory, then D1's error naming `alice.w1.1`.
- **R1n (H1, natural).** After the kill, start short-lived processes until one is given the killed id, keep that one alive, then restart. At most 20,000 processes per attempt and 3 attempts.
- **R2 (H2).** During the restart, hold that `lock` open from a process that does not share delete, for example PowerShell `[System.IO.File]::Open(<lock>, 'Open', 'Read', 'Read')`. Expected: `(PAD_LOCKED)`, with the lock still naming the dead manager.
- **R3 (H3).** The same, with `FileShare` `None`. Expected: `(Error)`.

R1 is also committed as a test of D1: `tests/drills/clone.test.ts`, "cloneLink names a link the restarted manager could not take back". `cloneLink` takes an optional hook that runs just before the restart; the test writes the live clone manager's id there. It asserts that `cloneLink` rejects, and that the error names `alice.w1.1`, contains `link unavailable at startup (PAD_LOCKED)`, and shows the injected id as alive.

**D4. Runs, with a bound.** The runs are made at the commit that has D1, D2 and the committed test, and **no remedy**. They are runs of `node --test tests/drills/clone.test.ts` on Windows with `CHITPAD_DRILL_PIDLOG` set. At least 500 of them are made under D-SLC-10's load (rounds of the full `npm test` beside 4 copies of the file); the rest alone or 4 copies at once. On the first failure, keep its whole output and stop. **Bound: 2,000 runs of the file (6,000 `cloneLink` calls) or 8 hours of run time, whichever comes first.** At the reported rate of 1 in 650, 2,000 runs see at least one failure with a probability of about 95%. The file takes about 8 s alone (1 run measured). Report:
- the runs made and the failures;
- how many D2 records show the killed id alive at restart;
- every startup line seen.

**D5. When the item is closed.** It is closed when (1) and (2) both hold.
1. **A cause is named**, in one of two ways:
   - (a) A failure caught by D1 whose evidence names it. By the table above: a lock naming the killed id, which is alive, is H1. A lock naming the dead killed id with `(PAD_LOCKED)` is H2. `(Error)` is H3. Any other evidence is named for what it shows, or reported as not understood.
   - (b) A reproduction of D3 that gives the same chain: the restarted manager does not take back `alice.w1.1`, and the drill fails with `link alice.w1.1 is not registered` or at `enroll-confirm`. **Together with that**, D4 must show that the reproduction's precondition happens in real runs. For H1, at least one D2 record must show the killed id alive at restart. For H2 or H3, at least one `link unavailable at startup` line must have been seen in D4, from a run that passed or failed. A reproduction whose precondition never shows up does not close the item: it shows a possible cause, not the cause.
2. **The remedy for that cause is in place and shown to work.** D-SLC-10's minimum runs pass at the remedy's commit with D1 and D2 still in place: the file alone 30 times, the full `npm test` 3 times, and 5 loaded rounds. A test-side remedy also has a test of its own, below.

**Remedy, by cause.**
- **H1: test-side, `@qa`; the product does not change.** After the kill, and before the clone's manager starts, `cloneLink` removes the `lock` of each of `party`'s pad directories whose text is exactly the killed manager's id. A lock naming any other id stays, and D1 reports it. This is the same reasoning by which `cloneLink` already removes `padmgr.lock` (`harness.ts:530-532`). The drill is about clone detection, and stale-lock takeover is tested by REQ-PAD-04's own scenarios and by the drills that kill and restart on purpose (`crash-mid-send`, `pad-refusals`, `capability`), which keep doing so. Its test: in `clone.test.ts`, a pad lock naming the killed id is removed, and one naming another id stays and fails as R1 does.
  **Why the product does not change for H1** (the question put to this ruling). A manager cannot tell a reused process id from a second live manager, and taking over a lock held by a live manager would let two managers use one pad, which is the failure the lock exists to prevent. A manager that fails closed and names the directory is right. R-15 now names this case, and how an operator recovers.
  Considered and rejected: a lineage rule, "a pad lock naming the process that held this data directory's stale `padmgr.lock` is stale". It rests on the same liveness judgement, and that judgement fails first: when the id has been reused, `padmgr.lock` looks held too and the manager does not start at all. It would add state to close only one ordering.
  Also rejected: recording a process's start time in the lock. Node has no portable way to read another process's start time.
- **H2 or H3: product behaviour, ruled by `@architect` before any code.** A sharing error that lasts a moment at startup leaves a link out of service until the next restart. That fails closed, but it is the product's behaviour on Windows, not the test's. `@qa` reports the evidence: the error code, the step in `acquireLock`, and the D2 record. `@architect` then amends REQ-PAD-04, and only after that does `@dev-backend` change `packages/local/src/lock.ts` or `packages/padmgr/src/server.ts`. The direction is set now, so that nobody gets ahead of the ruling: a bounded retry on a sharing error only, that is `EPERM`, `EACCES` or `EBUSY` on reading the lock or on the takeover rename. Never on a lock that names a live process. The startup line names the code. The bound is not set here: no measurement exists yet to set it from.
- **Any other cause:** to `@architect`, with the evidence.

**At the bound with no cause named:** `@qa` stops and reports D4's figures, the D2 summary and the results of D3. The orchestrator takes them to the user. The item stays open and the slice is not declared done; the user decides what follows. Nobody runs further batches without that decision.

### Measured before ruling

Node 26.13.1, Windows 11, 2026-12-06. The trap measurements used scratch copies of `tools/trap-primitives.mjs` from `a7d45b0`, identical to `751663e` outside `docs/specs/`. "Scratch trap" means that copy with rules 1, 3, 6 and 7 as worded here. Details are in the ledger's verified facts.

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| Proof of concept, `showProxy` route, under the trap at `751663e` | original back for all five functions; UUID minted, bytes, digest `ca978112…`, directory made; log empty | log names the primitive, no output | fail, as it must (known bad) |
| Accessor route with default `inspect`, and `console.log` with no import, under the trap at `751663e` | the same five originals back | the same | fail, as it must (known bad) |
| All three routes under the scratch trap | only the replacement comes back; calling it records and throws | the same | pass |
| `Certificate.prototype` methods under the trap at `751663e` / under the scratch trap | 3 ran, log empty / 3 recorded under the static names | 3 recorded | fail / pass |
| Evasion of the record (5 attempts) under the trap at `751663e` / under the scratch trap | 3 lost / 0 lost | 0 lost | fail / pass |
| The new walk under the scratch trap | 235 visited, 0 originals visited, 0 originals collected, log empty | ≥ 200 visited, 0, 0, empty | pass |
| The new walk under the trap at `751663e` | 238 visited, 3 originals visited, 127 collected | 0, 0 | fail, as it must (known bad) |
| "The walk bites", no trap | 518 visited, 185 originals | ≥ 150 originals | pass |
| `trap.test.ts` and `slice.test.ts` with the scratch trap in a detached worktree at `a7d45b0` | 61 tests: 58 pass; 3 fail, exactly those this ruling changes (the extensibility row, the walk's `isProxy` check, the rule-4 test's `isProxy` check) | the rest pass | pass |
| PID reuse, 3 attempts of 5,000 processes | 0 reuses | — | (informs H1) |
| `clone.test.ts` alone | 3 tests, 8 s wall | — | (sizes D4) |

Not measured here: the 30 s limit of D-SLC-11 under load (`@qa` measures it under that decision's Files table), the checker rule for `node:util` (no checker change was made in scratch), and every part of D3 and D4.

### Files this decision obligates

One lane, `feature/hardening-qa7`, cut from the commit that holds this decision. It carries D-SLC-11's Files table as well, unchanged. Order: `@dev-backend` (the checker; not product code, but the checker is `@dev-backend`'s by the precedent of D-SLC-08 and D-SLC-09), then `@qa`. Only if D5 names a product cause: `@architect`, then `@dev-backend`, then `@qa` again. Then the POSIX run, then `@reviewer` and `@security`.

**Developer** (first)

| Path | Owning agent | What must change |
|---|---|---|
| `tools/check-core.mjs` | `@dev-backend` | REQ-LED-04's rule for `node:util`: only named imports of `parseArgs`, local alias allowed; everything else that names `node:util` is `CORE-IMPORT`. The rule is fixed in the checker, not read from the manifest. |
| `tools/check-core.test.mjs` | `@dev-backend` | The ten rows of "node:util gives parseArgs and nothing else" and "parseArgs from node:util passes". No existing test changes. A mutant in a scratch copy (the new check removed) turns the ten rows red, reported. |

**QA** (second, on the developer's commit)

| Path | Owning agent | What must change |
|---|---|---|
| everything in D-SLC-11's Files table | `@qa` | As that table says. Done first in this lane. |
| `tools/trap-primitives.mjs` | `@qa` | Rules 1, 3, 5, 6 and 7 of REQ-LED-08 as reworded, in the one function that makes replacements, plus the final pass of rule 6 after every replacement exists. The check that refuses an original that is not extensible goes, since rule 1 no longer needs it. The header comment says what a replacement now is. Nothing else changes. |
| `tests/e2e/trap.test.ts` | `@qa` | The eight new rows of "The trap bites" (five for M-3, three for L-2). The outline "A call is recorded whatever the program has changed" (3 rows). The fourth example of "The trap refuses to install". The extensibility row is removed: this is a requirement change made by this ruling (rule 1), not a weakened test. The walk is rewritten as REQ-LED-08 now states it: a capture module loaded with `--import` before the trap, written out in the test and importing only `node:` built-ins; the prototype-object edge; three `inspect` calls per function with the collector; at least 200 visited; log empty. "The walk bites" (at least 150 originals without the trap). In the rule-4 test, `util.types.isProxy` is replaced by "not in the set of originals" from the same capture module; its seven identities stay, and `Certificate.prototype.verifySpkac === Certificate.verifySpkac` is added. |
| `tests/support/harness.ts` | `@qa` | D1 and D2; the optional hook that `cloneLink` runs just before the restart. Lines 547-548 go. |
| `tests/drills/clone.test.ts` | `@qa` | "cloneLink names a link the restarted manager could not take back" (D3, R1). No existing assertion changes. |
| none committed (scratch) | `@qa` | D3 (R1, R1n, R2, R3) and D4, reported as D4 says, with the D2 log file. |
| `tests/support/harness.ts`, `tests/drills/clone.test.ts` | `@qa` | Only if D5 names H1: the remedy and its test, then D-SLC-10's minimum runs. For any other cause, stop and report. |
| none committed (scratch copies) | `@qa` | Mutants, each turning named tests red, all reported. A replacement made as `new Proxy(original, …)` again: the five M-3 rows and the walk. Rule 6 removed: the three L-2 rows and the walk. Rule 7's guard removed: the recording outline. D1's check of link ids removed: the committed test of D3. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | **A new container run, last, at the lane's last code commit**, as Pipeline Contract item 2 requires, in a container the user has started. The record at `751663e` does not stand for this lane. |

After these: `@reviewer`, then `@security`, on the commit that adds the record. The slice is declared done at that commit only if all four hold: both pass; Pipeline Contract item 3 is closed under D5, or the user has decided otherwise after the bound; QA plan item 10 has nothing else open; and the record's run commit differs from it only in `docs/verification/` and `docs/specs/`.

## Decision D-SLC-13: sharing errors in the lock procedure, the clone drill's cause, three test findings

Ruled 2026-12-06 by `@architect` on `@qa`'s report from the lane `feature/hardening-qa7` at `33f2ec0` (it holds the checker change `0b3afaf` and `@qa`'s trap, port and harness work). Written on `feature/hardening-qa8-spec`, cut from `33f2ec0`. `@qa` made no change to product code.

| Finding | Ruling | Recorded in |
|---|---|---|
| **A product defect in the lock procedure** (`packages/local/src/lock.ts`). `readOwner` (line 68) and `createExclusive` (line 80) rethrow `EPERM` when another process is releasing the same lock file on Windows. Only the takeover rename treats `EPERM`, `EACCES` and `EBUSY` as a lost race. `@qa`'s reproduction: 8 processes take and release one lock in a loop for 20 s; each saw errors other than `LockedError`, 54 to 90 `EPERM` at the creation and 64 to 90 at the read, out of about 12,000 attempts. Seen in real runs: round B5 of a loaded full suite failed `tests/drills/one-process.test.ts:88` (REQ-WIT-11) with `EPERM ... open '...\client-bob\client.lock'` from the read. | **A sharing error is a lock in transition, retried a bounded number of times, and never the operating system's error.** REQ-PAD-04 gains the paragraph "Sharing errors". `EPERM`, `EACCES` and `EBUSY` from any file operation of steps 1 to 4 end the attempt; the next attempt starts at step 1 and judges the lock afresh. At most 12 attempts, with pauses of 1, 2, 4, 8, 16, 32, 64, 128, 200, 200 and 200 ms between them. When they run out, the result is `LockedError` with `osCode`, which every caller already maps to its held outcome. Every other code is a real failure, thrown at once. `holds` retries its read and returns false when every read fails; release retries its delete and otherwise leaves the file. The retry never makes a process the holder: only the two existing steps do. Measured below. | REQ-PAD-04 ("Sharing errors", 8 new scenarios); REQ-WIT-11; ledger R-15 |
| **The clone drill** (D-SLC-12, Pipeline Contract item 3). R3, which keeps alice's pad `lock` open without sharing across the restart, gives the whole chain 5 times in 5. Can the item close on H3? | **Not yet, on the evidence named.** R3 shows that H3 can cause the failure. D5(1)(b) also requires the precondition in D4's real runs: a `link unavailable at startup` line. The real-run `EPERM`s named in the report are not that line, and their mechanism is absent from `cloneLink`. See "The clone drill" below for what closes it. | Pipeline Contract item 3; D-SLC-12 D5 (unchanged) |
| **A stand-in server on a refused port.** `packages/witness/test/node.test.ts` (the impostor test, from line 500) binds port 0 and does not bind again when the operating system hands it a port that `fetch` refuses. The witness then cannot reach it, and the test fails at "was asked nothing". | **Test-side, `@qa`.** It is the same fault D-SLC-08 fixed elsewhere. Every test server that binds port 0 and is then reached by `fetch` binds through `untilFetchable` of `packages/link/test/ports.ts`, the one shared helper for this; `freeBlockedPort` is for the opposite case and is not used here. Found by the same search, the same fault: `packages/client/test/cli.test.ts` (impostor, about line 411), `packages/local/test/call.test.ts` (`standIn`, about line 44), and the script that `tests/e2e/trap.test.ts` writes (about line 368). That script runs under the trap and cannot import a test helper, so the test writes `FETCH_BLOCKED_PORTS` into it as a literal, and it binds again, at most 50 times, while it lands on one. `packages/witness/test/fake-padmgr.ts` already does this. No assertion changes. | Files table |
| **The gate test's nested runs fail under overlap** (run A2). | **No change to the spec or to the gate's assertions.** `tests/e2e/gate.test.ts` runs the full `npm test` again inside a clean clone, twice. A nested failure is the failure of the inner test that failed, and it is judged and fixed as that test: a lock `EPERM` by this decision, the impostor's port by the row above, anything else reported to `@architect`. It is never put down to the nesting or to the load. `@qa` names the inner failing test of each A2 nested failure from the failure message. Only if the message's 4,000-character tail does not name it may `@qa` widen the message to carry every `✖` line of the nested output (diagnostics only). | Files table |
| **A loser of the eight-manager race exited 4294967295** (`tests/e2e/padmgr-lock.test.ts`, run A2, unloaded). | **Not explained by this defect.** A sharing error from the lock procedure in the pad manager reaches `run` in `packages/padmgr/src/cli.ts`, which returns 1, and a rejected `run` would also end with 1. 4294967295 (`0xFFFFFFFF`) is neither. It is an unexplained failure under QA plan item 10, not a flake. `@qa` reports the loser's stderr, which the assertion message of A2 already carries. If it names a cause, that goes to `@architect`. The test's message also gains the loser's `signalCode` (diagnostics only). | QA plan item 10; Pipeline Contract item 3; Files table |

### Why a bounded retry, and why these numbers

A sharing error is not a judgement of the lock. It says that the file could not be opened at that moment, most often because the holder is removing it. The release deletes the file while a contender is reading it; Windows keeps it in a "delete pending" state until the reader closes it, and an open in that window fails with `EPERM`. The state ends within microseconds to milliseconds. So there are two things to avoid. Turning the error into a judgement would be wrong: "held" from a single error makes a start fail that would have succeeded a millisecond later, and "absent" or "stale" could make two holders. Passing the error up as it stands is the defect. Retrying the attempt from step 1 keeps every judgement the procedure makes, liveness included, on a successful read.

The bound is 12 attempts. In every measured run no attempt needed more than 3, under 8 and 16 contending processes and beside 40 busy processes on 32 logical processors, so 12 leaves a margin of 4 times. The pauses double from 1 ms and stop at 200 ms, so a short transition costs a short pause and a long one is not polled hard. They are fixed, not jittered: jitter needs a random source, which the core path may not use (REQ-LED-05), and contenders separate anyway because each reaches the transition at a different moment. On Windows a requested pause is rounded up to the timer tick, about 15.6 ms, so the 855 ms requested comes to about 1 s. That is the longest a start, a command or a request on the pad manager waits on a lock file that stays unavailable, and then it fails closed. A longer bound would protect only against a program that holds a lock file open without sharing for seconds, such as a scanner. That case fails closed as held (ledger R-15), with the code named.

The pause is synchronous (`Atomics.wait`), because `acquireLock` and `holds` are synchronous, and `holds` runs before every `send` and `receive` of the pad manager. Making them asynchronous would change every caller for a wait that, in measurement, came in fewer than 1 attempt in 250 under contention, and cannot come at all without a second process on the same lock file.

### Safety invariants

These hold for every path of the procedure, with or without sharing errors. Each is shown by a scenario or a mutant below.

1. **Never two holders.** A process holds a lock only after its own exclusive creation of `lock` succeeds, or after its rename succeeds while it holds `lock.takeover`, having read the same dead process id twice. A sharing error never stands in for either.
2. **A live owner is never taken over.** Each attempt reads `lock` again and asks whether its process is alive. Nothing read before a sharing error is used after it.
3. **Fail closed.** When the bound runs out, the lock is not taken. A start or command fails as held (exit code 3), a registration fails with 423 `PAD_LOCKED`, and `holds` is false. No caller proceeds without the lock.
4. **Nothing is left behind silently.** `lock.takeover` created by an attempt is deleted before the pause. Only if that delete fails 12 times is it left, and a later takeover then fails with the message that names it (ledger R-15). A release that cannot delete leaves `lock` naming its own process, which is stale, and taken over, once the process has ended.
5. **Real failures stay visible.** Every code other than `EPERM`, `EACCES` and `EBUSY` is thrown at once and unchanged, as before.

### Exit codes and outcomes

None changes. A sharing error that runs out the bound takes the held outcome, never the refusal code 4.

| Program, lock | Held, or a sharing error on all 12 attempts | Any other file error |
|---|---|---|
| `chitpad-padmgr`, `padmgr.lock` | exit code 3; the message names the code when there is one | exit code 1, as before |
| Pad manager registration, `<pad dir>/lock` | 423 `PAD_LOCKED`, detail `os_code` when there is one | as before |
| Pad manager startup, `<pad dir>/lock` | link skipped: `link unavailable at startup (PAD_LOCKED)`, or `(PAD_LOCKED, <code>)` | link skipped: `(<error name>)`, as before |
| Pad manager, `holds` before `send` and `receive` | 423 `PAD_LOCKED`; the link is no longer served | as before |
| `chitpad-witness serve`, `witness.lock` | exit code 3; `witness.lock is busy (<code>)` when there is a code | uncaught, exit code 1, as before |
| Witness node, `holds` before each frame | 503 `WITNESS_LOCKED`; it stops serving | as before |
| `chitpad-witness enroll`, `enroll.lock` | exit code 3 | uncaught, exit code 1, as before |
| `chitpad`, `client.lock` | exit code 3 and `{"error":"CLIENT_BUSY"}` | uncaught, exit code 1, as before |

Exit code 4 stays what REQ-PAD-09 and REQ-PAD-10 make it: a refusal of the capability or of a file's or directory's permissions. A lock failure is never 4.

### The clone drill (D-SLC-12, Pipeline Contract item 3)

**What R3 shows.** Holding alice's `w1` pad `lock` open without sharing across the restart makes the restarted manager skip the link and the drill fail as in the original failure, 5 times in 5. H3 is therefore a possible cause. Under D5(1)(b) that is half of what names it.

**Why the real-run `EPERM`s are not the other half.** In `one-process.test.ts:88` and in the reproduction, one process deletes the lock while another reads it, and a third opening it at that moment gets `EPERM`. Around `cloneLink`'s restart nothing deletes or releases alice's pad `lock`. The killed manager has ended (`killPadmgr` waits for the exit). The clone's manager locks the copy's own directory. The harness reads the locks synchronously, before the restart (`lockViews`). Those `EPERM`s prove the product defect, which this decision fixes, and that Windows gives sharing errors on lock files in this suite. They do not show that alice's pad lock was unreadable when a restarted manager read it. **D5 is not relaxed.** The user rejected declaring the slice done with the failure unexplained (OQ-SLC-14).

**What closes the item on H2 or H3.** All of these, reported by `@qa`:
1. **The precondition from D4.** A `link unavailable at startup` line seen in a D4 run, passed or failed, quoted with the run and its D2 record. `(Error)` names H3; `(PAD_LOCKED)` with the lock naming the dead killed id names H2. If D4 saw no such line, the cause is not named, and D5's rule "at the bound with no cause named" applies: `@qa` stops, the orchestrator takes D4's figures to the user, and no further batch is run without the user's decision.
2. **The remedy is this decision's lock change**, a product remedy, as D-SLC-12 said it would be for H2 or H3. It is shown by two reproductions at the remedy commit, 5 runs each, each also run at `33f2ec0`. **R3s**: the pad `lock` is held without sharing for 300 ms, from just before the restart; that is well inside the bound. At `33f2ec0` the chain must occur 5 times in 5, and at the remedy commit the link must be taken back 5 times in 5. **R3l**: the same hold for 3 s, longer than the bound. At the remedy commit the startup line must be `link unavailable at startup (PAD_LOCKED, <code>)` with `<code>` one of `EPERM`, `EACCES` or `EBUSY`, and D1's error must name `alice.w1.1`, 5 times in 5. That shows the fail-closed outcome, and that the code is now named.
3. **D5(2)'s runs** at the remedy commit, with D1 and D2 still in place: the clone file alone 30 times, the full `npm test` 3 times, and 5 loaded rounds of D-SLC-10.

### Measured before ruling

Node 26.13.1, Windows 11, 32 logical processors, 2026-12-06. The scratch candidate is a copy of `lock.ts` from `33f2ec0` changed as REQ-PAD-04 "Sharing errors" says, with counters added. The race is a script of `@architect`'s own, not `@qa`'s. N processes take and release one lock in a loop, and each, while holding it, checks `holds` and reads, increments and rewrites a counter file. A final counter below the number of holds would mean two holders at once. "Busy processes" are 40 processes in a busy loop for the whole run.

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| Lock code of `33f2ec0`, 8 processes, 20 s, alone | 4,689 holds, counter 4,689; 162 errors other than `LockedError` (69 `EPERM` at the read, 93 at the creation) | 0 such errors | fail, as it must (known bad) |
| Lock code of `33f2ec0`, 8 processes, 10 s, alone, 3 runs | 32, 31, 34 such errors (read 19, 17, 16; creation 13, 14, 18) | 0 | fail, as it must; a mutant that drops either retry is seen at least 13 times in 10 s alone |
| Lock code of `33f2ec0`, 8 processes, 10 s, beside the busy processes | 2 such errors (1 read, 1 creation) | 0 | fail; under load the rate falls, which is why mutants are run alone |
| Candidate, 8 processes, 20 s, alone | 4,080 holds, counter 4,080, 0 such errors, bound never reached, at most 3 attempts | 0 errors, counter equal | pass |
| Candidate, 8 processes, 10 s, alone | 1,666 holds, counter 1,666, 0 such errors, at most 3 attempts | the same | pass |
| Candidate, 16 processes, 20 s, alone | 2,439 holds, counter 2,439, 0 such errors, bound never reached, at most 3 attempts | the same | pass |
| Candidate, 8 processes, 20 s, beside the busy processes | 908 holds, counter 908, 0 such errors, bound never reached, at most 3 attempts; longest single take 978 ms, from CPU starvation (at most 5 pauses in a whole process run) | the same | pass |
| `Atomics.wait` for a requested pause | 1 ms: 7.9 to 15.3 ms; 2, 4, 8 ms: about 15.3 ms; 16 ms: 30.8 ms; 200 ms: 203.1 ms | — | (the 855 ms requested comes to about 1 s) |
| A rename over a file held open by a read handle with Node's default sharing (one process) | succeeds | — | (a plain reader does not make the takeover rename fail on this Windows build; a cross-process check was not made) |

Not measured here: the injected-operation scenarios (`@qa` writes them), the contention test on POSIX, R3s and R3l, and the startup-line scenario.

### Files this decision obligates

One lane, `feature/hardening-qa8`, cut from the commit that holds this decision; it contains `33f2ec0`. Order: `@dev-backend`, then `@qa`, then the POSIX run, then `@reviewer` and `@security`.

**Developer** (first)

| Path | Owning agent | What must change |
|---|---|---|
| `packages/local/src/lock.ts` | `@dev-backend` | REQ-PAD-04 "Sharing errors", exactly: the three codes; an attempt that a sharing error ends deletes its own `lock.takeover` and starts again at step 1; a sharing error on deleting `lock.takeover` is retried in place and never ends an attempt, so a successful rename always returns the lock; at most 12 attempts, pauses 1, 2, 4, 8, 16, 32, 64, 128, 200, 200, 200 ms; the fifth parameter `pause`, defaulting to `Atomics.wait` on a private `Int32Array` over a `SharedArrayBuffer` of 4 bytes; `LockedError.osCode` and the message of an exhausted bound; `holds` retries its read and is false when every read fails; release retries its delete and leaves the file without throwing. Every other code is thrown at once, unchanged. The header and the comment on `acquireLock` say all this. Nothing else changes. |
| `packages/padmgr/src/server.ts` | `@dev-backend` | `os_code` in the 423 `PAD_LOCKED` detail of a registration when `osCode` is set; the startup line `(PAD_LOCKED, <code>)`; the `DataDirLockedError` message names the code; the test seam `lockFs?: LockFs` in `PadManagerOptions`, passed to every `acquireLock` the manager makes. |
| `packages/witness/src/node/cli.ts` | `@dev-backend` | `<name> is busy (<code>)` when `osCode` is set. |
| `packages/local/src/index.ts` | `@dev-backend` | Only if `LockFs` is not already exported: export it, because the pad manager's seam names it. |
| `packages/client/src/cli.ts`, `core-manifest.json`, `tools/check-core.mjs` | `@dev-backend` | No change. `Atomics`, `SharedArrayBuffer` and `Int32Array` are globals the checker does not ban (checked at `33f2ec0`). If `npm run lint` reports anything for them, stop and report to `@architect`; do not change the checker. |

**QA** (second, on the developer's commit)

| Path | Owning agent | What must change |
|---|---|---|
| `packages/local/test/lock-order.test.ts` | `@qa` | The three outlines (7, 3 and 4 examples) and the three scenarios on `holds`, release and deleting `lock.takeover`, with injected operations and a recording pause. They assert the literal numbers of the spec (12, and the eleven pauses), never constants imported from `lock.ts`. Existing tests that inject operations pass a recording pause. No existing assertion is removed. |
| `packages/local/test/lock-race.test.ts` (new) | `@qa` | "Many processes contend for one lock, on the real file system": 8 child processes, 10 s, the counter, time limit 60 s. The failure message carries every child's output: holds, errors by kind and the line where each was thrown. It runs on every platform, so it is never skipped. |
| `packages/padmgr/test/api.test.ts` | `@qa` | "The pad manager names the code of a pad lock it could not take at startup", through `PadManager.start` with `lockFs`. |
| `packages/witness/test/node.test.ts`, `packages/client/test/cli.test.ts`, `packages/local/test/call.test.ts` | `@qa` | The stand-in servers bind through `untilFetchable`. No assertion changes. |
| `tests/e2e/trap.test.ts` | `@qa` | The written script binds again, at most 50 times, while its port is in the literal `FETCH_BLOCKED_PORTS` the test writes into it. No assertion changes. |
| `tests/e2e/padmgr-lock.test.ts` | `@qa` | The loser's message adds `signalCode`. No assertion changes. |
| `tests/e2e/gate.test.ts` | `@qa` | Only if an A2 nested failure cannot be named from the message: the message carries every `✖` line of the nested output. No assertion changes. |
| none committed (scratch copies) | `@qa` | Mutants, each run alone, never under load, each turning the named tests red, all reported. **M1** the step-2 read rethrows a sharing error: the contention test and outline rows 2 to 4. **M2** the step-1 creation rethrows one: the contention test, outline row 1, and row 1 of "does not end". **M3** a sharing error on the step-1 creation counts as success: the contention test and outline row 1. **M4** after a sharing error on the read, the next attempt goes to the takeover without judging liveness: outline row 2. **M5** an exhausted bound rethrows the operating system's error: the "does not end" outline. **M6** every pause is 1 ms: the pauses column. **M7** `holds` is true when every read fails: "A lock its holder cannot read". **M8** release rethrows a sharing error on the delete: "A delete that Windows keeps refusing". **M9** a sharing error on deleting `lock.takeover` ends the attempt: "A takeover whose lock.takeover cannot be deleted still holds the lock". |
| none committed (scratch) | `@qa` | The clone drill as "The clone drill" above says: D4's precondition quoted, or the report that it was not seen; R3s and R3l, 5 runs each at both commits; D5(2)'s runs. Also the A2 loser's stderr for the 4294967295 exit, and the names of the inner tests behind A2's nested failures. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | **A new container run, last, at the lane's last code commit** (Pipeline Contract item 2: the locks changed). It includes the contention test. |

After these: `@reviewer`, then `@security`, on the commit that adds the record. The slice is declared done at that commit only if all of these hold: both pass; Pipeline Contract item 3 is closed for both of its failures, or the user has decided otherwise; QA plan item 10 has nothing else open; and the record's run commit differs from it only in `docs/verification/` and `docs/specs/`.

## Decision D-SLC-14: the clone drill closed on the lock fix, three failures seen once accepted, the port scan's limit

Records two decisions the user made on 2026-12-06, each asked through the question prompt and relayed by the orchestrator, each with its own scope (OQ-SLC-15 and OQ-SLC-16), and rules on `@qa`'s report from the lane `feature/hardening-qa8` at `578496c`, which holds `@dev-backend`'s lock change `dd7e9b5` and `@qa`'s test commits after it. Written on `feature/hardening-qa9-spec`, cut from `578496c`. It obliges one test change: the port scan's limit (below).

**Decision 1 (user, 2026-12-06, OQ-SLC-15): close on the fix.** Its scope is the clone drill's failure only. That failure is closed on D-SLC-13's lock change without a captured failure that names its cause. **Rejected:** one more run campaign, and keeping the item open. Neither is part of the plan: no further D4 campaign is run for this item, and it is not carried as open.

**Decision 2 (user, 2026-12-06, OQ-SLC-16): accept both as residual.** Its scope is the two other failures seen once: the eight-manager race's 4294967295 exit, and run A2's nested failures. **Rejected:** investigating them first, and blocking the slice on them. Neither is part of the plan.

### The clone drill: what the evidence shows, as `@qa` reported it

The failure: `tests/drills/clone.test.ts:43` threw `link alice.w1.1 is not registered` after `cloneLink` restarted alice's pad manager, about once in 650 Windows runs; D-SLC-10's run saw the same file fail once at `enroll-confirm` (exit 1).

| Evidence | Result | What it shows |
|---|---|---|
| **D4 campaign** at `33f2ec0` (no remedy), `CHITPAD_DRILL_PIDLOG` set | 2,000 runs, 4 copies in parallel, 260.8 minutes, **0 failures** | The failure did not recur. At that commit the harness did not log the restarted manager's startup lines, so D-SLC-13's precondition (a `link unavailable at startup` line in a real run) could only have been seen in a failed run, and there was none. The precondition was neither seen nor ruled out. |
| **D2 pid log** of that campaign | 8,000 `cloneLink` records; none shows the killed id alive at restart; no `lock.takeover` file | No evidence for H1 (a reused process id) or for a takeover left behind. |
| **The lock defect** (`EPERM` from `readOwner` or `createExclusive` while another process releases the file) | The contention test `packages/local/test/lock-race.test.ts` fails at `33f2ec0` and passes at `dd7e9b5` | The defect is real and the fix removes it. |
| **R3s**: alice's pad `lock` held without sharing for 300 ms from just before the restart, 5 runs at each commit | At `33f2ec0`: the drill's symptom 5 times in 5. At `5278f52`: the link taken back 5 times in 5 | The defect can produce exactly this failure, and the fix stops it. `5278f52` contains `dd7e9b5` and differs from it only in tests. |
| **R3l**: the same hold for 3 s, longer than the bound, 5 runs | Fails closed 5 times in 5, startup line `link unavailable at startup (PAD_LOCKED, EBUSY)`, D1's error naming `alice.w1.1` | A hold longer than the bound fails closed and names its code. |
| **After the fix** | 8 full Windows runs, each 641 tests, 629 passed, 12 skipped, 0 failed; 167 loaded drill runs, all passed | No failure of any kind after the fix. |

**What this does not prove.** D-SLC-12's D5(1) asks for a cause named with evidence. Neither way was met: no failure was caught by D1 (D5(1)(a)), and R3 reproduces the chain but its precondition, a sharing error on alice's pad lock at a real restart, was never seen in a real run (D5(1)(b)). **The lock defect is the most likely cause. It is not proven.** The user accepted that as a residual risk (ledger R-15).

**What stays in place.** D1's capture and D2's record in `tests/support/harness.ts` stay as they are, with the committed test "cloneLink names a link the restarted manager could not take back". The startup line now names the sharing-error code (D-SLC-13). So a recurrence names its own cause.

### Three failures seen once (Decision 2)

Each was seen in one run, has not been seen since, and has no named cause. By the user's Decision 2, each is an **accepted residual with its capture in place, and none blocks the slice.**

| Failure | Seen | Capture now in place |
|---|---|---|
| A loser of the eight-manager race in `tests/e2e/padmgr-lock.test.ts` exited with 4294967295 instead of 3 (run A2, unloaded) | Once; the loser's stderr was empty; not seen again | The test's message carries the loser's `signalCode`, process id, stdout and stderr (`5278f52`). |
| Run A2's nested failures in `tests/e2e/gate.test.ts`: `tests/e2e/slice.test.ts:57`, "recorded 5", `4 !== 5`; and `tools/check-core.test.mjs`, 72.9 s | Once, in the nested runs of one overlapped gate run; not seen again | The gate test's message, which named both inner tests. |

### What a recurrence triggers

If any of the four failures above (the clone drill at line 43 or at `enroll-confirm`, the 4294967295 exit, either nested A2 failure) recurs in any run, by any agent, on any platform:
1. The agent who saw it reports it to the orchestrator at once with the captured evidence, whole: for the clone drill, D1's error (missing ids, the restarted manager's stderr, the D2 record, each pad lock's text, liveness and `lock.takeover`); for the race, the loser's exit code, `signalCode`, process id, stdout and stderr; for a nested failure, the gate test's message.
2. The orchestrator takes it to the user as a new open question, numbered after the highest `OQ-SLC` in use. It is a new open item under QA plan item 10.
3. Nobody calls it a flake, retries it to green, or treats Decision 1 or Decision 2 as covering it. If the evidence names a cause, it goes to `@architect` as D-SLC-12's "Remedy, by cause" says.

### The port scan's limit: 40 s (D-SLC-11's rule applied)

`@qa` measured the full-range scan (REQ-PAD-04, "The blocked list matches this Node") inside the full `npm test`: **7.4 to 19.5 s**. Two runs were over the 15 s reporting line, at **16.0 s and 19.5 s**; none was over 30 s. `@qa` reported them as D-SLC-11 requires and did not change the limit.

**Ruling: the limit becomes 40 s, set by `@architect` under D-SLC-11's sizing rule, with no exception.** The rule asks for at least twice the slowest time under the heaviest load the spec names (2 × 19.5 s = 39 s) and at least 20 times the scan's wall time alone (20 × 0.9 s = 18 s, from D-SLC-11's three runs alone; the 3.3 s run "alone, on a busy host" was not counted as alone there either). 40 s meets both. The reporting line moves with it to half the limit, **20 s**. The rest of D-SLC-11's rule stands: a run over 20 s is reported, and nobody but `@architect` changes the number. A run over 40 s fails the test and is an unexplained failure under QA plan item 10.

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| Dispatcher scan alone (D-SLC-11, 3 runs) | 0.8 to 0.9 s | 40 s; report above 20 s | pass |
| Scan inside the full `npm test`, fastest (`@qa`) | 7.4 s | the same | pass |
| Scan inside the full `npm test`, two slowest (`@qa`) | 16.0 s, 19.5 s | the same | pass; under the new 20 s reporting line |
| Sizing: 2 × slowest measured, 20 × alone | 39 s, 18 s | limit ≥ each | pass at 40 s; 30 s fails the first |
| Known-bad case: the old scan, reserved host without the dispatcher, beside overlapped suites (D-SLC-11's finding) | 83 s, 92 s | 40 s | fail, as it must |

### Files this decision obligates

One test change, then the end of D-SLC-13's lane, in this order:

| Path | Owning agent | What must change |
|---|---|---|
| `packages/local/test/ports.test.ts` | `@qa` | The time limit of "The blocked list matches this Node" (about line 129) goes from `30_000` to `40_000`. Nothing else changes; no assertion changes. This is a code commit. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | A new container run (Pipeline Contract item 2) at the lane's last commit that changes a file outside `docs/verification/` and `docs/specs/`: the commit of the row above, or a later one if any other non-docs file changes. |
| none | `@reviewer`, then `@security` | Their passes on the commit that adds the record. |

The slice is declared done at that commit when both pass and the record's run commit differs from it only in `docs/verification/` and `docs/specs/`. Pipeline Contract item 3 and QA plan item 10 have nothing open after this decision.

## Decision D-SLC-15: closing the gaps the README's claims-to-tests trace found

**Decision (user, 2026-12-06/07, relayed by the orchestrator through the question prompt): close them now.** **Rejected:** listing them as known gaps, and closing only the tests. Neither is part of the plan. Scope: five gaps, G1 to G5, which the claims-to-tests trace in `README.md` (section 6, "Gaps found"; section 7, "Pad exhaustion" and the memory limits) found on PR #2 at `e5032f2`. Written on `docs/dslc15`, cut from `e5032f2`. The user also decided, in the same PR, that these are operational and outside what the project proves: hiding documents from witnesses, relay introductions, the registry, device ranges and tokens, real entropy delivery, independent witnesses and their network, recovery and refill, a hardened implementation. Nothing below reaches into those.

### G1: direct link authentication (`HELLO`). Ruling: a DEFECT

The design session says: "To someone you hold a link with, you answer a fresh challenge with a one-time tag." REQ-WIT-04 step 4 specified `HELLO {n}` with an echo, and said nothing about where `n` comes from. The client sets it to the constant 1 (`packages/client/src/flows.ts`, line 99), and the witness echoes it (`packages/witness/src/core/handler.ts`, `onHello`). So the challenge is not fresh. **This is a defect in REQ-WIT-04 as written and in the code that follows it, against the property the session states.** It is not papered over by the link counter, for this reason.

**What the link does give.** A `HELLO_ACK` that the client's pad manager accepts was built by a holder of the peer's copy of the pad (C-02, C-03), at a send counter at or above the client's `rx.next` (C-05). Send counters only rise (C-04), so it was built after every frame the client had already accepted from that peer, and in answer to some tagged `HELLO` from the client. Every frame carries its sender's own `prev` on its own half (REQ-LNK-09), never the counter of the frame it answers. **Nothing binds an answer to the request it answers.**

**The attack.** A network adversary (in the threat model: the transport is a public channel, L-15) lets a `HELLO` reach the witness and keeps the witness's answer. The client times out, retries once (REQ-WIT-09), and the adversary keeps that answer too. The client reports the witness as not enrolled. Later the client runs `enroll-confirm` again. The adversary drops the new request, or lets it through and drops the new answer, and delivers the first kept answer. Its counter is at or above `rx.next`, because no frame from that witness was accepted in between; its tag verifies; it echoes `n = 1` and names the witness. **The client reports the witness as enrolled**, though the witness may never have seen this run's request and may be offline. The answer proves the witness held the pad at the earlier time, not that it answered now. The window closes at the first frame the client accepts from that witness.

**Remedy, owned by `@dev-backend`.** REQ-WIT-04 step 4 now says it (`witness-flows.md`):
1. `n` is a new client sequence of kind `hello`, taken from the client state and made durable before the first `HELLO` frame is built, like the act and session sequences (REQ-WIT-05, REQ-WIT-06). One value per run of `enroll-confirm`, the same for all five witnesses and for the one retry; never reused.
2. The client accepts a `HELLO_ACK` only if its `n` equals that run's value and it names the witness. Any other answer is the existing `BAD_ECHO` (the witness's row has `enrolled` false and `hint` `"BAD_ECHO"`).
3. `seq.json` gains the key `hello`. A file without that key, as every file written before this change, reads it as 0. **Superseded by D-SLC-17 (F1):** a missing `seq.json` or a missing `hello` reads as 1, so the first value is 2. Every other rule for `seq.json` stands: any other damage is a configuration error (exit code 2), never a guess.
4. The witness is unchanged: it already echoes `n`.

`n` does not need to be unpredictable. A witness builds a `HELLO_ACK` for a value of `n` only after accepting a tagged `HELLO` carrying it, which only a holder of the client's copy can build (C-03). The client builds the `HELLO` for a value only after making that value durable, and never builds one for it again. So an accepted answer for this run's `n` was built after this run began, if its builder follows the protocol. A corrupt holder can build an answer for the next value in advance (D-SLC-17, F2).

**Reproduction, which fails at `e5032f2` and must pass after the fix.** `packages/client/test/flows.test.ts`, in process, with the existing `NetTransport`: put w1 in `silent` (every frame reaches w1, which answers it, and the client sees a timeout), and keep the bodies of w1's answers. Run `enrollConfirm` for alice: w1 is `enrolled` false. Then make w1's transport deliver nothing to w1 and return the first kept answer, status 200, as the response. Run `enrollConfirm` again. Today w1 is `enrolled` true. After the fix it is `enrolled` false with `hint` `"BAD_ECHO"`. This is REQ-WIT-04, "An answer withheld from one enrollment check does not answer the next". A second test, in `packages/client/test/sequence.test.ts`, is "The HELLO value is persisted before use and never repeats". **Mutant:** with line 99's constant 1 restored (the client sending and expecting the same `n` every run), the first test must fail. `@dev-backend` reports it run, with the failing assertion and the commit it was applied to; the mutant is not committed.

**Ledger.** The claim the slice can make today is written as **C-16**, with its limit in the claim text. The responder's side is not claimed: in the slice a witness never challenges a person. When the fix is in and `@qa` has confirmed it, `@architect` replaces C-16's claim text with: "Direct link authentication (`HELLO`, REQ-WIT-04). A client that accepts a `HELLO_ACK` carrying this run's `n` knows the answer was built by a holder of the peer's copy of the pad after this run's `HELLO` was built. The responder's side is not claimed: in the slice a witness never challenges a person." The bound, the "Rests on" and the "Depends on" columns stay as they are.

### G2: authentication under faulty witnesses (C-11 and C-12). New drills REQ-DRL-11 to REQ-DRL-13

REQ-DRL-01 to 03 and 07 run signing with lying, colluding and offline witnesses. Nothing ran authentication that way. REQ-DRL-11 (one witness lies, including about a stale or closed session), REQ-DRL-12 (colluding witnesses, at and over the threshold) and REQ-DRL-13 (one lying and one offline) are written in `witness-flows.md`, each with expected exit codes and JSON. They use the scripted liar, `tests/support/byzantine-witness.ts`, which today answers `AUTH_ASSERT` and `VOUCH_REQ` with `REJECTED` `UNKNOWN_TYPE`. **`@qa` extends it:** in every mode it answers `AUTH_ASSERT` and `VOUCH_REQ` as REQ-WIT-05 says, keeping assertions in memory, unless the mode says otherwise. It gets three new modes:

| Mode | Behaviour |
|---|---|
| `vouch-invent` | Answers every `VOUCH_REQ` with `VOUCH` status `ASSERTED`, echoing the request's `session` and `prover`, with `verifier` the requester. |
| `vouch-deny` | Answers every `VOUCH_REQ` with `NO_ASSERTION`. Answers `AUTH_ASSERT` with `RECORDED`, as an honest witness would. |
| `vouch-stale` | Answers every `VOUCH_REQ` with `VOUCH` status `ASSERTED` for the first session it ever stored an assertion for, naming that session, not the one asked. |

C-12 is extended to authentication, because REQ-DRL-13 now shows it: "With an honest prover, 1 corrupt witness and 1 unreachable witness, `auth-assert` exits 0 and `auth-check` reaches `AUTHENTICATED`". The bound is the same: 3 honest reachable witnesses of 5 (`Q_AUTH = 3`).

### G3: the repudiation boundary end to end (C-10). New drill REQ-DRL-14

C-10's boundary was shown only by the decision function. REQ-DRL-14 stages it. Alice signs while w4 and w5 are not running, so exactly w1, w2 and w3 hold the act (`k = 3`). Bob verifies: `CONFIRMED` with receipts 3. Then w3 turns corrupt: its node is stopped, and the scripted liar in `deny` mode is started on w3's pad manager and port. w4 and w5 are started again; they never saw the act. **What the counterparty sees, by the number of corrupt issuers:**

| Corrupt issuers (of 3) | Other state at dispute | Bob's `verify --doc D` | Bob's `dispute --doc D` | Exit code of the dispute |
|---|---|---|---|---|
| 0 (before w3 turns) | all up | `CONFIRMED`, receipts 3 | (not run) | |
| 1 (w3) | all up | `PENDING`, receipts 2, exit 1 | `UPHELD`, match 2, unreachable 0 | 0 |
| 1 (w3) | w1 stopped | (not run) | `INCONCLUSIVE`, match 1, unreachable 1 | 1 |
| 2 (w2, w3), that is `k - 1` | all up | (not run) | `REFUTED`, match 1, unreachable 0 | 1 |

Two things this shows that a reader may not expect, and both are what C-10 says. A confirmation is not stable: once one issuer turns, a new `verify` is `PENDING`. **The dispute is the durable evidence:** with one corrupt issuer it is `UPHELD` once both honest issuers answer, and `INCONCLUSIVE`, never `REFUTED`, when one of them is down. With `k - 1 = 2` corrupt issuers, the signer repudiates: the stated limit, shown.

### G4: the witness's own 507

The witness answers 507 `PAD_EXHAUSTED` when its pad manager refuses the reply's send for lack of slices (`packages/witness/src/core/handler.ts`, `sendFailure`), and no test showed it. The mapping scenario of REQ-WIT-03 is mocked at the receive call. A refusal on the send call, step 6, is a different place, so the outline gets a `call` column. Its 13 rows are `receive`, and a 14th row is `send`, `507 PAD_EXHAUSTED`, answered `507 PAD_EXHAUSTED`. The test title becomes "Pad manager refusals map to witness responses (14 examples)". **Mutant:** with the `PAD_EXHAUSTED` case removed from `sendFailure` (it then answers 503 `PADMGR_UNAVAILABLE`), the new row must fail.

### G5: two memory residuals, R-16 and R-17

Both are operational limits. Each is written into the ledger with what a user can do about it, next to R-09.
- **R-16:** the capability tokens are JavaScript strings, which cannot be zeroed (`packages/local/src/endpoint.ts`, `packages/padmgr/src/capability.ts`).
- **R-17:** the operating system can copy any process's memory to disk, as swap or the page file, a hibernation image, or a crash or core dump.

No test is asked for either. They are statements about the runtime and the operating system.

### Mutants: what `@qa` must show for each new drill

Each new scenario is shown to depend on the protection it tests. For each one, `@qa` reports a mutant: the file and line, the text replaced and its replacement, and the commit it was applied to. It is applied in a scratch copy, run with `node --test --test-timeout`, and the report records the assertion that fails. A mutant that survives is reported, not explained away. Mutants are not committed.

| Scenario | Mutant (one change) | Must fail on |
|---|---|---|
| REQ-DRL-11 "Liar vouches for a session never asserted" | `Q_AUTH` set to 1 (`packages/client/src/decide.ts`) | result `NOT_AUTHENTICATED` |
| REQ-DRL-11 "Liar denies an assertion" | `decideAuth` returns `NOT_AUTHENTICATED` when any vote is `NO_ASSERTION` | result `AUTHENTICATED` |
| REQ-DRL-11 "A vouch for another session does not count" | the `m.session === session` term removed from `authCheck`'s echo check (`packages/client/src/flows.ts`) | vouches 0, w3's hint `BAD_ECHO` |
| REQ-DRL-11 "A closed session is not asked about again" | `authCheck` no longer returns early for a closed session; it asks the witnesses and passes `true` to `decideAuth` | result `NOT_AUTHENTICATED`, no slice spent |
| REQ-DRL-12 "Two colluding witnesses cannot authenticate" | `Q_AUTH` set to 2 | result `NOT_AUTHENTICATED` |
| REQ-DRL-12 "Three colluding witnesses can authenticate" (the stated limit) | `Q_AUTH` set to 4 | result `AUTHENTICATED` |
| REQ-DRL-12 "Three witnesses that deny block authentication" (the limit on liveness) | `Q_AUTH` set to 2 | result `NOT_AUTHENTICATED` |
| REQ-DRL-13 "Authentication with one witness lying and one offline" | `Q_AUTH` set to 4 | result `AUTHENTICATED` |
| REQ-DRL-14 "One corrupt issuer of three" | `D_UPHOLD` set to 3 (`packages/client/src/decide.ts`) | result `UPHELD` |
| REQ-DRL-14 "One corrupt issuer and one issuer offline" | `decideDispute` returns `REFUTED` when `match < D_UPHOLD`, ignoring `unreachable` | result `INCONCLUSIVE` |
| REQ-DRL-14 "Two corrupt issuers of three" (the stated limit) | `D_UPHOLD` set to 1 | result `REFUTED` |
| REQ-WIT-03 mapping row `send`, `507 PAD_EXHAUSTED` | the `PAD_EXHAUSTED` case removed from `sendFailure` | status 507 |

### Files this decision obligates

| Path | Owning agent | What must change |
|---|---|---|
| `packages/client/src/flows.ts`, `packages/client/src/state.ts` | `@dev-backend` | G1's remedy: the `hello` sequence, persisted before use, sent as `n` and checked in the echo. |
| `packages/client/test/flows.test.ts`, `packages/client/test/sequence.test.ts` | `@dev-backend` | G1's two tests. The first fails before the fix. Report the mutant. |
| `tests/support/byzantine-witness.ts`, `tests/support/harness.ts` | `@qa` | Honest `AUTH_ASSERT` and `VOUCH_REQ` handling; the modes `vouch-invent`, `vouch-deny` and `vouch-stale`. Starting a stopped witness again, and starting the scripted liar on a stopped witness's pad manager and port, if the harness cannot yet. |
| `tests/drills/auth-faults.test.ts` (new) | `@qa` | REQ-DRL-11 to REQ-DRL-13. |
| `tests/drills/repudiation-boundary.test.ts` (new) | `@qa` | REQ-DRL-14. |
| `packages/witness/test/core.test.ts` | `@qa` | G4's row and the test's new title. |
| `docs/specs/assumptions-ledger.md` | `@architect` | C-16's claim text, once the G1 fix is confirmed. |
| `README.md` | whoever the orchestrator names | The wording "specified in D-SLC-15, to be implemented" becomes "implemented by QA at `<sha>`" (or by `@dev-backend` for G1) once the work is reported. |

**Order.** `@dev-backend`'s G1 fix and `@qa`'s drills are independent and can run in parallel on one lane. **If a drill fails on the product, not on the test**, `@qa` stops and reports it with the reproduction. Nobody edits the expected values to match; the failure goes to `@architect` for a ruling and then to `@dev-backend`. The values above follow from `decide.ts` and the witness handlers as they are at `e5032f2`.

**Done.** The lane changes files outside `docs/`, so Pipeline Contract item 2's rule applies to it as it did to the slice. It ends at a commit that `@reviewer` and `@security` have passed. A POSIX container run is made at its last commit that changes a file outside `docs/verification/` and `docs/specs/`, and that commit may differ from the passed commit only under those two directories.

## Decision D-SLC-16: the lock contention test asserts safety and progress, not fairness

Rules on a failure `@qa` reported from D-SLC-15's lane. Written on `docs/dslc16`, cut from `b936b7e`. In one of three Windows full runs at `489e25b`, each run alone, `packages/local/test/lock-race.test.ts` failed its assertion "each process took the lock at least once". One of the 8 processes took the lock 0 times in 10 s, out of 248 attempts. In that run every safety assertion held: no error other than `LockedError`, `holds` never false for a holder, and the counter equal to the total number of holds (`docs/verification/posix-run.md`).

**Ruling: the assertion was a fairness claim that nothing in the spec provides, so it is removed. This is not a product defect.** The lock procedure (REQ-PAD-04) promises safety: at most one holder at a time, and a sharing error is retried within its bound and never leaks as another error (D-SLC-13). **It promises nothing about fairness.** There is no queue, no ordering among waiters and no bound on how long any one process waits. A process that keeps trying can lose every race for as long as others keep winning, and under load that is to be expected. Starvation is the most likely reading of the failure; it was not shown, and nothing depends on showing it. In the product, one pad manager holds a pad directory's lock for its whole life, and a second process is meant to fail with exit code 3 (REQ-PAD-04, R-14), not to wait its turn. So no chitpad behaviour relies on fairness.

**What the scenario asserts now** (`pad-manager.md`, "Many processes contend for one lock, on the real file system"):

| Assertion | Status | Kind |
|---|---|---|
| Every process exits 0 | unchanged | safety (no crash) |
| No error other than `LockedError`, from taking, `holds`, release or the counter | unchanged | safety |
| `holds` true every time a holder checked it | unchanged | safety |
| The counter equals the total number of holds, so no two processes held the lock at once | unchanged | safety |
| ~~Each process took the lock at least once~~ | **removed** | fairness, not promised |
| Each process made at least 1 attempt (holds, `LockedError`s and errors together) | **new** | the test's own setup: all 8 contended |
| The total number of holds is at least 100 | **new** | progress of the system as a whole, and the power of the counter check |

**Why a floor on total holds.** The counter check catches two holders only if they overlap, and with few holds an overlap is unlikely even with a broken lock. The floor keeps that check meaningful, and it catches a lock nobody can ever take. It is a property of the test, not a promise of the product. **Measured by `@architect`** on Windows, Node 26.13.1, at `b936b7e`, with a scratch copy of the test's setup that prints every child's report:

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| Alone, 3 runs: total holds | 2,648; 2,301; 2,465 | at least 100 | pass |
| Alone: fewest holds by one process | 246 | none (removed) | n/a |
| 6 copies at once (48 processes), 6 runs: total holds | 1,014 to 1,046 | at least 100 | pass |
| 6 copies at once: fewest holds by one process | 63 | none (removed) | n/a |
| 6 copies at once: fewest attempts by one process | 1,887 | at least 1 | pass |
| Known bad: a lock that every attempt finds held | 0 | at least 100 | fail, as it must |

The run that failed, a full `npm test`, was heavier still: its starved process made 248 attempts, against about 1,900 at 48 processes. Its total holds are not known to `@architect`. **`@qa` checks the floor against it.** The failure message printed every child's output, so `@qa` reads the total from the kept message of that run, and measures the total in 3 full Windows `npm test` runs. Any total below 200, twice the floor, is reported to `@architect` before the test is changed, and the floor is not changed by anyone else.

**The mutants stay killed.** D-SLC-13's M1, M2 and M3 are the ones this test kills. M1 and M2 (a sharing error rethrown from the step-2 read or the step-1 creation) show up as errors other than `LockedError`. M3 (a sharing error on creation counted as success) shows up as two holders, through the counter or `holds`. The removed assertion killed none of them on its own. M4 to M9 are killed by other scenarios, which this decision does not change. `@qa` reruns M1, M2 and M3 against the changed test, each alone, and reports each as killed with the assertion that fails. `@qa` also runs a new mutant, **M10**: `acquireLock` throws `LockedError` on every attempt. It must fail on the floor.

### Files this decision obligates

| Path | Owning agent | What must change |
|---|---|---|
| `packages/local/test/lock-race.test.ts` | `@qa` | Remove the per-process assertion. Add the two new ones, with the same failure message carrying every child's output. Nothing else changes; no safety assertion changes. The child script does not change. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | A new container run (Pipeline Contract item 2) at the commit of the row above, because a test file changes. |
| none | `@reviewer`, then `@security` | Their passes on the commit that adds the record. |

### Status: implemented

`@qa` changed the test at `184a4c0`, which touches only `packages/local/test/lock-race.test.ts`. The container run at `184a4c0` is recorded at `65cd818`: 657 of 657 passed, 0 skipped. Three full Windows runs at `184a4c0` passed: 657 tests, 645 passed, 12 skipped. `@qa` reports M1, M2, M3 and M10 killed. **The floor check, as `@qa` reported it:**

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| The run that failed at `489e25b`, total holds | 274 | at least 100; report below 200 | pass |
| Full Windows `npm test` runs, total holds | 335, 201, 292 | the same | pass; 201 is 1 above the reporting line |

**The margin is thin.** Under a full `npm test` the total runs from 201 to 335, against `@architect`'s 1,014 with 48 processes in parallel and 2,301 alone. The heavy case is the full suite itself, not raw process count. The floor stays at 100, and the rule stays as written: a total below 200 is reported to `@architect`, and a total below 100 fails the test and is an unexplained failure under QA plan item 10, never retried to green. The reviewer and security passes on the record's commit are the orchestrator's to schedule.

## Decision D-SLC-17: rulings on the review and security audit of `0507a59`

Rules on `@reviewer`'s CHANGES_REQUIRED at `0507a59` (retry 1 of 3: Issues 1, 3, 4 and 5, the parts that concern the specs and the README) and on `@security`'s three non-blocking findings at the same commit (F1 to F3; `@security`'s verdict there was CLEAN). Written on `docs/rev1`, cut from `0507a59`. The user's standing decision at the time: no publishing language (D-SLC-01; superseded for the public edition by D-SLC-18).

### Issue 1: `README.md` beside the POSIX record. Ruling: allowed

`git diff --name-only 184a4c0 0507a59` lists `README.md`, and Pipeline Contract item 2 allowed only `docs/verification/` and `docs/specs/` between a run commit and the done commit. **`README.md` is added to the allowed paths.** The reason is the one that admits `docs/specs/`: nothing the gate runs reads it. Checked at `0507a59`: `git grep -n README -- tools tests packages package.json` finds nothing. The only Markdown file any tool reads is `docs/specs/assumptions-ledger.md`, through `tools/check-core.mjs` and its test. Neither `eslint .` nor `tsc` reads Markdown. **The rule stands only while that is true.** A change that makes any test, tool, lint rule or build step read `README.md` removes it from the allowed paths, in the same commit. The widening applies to every "may differ only under `docs/verification/` and `docs/specs/`" in this plan, D-SLC-15's "Done" included. Pipeline Contract item 2 now says it.

**`@qa` corrects one sentence in `docs/verification/posix-run.md`, line 3:** "the final tip differs from it only under `docs/verification/` and `docs/specs/`" becomes "the final tip differs from it only under `docs/verification/` and `docs/specs/`, and in `README.md` (D-SLC-17)". That is a docs-only change and needs no run.

### Issue 3: the lock contention test stops at a count, not a clock. Ruling: amend D-SLC-16

The reviewer is right on all three points. (a) "Each process made at least 1 attempt" cannot fail, because every child runs its loop at least once. (b) A progress failure should be read only after the safety assertions have passed, with the counter value in the message. (c) A floor on holds per 10 s depends on load: full-suite runs gave totals from 201 to 335 against a floor of 100, and a spurious failure is costly because it is never retried to green (QA plan item 10).

**The new design** (`pad-manager.md`, "Many processes contend for one lock, on the real file system"). The children stop on a count, with a deadline only as a backstop:
1. Each child loops until a file `done` exists in the test directory, or until 60 s have passed since that child started. `existsSync` is used for that check, which never throws.
2. A holder checks `holds`, then reads the counter and writes back that number plus one. If the number it wrote is **500** or more, it creates `done`. All of this happens before it releases the lock, so `done` is written by a holder.
3. A child that is already past its check when `done` appears may take the lock once more. The counter can therefore end above 500, and it still equals the total number of holds.
4. The test's time limit becomes 120 s.

**The assertions, in this order.** Each failure message carries every child's output and the counter value:

| # | Assertion | Kind |
|---|---|---|
| 1 | Every process exits 0 | safety, unchanged |
| 2 | No error other than `LockedError`, from taking, `holds`, release or the counter | safety, unchanged |
| 3 | `holds` true every time a holder checked it | safety, unchanged |
| 4 | The counter equals the total number of holds | safety, unchanged |
| 5 | The counter is at least 500 | progress; replaces "at least 1 attempt" and "at least 100 holds" |

The run now ends as soon as 500 holds are made, so the time it takes depends on load and the count does not. Only a system slower than about 8 holds per second fails assertion 5, since 500 holds must fit in 60 s. **Measured by `@architect`** on Windows, Node 26.13.1, at `0507a59`, with a scratch child that implements steps 1 to 3 (the test's own child is `@qa`'s to change):

| Item | Measured | Gate | Pass/fail |
|---|---|---|---|
| Alone, 3 runs: time to 500 holds, spawning included | 1.2 to 1.3 s | 500 holds before 60 s | pass |
| 6 copies at once (48 processes), 6 runs | 2.8 to 2.9 s | the same | pass |
| During a full `npm test` in the same checkout, 6 runs | 7.2 to 23.2 s | the same | pass; the slowest is 2.6 times inside the deadline |
| Errors other than `LockedError`, all 15 runs | 0 | 0 | pass |
| Counter equal to the total of holds, all 15 runs | yes (500 or 501) | equal | pass |
| Known bad: M10, a lock that every attempt finds held | 0 holds at 60 s | at least 500 | fail, as it must |

**Mutants.**
- M1 and M2 (a sharing error rethrown) are caught by assertion 2.
- M3 (a sharing error on creation counted as success) is caught by assertion 3 or 4.
- M10 (every attempt throws `LockedError`) is caught by assertion 5, after 60 s.

The counter check now has 500 holds to work with, where the 10-second test had 1,000 to 2,600. So **`@qa` shows M3 killed in 5 of 5 runs, each alone**, as well as M1, M2 and M10. If M3 survives any run, `@qa` reports it, and the count is raised by `@architect`, not by anyone else.

### Issue 4: README fixes. Ruling: as the reviewer asks

`@architect` makes them in this commit:
- **The code path.** "No pseudo-random generator anywhere in the code path" and "contains no computational primitive" now carry the exception: one pinned, labelled placeholder entropy source (ledger L-09, R-01).
- **"One file per requirement."** The drills are one file per requirement, except `tests/drills/auth-faults.test.ts`, which holds REQ-DRL-11 to 13.
- **The decision chain** gains D-SLC-15 to D-SLC-17.
- **The gaps carry their D-SLC-15 numbers:** README gap 2 is G3, gap 3 is G1, gap 4 is G2.
- **The `HELLO` row** in section 3 states its condition: `seq.json` is never rolled back or deleted.

### Issue 5 and F1: `seq.json` and the `hello` sequence. Ruling: one code change, and the rest stated

**F1, a held-back answer from before the upgrade (Medium). Code change, owner `@dev-backend`.**
- **The flaw.** Every client before D-SLC-15 sent `n = 1`. Under D-SLC-15 a file without `hello` read it as 0, so the first run after the upgrade sent 1 again. An answer the network withheld before the upgrade is then accepted by that run.
- **Why a missing `seq.json` counts too.** A client before D-SLC-15 that only enrolled never wrote `seq.json` at all, since only `sign` and `auth-open` took sequences.
- **The fix.** A missing `seq.json`, or one without `hello`, reads `hello` as 1, so the first value issued is 2. REQ-WIT-04 step 4 and the client state row of the API contract say so. Any other damage to `seq.json` stays exit code 2.
- **What `@dev-backend` changes:**
  - In `packages/client/src/state.ts`, the default for a missing `hello` becomes 1, for a missing file as well as a missing key.
  - In `packages/client/test/sequence.test.ts`, the assertion that the first value is 1 becomes 2. Add a case: a pre-upgrade file `{"act": A, "session": S}` yields `hello` 2 first and leaves `act` and `session` as they were.
  - In `packages/client/test/flows.test.ts`, add REQ-WIT-04 "An answer held back before the upgrade does not answer the first run after it". An answer to `n = 1` is held back, then replayed into the first run with a pre-upgrade `seq.json`. Expected: `enrolled` false and hint `BAD_ECHO`.
  - **Mutant:** restore the default of 0. The new flows test must fail.

**Issue 5, rollback or deletion of `seq.json`. Stated; no code change.**
- **The window.** A restored older `seq.json`, or a deleted one, hands out values again. An answer withheld for a reused value is then accepted, if no frame from that witness has been accepted since. Nothing detects this.
- **How the ledger states it.** C-16 now depends on A-04. A-04's status no longer suggests that every rollback is caught: a rollback of pad state is caught (C-06, REQ-LNK-11), but a rollback of the client's own files is not. The same holds for act and session ids, and for an older `sessions.json`, which reopens a closed session.
- **Why no code change.** The reviewer asked whether the client should refuse a missing `seq.json` while links are already `ACTIVE`. That would catch deletion only, not a restored older file, and it would refuse every client from before D-SLC-15 that enrolled but never signed. Catching a rollback needs a second durable record outside the client's files, such as a counter kept by the pad manager. That is a design change outside this PR, and A-04 already names state rollback as custody.

**F2, `n` is predictable (Low). Wording only.**
- **The finding.** C-16's "after this run's `HELLO`" holds only for a holder that follows the protocol. `n` is the last value plus one, so a corrupt witness or a clone holder can build the next answer in advance.
- **The impact** is a false "enrolled", which a corrupt witness can give anyway by answering. The bound is unchanged.
- **Reworded:** C-16, REQ-WIT-04's explanation in `witness-flows.md`, and D-SLC-15's G1 text.

**F3, tokens after a crash (Low). Wording only.** R-16's reason said a token is worth something only while its pad manager runs. That is false after a crash: `endpoint.json` keeps naming the old tokens until the next start, and callers do not check that the manager is alive (`packages/local/src/endpoint.ts`, `readEndpoint`). Reworded: a token becomes worthless once the pad manager is started again, and a crash leaves `endpoint.json` naming the old tokens until then. The same change is made in the README.

### Files this decision obligates

| Path | Owning agent | What must change |
|---|---|---|
| `packages/client/src/state.ts`, `packages/client/test/sequence.test.ts`, `packages/client/test/flows.test.ts` | `@dev-backend` | F1, as above, with its mutant. |
| `packages/local/test/lock-race.test.ts`, `packages/local/test/lock-race-child.ts` | `@qa` | Issue 3: the stop condition, the order of assertions and the messages; M1, M2, M3 (5 of 5) and M10. |
| `docs/verification/posix-run.md` | `@qa` | Line 3, the sentence above. |
| `docs/verification/posix-run.md`, `docs/verification/posix-run.log` | `@qa` | A new container run at the lane's last commit that changes a file outside `docs/verification/`, `docs/specs/` and `README.md`. |
| none | `@reviewer`, then `@security` | Their passes on the commit that adds the record. |

### Status: implemented

- `@dev-backend`, at `d414b48`: F1. A missing `seq.json`, or one without `hello`, reads 1, so the first value is 2. The new test is "An answer held back before the upgrade does not answer the first run after it". At `e12ede3`, tests of the value's order, one value per run and its reuse by the retry. Four mutants are reported killed: `Date.now()` as `n`, the kind `act`, a constant `n = 1`, and a default of 0.
- `@qa`, at `1b53ab8`: Issue 3, the stop at 500 holds with a 60 s backstop. M1, M2, M3 (5 of 5) and M10 are reported killed. **M3 was killed each time by the `holds` assertion, never by the counter assertion.** So the evidence that this test catches M3 is `holds`, not the counter. The counter assertion stays as a check of mutual exclusion, but no mutant shows it catching anything; that is stated, not hidden.
- The container run at `1b53ab8` is recorded at `26f62b0`: 661 of 661 passed, 0 skipped, the 8 POSIX-only mutants killed. Line 3 of the record names `README.md` (Issue 1). Three Windows runs at `1b53ab8`: 661 tests, 649 passed, 12 skipped, 0 failed.
- The reviewer and security passes on the record's commit are the orchestrator's to schedule. They were given at `4c3008b`: `@reviewer` APPROVED, `@security` CLEAN.
- **Not adopted (a non-decision): a guard that at least 2 children took the lock at least once.** `@reviewer` offered it as optional at `4c3008b`. It is not added, for two reasons.
  - It is a weaker form of the per-process claim D-SLC-16 removed. The lock promises at most one holder at a time, not that two waiters both get a turn. One child taking all 500 holds is a starvation the spec permits, so the guard could fail on a correct lock and would then have to be reported and never retried to green.
  - The test already shows contention where it counts: M3 is caught by the `holds` assertion, which needs another process to take the lock while a holder holds it. Every failure message also carries each child's count of holds, so a run in which one child took them all is visible to whoever reads it.
  - If a later mutant survives because nobody contended, this is reopened by `@architect`.

## Decision D-SLC-18: a public evaluation edition, published from a new repository; D-SLC-01 stays in force here

**Recorded as decided in the development repository:** in this decision and in OQ-SLC-23, OQ-SLC-25 and AS-SLC-07, "this repository", "here" and `main` mean that private development repository; the public evaluation edition is the "new public repository" it describes.

**Decision (user, 2026-12-10, given in the question prompt and relayed by the orchestrator):**

1. **Purpose.** An evaluation edition of the slice is published so that other people can evaluate the method, attack it and propose improvements. It is not published to operationalize the method; operational use is the user's, privately, in another project.
2. **Scope.** The whole slice: the packages `link`, `padmgr`, `provision`, `witness`, `client` and `local`; the tools (the checker and the trap); the tests and drills; the specs; the ledger; the README. It is labelled as a research reference, not for production use. **Rejected: publishing the library only.**
3. **History route.** A new, curated public repository, created from a `git archive` export of one reviewed commit, as one fresh commit under an identity the user chooses. **This repository stays a private archive for good and is never made public.** It is not flipped and its history is not rewritten.
4. **D-SLC-01 is superseded for the new public repository only.** In this repository D-SLC-01 stays in force: its text and the 19 lines that state its premise are not changed here. Only a pointer from D-SLC-01 to this decision is added.

**What was reviewed before publication.** The security and publication scan of commit `9418fbe` (2026-12-08), checked item by item against the code at `9418fbe` in the publication plan, which maps every finding to a disposition, a lane and an owner. The public tree is the commit that plan ends at, after its lanes have been reviewed and merged. Nothing is published before the user has decided the open questions below.

**What is deliberately left out of the public tree.** The history of this repository (every commit, both pull requests, their descriptions and the four deleted-branch commits), the commit identity and the session trailers of that history, the host path in line 5 of `docs/verification/posix-run.log`, the publication plan (a working document about the development repository and its owner's steps; the public tree says what was reviewed in its provenance note instead), and the design-session transcript unless the user decides otherwise (OQ-SLC-23).

**In this edition** (lane I1): the publication plan and the transcript are not carried (OQ-SLC-23 was decided for a design rationale, `docs/session/design-rationale.md`). Where this decision and D-SLC-19 cite "the plan", its sections or its lanes, they refer to that plan, which stays in the development repository; the provenance note in `README.md` ("How this repository was made") says what was reviewed.

**Where the public tree's text lives.** In this repository, on the branch `edition/public`, cut from `main` after the fix lanes of the plan have merged and never merged back (AS-SLC-07). `main` keeps the private premise; the 19 lines below differ between the two only there.

### The 19 lines that state the private premise

Line numbers are as of `9418fbe`. "Public tree" is the text on `edition/public`, exported to the new repository. "This repository" is `main`.

| # | Where (`9418fbe`) | Says now | Public tree | This repository |
|---|---|---|---|---|
| 1 | `README.md:9` | The repository is private and stays private; nothing is published (D-SLC-01). | "This repository is the public evaluation edition of chitpad: a reviewed snapshot of a private development repository, published so that the method can be evaluated, attacked and improved. It is a research reference, not for production use (decision D-SLC-18, which supersedes D-SLC-01 for this repository)." | Unchanged. |
| 2 | `README.md:257` | Six packages, consumed as source. Nothing is packaged or published. | "- **npm workspaces**, six packages, consumed as source. No package is published to a registry, and every manifest keeps `\"private\": true` (D-SLC-18)." | Unchanged. |
| 3 | `README.md:794` | Departure: the repository is never made public and nothing is published (D-SLC-01). | "The development repository stayed private (D-SLC-01). This evaluation edition publishes a reviewed snapshot of the spec, the ledger, the code and the tests, with no recorded demo and no release step (D-SLC-18)." | Unchanged. |
| 4 | `README.md:814` | Decision row: the repository is private permanently, nothing is published. | Row kept, with "for the development repository" after "The user's decision" and "Superseded for this public edition by D-SLC-18." at its end; a row for D-SLC-18 is added below it. | Unchanged. |
| 5 | `README.md:839` | The background documents are private material for the user's own use. | The last clause ("and like everything else here ...") is removed. Which documents the line links depends on OQ-SLC-23. | Unchanged. |
| 6 | `docs/specs/00_SPEC_INDEX.md:5` | This repository is private and stays private; nothing in it is published. | "**This is the public evaluation edition: a research reference, not for production use** (user decision D-SLC-18 in `slice-plan.md`, which supersedes D-SLC-01 for this repository)." | Unchanged. |
| 7 | `docs/specs/00_SPEC_INDEX.md:31` | `D-SLC-01` is the user's: the repository is private permanently. | "`D-SLC-01` is the user's: the development repository is private permanently (superseded for this edition by `D-SLC-18`)", plus the `D-SLC-18` clause and count below. | The premise clause is unchanged. The clause for `D-SLC-18` is added and the count becomes 18 (this branch). |
| 8 | `docs/specs/00_SPEC_INDEX.md:48` | The background documents are private material for the user's own use (D-SLC-01). | The last sentence is removed. Which documents the paragraph names depends on OQ-SLC-23. | Unchanged. |
| 9 | `docs/specs/slice-plan.md:8` | The repository is private and stays private; nothing in it is published (D-SLC-01). | "This document describes the slice as built in a private development repository (D-SLC-01); this public evaluation edition is a reviewed snapshot of it (D-SLC-18)." The clause "no GitHub Actions at this stage" in the same line is corrected by the plan's documentation lane. | Unchanged. |
| 10 | `docs/specs/slice-plan.md:87` | The repository is never packaged (D-SLC-01), so no built entry point is declared. | "No package is published (D-SLC-01, D-SLC-18: every manifest keeps `\"private\": true`), so no built entry point is declared." | Unchanged. |
| 11 | `docs/specs/slice-plan.md:228` | User decision: the repository is never made public; no deliverable for anyone outside the repository. | "**User decision: the development repository is never made public** (D-SLC-01). The plan ends at review and security audit (B5). **A later user decision (D-SLC-18) publishes a reviewed snapshot as an evaluation edition from a new repository**, with no recorded demo and no release step." | Unchanged. |
| 12 | `docs/specs/slice-plan.md:257` | The repository is never packaged (D-SLC-01). | "No package is published (D-SLC-01, D-SLC-18), so no built entry point is declared." The rest of the cell is kept. | Unchanged. |
| 13 | `docs/specs/slice-plan.md:1214` | The user's standing decision holds: no publishing language (D-SLC-01). | "The user's standing decision at the time: no publishing language (D-SLC-01; superseded for the public edition by D-SLC-18)." | Unchanged. |
| 14 | `docs/specs/slice-plan.md:1410` | Heading: the repository is private, permanently. | The heading gets " (superseded for this edition by D-SLC-18)" at its end. | Unchanged. |
| 15 | `docs/specs/slice-plan.md:1412` | The repository will never be made public; nothing in it is published. | Kept verbatim as the record of the decision. Directly below it: "**Superseded for the public evaluation edition by D-SLC-18 (user, 2026-12-10).** D-SLC-01 still governs the private development repository, which is never made public; the bullets below describe that repository." | Kept. Directly below it the pointer of this branch: D-SLC-01 governs this repository, and D-SLC-18 governs the public edition only. |
| 16 | `docs/specs/slice-plan.md:1414` | The plan ends at review and audit; no release step. | Kept verbatim under the superseded marker of row 15. | Unchanged. |
| 17 | `docs/specs/slice-plan.md:1415` | The specs, ledger, code, transcript and artifact pages are for the user's own use. | Kept verbatim under the superseded marker of row 15. | Unchanged. |
| 18 | `docs/specs/slice-plan.md:1416` | Nothing prepares material for anyone outside the repository. | Kept verbatim under the superseded marker of row 15. | Unchanged. |
| 19 | `docs/specs/slice-plan.md:1417` | `docs/session/` and `docs/artifacts/` stay as private background. | Kept verbatim under the superseded marker of row 15. What the public tree carries of `docs/session/` is OQ-SLC-23. | Unchanged. |

Two further hits of the scan's search, `docs/specs/pad-manager.md:568` and `:1032` ("State stays private across writes"), are about file modes and stay in both trees.

**Check on the public tree** (run on `edition/public` before export). Every line this search prints must be one of: rows 14 to 19 above in their public form (rows 15 to 19 under the superseded marker); the two `pad-manager.md` lines; or a line inside this section, which quotes the premise in order to supersede it. Any other hit fails the check:

```
git grep -n -i -E "stays private|never (be )?made public|private,? permanently|nothing (in it )?is published|nothing is packaged or published|never packaged|user's own use|no publishing language|no release step|anyone outside the repository|private background" -- README.md docs
```

On `main` the same search prints the 21 lines it printed at `9418fbe` (rows 1 to 19 and the two `pad-manager.md` lines), plus lines inside this section, the pointer under D-SLC-01 and lines of the publication plan, and nothing else.

**Correction by lane I1 (2026-12-11), recorded rather than rewritten.** The public text of rows 3, 4, 7, 11 and 13 itself names the superseded premise (for example "no release step" in row 3, "private permanently" in rows 4 and 7), so the check above, read literally, fails on the text this table prescribes. The allowed set on `edition/public` is therefore: **every row 1 to 19 in its public form** (rows 15 to 19 under the superseded marker, the marker included); the two `pad-manager.md` lines; and lines inside this section. Any other hit still fails the check.

**Where the 19 rows are on `edition/public`** (lane I1; the line numbers above are those of `9418fbe`): row 1 `README.md:20`; 2 `README.md:277`; 3 `README.md:886`; 4 `README.md:928`; 5 `README.md:955`; 6 `docs/specs/00_SPEC_INDEX.md:5`; 7 `00_SPEC_INDEX.md:31`; 8 `00_SPEC_INDEX.md:48`; 9 `slice-plan.md:8`; 10 `:88`; 11 `:229`; 12 `:258`; 13 `:1213`; 14 `:1830`; 15 `:1832` (the marker at `:1834`); 16 to 19 `:1836` to `:1839`. Rows 1, 2, 3 and 5 differ from the `main` text of the same rows; row 4 keeps the `main` row with the two additions; rows 14 to 19 are kept verbatim, with the marker replacing `main`'s pointer under D-SLC-01.

### Files this decision obligates

This decision obligates no code or test change. The code and test changes are in the plan's lanes, each of which gets its own ruling (D-SLC-19 onwards) before any code is written, and none of which starts before the user has approved the plan.

| Path | Owning agent | What must change |
|---|---|---|
| `docs/specs/slice-plan.md` | `@architect` (this branch) | This decision; the pointer under D-SLC-01; OQ-SLC-17 to OQ-SLC-28 and AS-SLC-07 and AS-SLC-08 in Open Questions. |
| `docs/specs/00_SPEC_INDEX.md` | `@architect` (this branch) | The status sentence of line 7 (open questions), row 31 (D-SLC-18 and the count), rows 32 and 33 (the counts of OQ and AS). |
| The publication plan | `@architect` (this branch) | New: the plan (in the development repository only). |
| `README.md`, `docs/specs/00_SPEC_INDEX.md`, `docs/specs/slice-plan.md` on `edition/public` | `@architect` (plan lane I1) | Rows 1 to 19 above, as the "Public tree" column gives them. |
| The publication plan on `edition/public` | `@architect` (plan lane I1) | Removed from the public tree (`git rm`), with any link to it. |

### Open questions this decision raises

They are listed in Open Questions below (OQ-SLC-17 to OQ-SLC-28), with the plan's recommendation where it has one, and with the user's decision on each. The publication plan names what each one blocks.

## Decision D-SLC-19: the design of the fix lanes A to G, H1 and J1 of the public-edition plan

**Decision (user, 2026-12-10, relayed by the orchestrator):** the publication plan is approved, and OQ-SLC-24 is decided for option (a): "witnesses accept an assertion only for a session the verifier opened first". **Rejected:** option (b), the `HELLO` pattern alone with the pre-assertion written as a stated limit. It is not part of this design, and residual R-20, which the plan drafted for it, is never written; the number is retired. Written on `docs/d18-public-plan` at `02e29af`; every line and code fact below was read at that commit, whose code is `main` at `9418fbe`.

This ruling settles, before any code is written, what each code lane of the plan builds, which tests show it, which mutants each new test must kill, and which files each lane may touch. Where a requirement changes, the requirement text is amended in its own spec in this same commit (lane A in `witness-flows.md`; lanes B, D and G by a paragraph marked "D-SLC-19" in `assumptions-ledger.md`, `pad-manager.md` and `witness-flows.md`). The ledger rows (claims, residuals, components) are not edited here: they say what is true at `main`, and each one below is written by `@architect` in lane H2 once `@qa` has confirmed the lane it depends on, as D-SLC-15 did for C-16.

### Lane A: fresh witness answers and opened sessions (CANON-0003, -0005, -0019, -0034, -0062)

**A1, the request value `n` (CANON-0005, new REQ-WIT-12).** A link frame does not name the request it answers. An adversary on the transport can keep a witness's answer, let the client time out, and deliver the kept answer in a later run, where the pad manager accepts it because its counter is above everything accepted so far. G1 (D-SLC-15) closed this for `HELLO` only. The same is done for every other request whose answer the client counts:

1. `ATTEST_REQ`, `AUTH_ASSERT` and `VOUCH_REQ` gain the key `n` (non-negative integer). `ATTESTATION`, `AUTH_ACK` and `VOUCH` gain the key `n`, set by the witness to the request's `n`. The witness keeps no state for `n`.
2. The client takes `n` from a new sequence kind `req` in `seq.json`, made durable before the first frame of the run is built. One value per run of `auth-assert`, `auth-check`, `verify` and `dispute`, the same for all five witnesses and for the one retry of REQ-WIT-09, never reused. A run that sends no frame (`auth-check` on a session that is not open) takes none. `enroll-confirm` keeps its own kind `hello`; `auth-open` takes none, because its session id is already a fresh durable value (A2).
3. A `seq.json` without `req`, and a missing `seq.json`, read `req` as 0, so the first value is 1. No earlier answer can carry `n`: the decoder refuses any body whose keys are not exactly the table's, so an answer built before this change never matches. A `req` that is not a non-negative integer is a configuration error (exit code 2), as for the other keys.
4. Each accepting predicate in `packages/client/src/flows.ts` adds `m.n === n`. An answer with another `n` is the existing `BAD_ECHO` (the witness is counted `UNREACHABLE`, with `hint` `"BAD_ECHO"`).

Effect: an answer kept back from an earlier run is counted as no answer. So a `NO_RECORD` kept from a `verify` run before the act was signed cannot be replayed into a later `dispute` to turn `INCONCLUSIVE` into `REFUTED`, which is what X-03 says `REFUTED` means.

**A2, opened sessions (CANON-0003, REQ-WIT-05 amended).** Today a witness stores any assertion it receives, keyed by prover and session, and keeps it until asked. Session ids are `<verifier>:<seq>`, which anyone can predict. A holder of Alice's pad copy at one moment can therefore assert Bob's next hundred sessions, and Bob's later `auth-check` reaches `AUTHENTICATED` from those stored assertions with no one holding the pad now. The remedy:

1. **New messages.** `AUTH_OPEN` (`0x34`, verifier to witness, keys `session`, `prover`) and `OPEN_ACK` (`0x35`, witness to verifier, keys `session`, `prover`, `witness`, `status`, `reason`; `status` is `OPENED` or `REJECTED`, `reason` is set exactly when `REJECTED`). Both carry an empty `doc`. The codec then has 13 types.
2. **`auth-open` becomes a network command.** The client takes the next `session` sequence and makes it durable, records the session as open in `sessions.json` (durable), and only then sends `AUTH_OPEN {session, prover}` to each witness. It accepts an `OPEN_ACK` whose `session` and `prover` echo the request and whose `witness` is that witness. Output keys: `session`, `opened` (the number of `OPENED` answers), `witnesses` (each with `result` `OPENED`, `REJECTED` or `UNREACHABLE`, and `reason` when rejected), `suspect_clone`. Exit 0 when `opened >= Q_AUTH` (3), else 1. The session stays open locally either way; with fewer than 3 openings no check of it can reach `AUTHENTICATED`, and Bob opens another.
3. **The session id stays `<verifier>:<seq>`.** It needs no unpredictability: the witness refuses an assertion for a session it has not been told is open, and only a holder of the verifier's pad copy can tell it (C-03). A random id would need a generator on the core path, which the slice does not have. This is the choice the brief asked for between "pad-manager" and "session" ids: the id comes from the client's durable session sequence, not from pad bytes.
4. **One record per session at each witness**, under the key `session/<verifier_link_id>/<session>`, where `<verifier_link_id>` is the link id the `AUTH_OPEN` frame arrived on. Its value is UTF-8 JSON, one of:
   - `{"state":"OPEN","prover":P}`
   - `{"state":"ASSERTED","prover":P,"prover_link":L}`
   - `{"state":"VOUCHED","prover":P,"prover_link":L,"n":N}`

   Keying by the verifier's link id means a re-enrolled verifier (new link, and possibly a fresh `seq.json` that reuses session numbers) never meets an old record. The old `auth/<prover>/<session>` records are never read again and are left in place.
5. **The witness on `AUTH_OPEN`** from sender S on link K:
   - `session` does not begin with `S:`: `REJECTED`, reason `BAD_SESSION`.
   - `prover` is not enrolled: `REJECTED`, reason `UNKNOWN_PROVER`.
   - No record at `session/K/<session>`: write `OPEN` with that prover, durable, and answer `OPENED`.
   - A record in state `OPEN` with the same prover: `OPENED`, nothing written (the client's retry).
   - Any other record: `REJECTED`, reason `SESSION_EXISTS`.
6. **The witness on `AUTH_ASSERT`** from sender S on link L. The existing checks run first and unchanged: `NOT_SENDER`, `BAD_SESSION`, `UNKNOWN_VERIFIER`. Then, with V the verifier's current link id (`linkOf(verifier)`), the record at `session/V/<session>`:
   - in state `OPEN` with prover S: write `ASSERTED` with `prover_link` L, durable, and answer `RECORDED`;
   - in state `ASSERTED` with prover S and `prover_link` L: `RECORDED`, nothing written (a retry, or a second run by the prover);
   - anything else, including no record: `REJECTED`, reason `NOT_OPEN`. Nothing is written. **This is the refusal of a pre-assertion.**
7. **The witness on `VOUCH_REQ`** from sender S on link K, for `session`, `prover` and `n`. The record at `session/K/<session>` gives `ASSERTED` only when its prover is the request's `prover`, the prover's current link id still equals its `prover_link`, and either:
   - its state is `ASSERTED`: the witness first writes `VOUCHED` with this `n`, durable, then answers `ASSERTED`; or
   - its state is `VOUCHED` with this same `n`: `ASSERTED`, nothing written (the client's one retry inside the run).

   In every other case the answer is `NO_ASSERTION` and nothing is written. So each assertion is vouched for in one run of `auth-check` only: the record is consumed by the first vouch, as OQ-SLC-24 (a) says, but the consumption is bound to that run's `n`, so a lost reply does not turn the run's own retry into `NO_ASSERTION`.
8. **The client's `auth-assert` and `auth-check`** are otherwise unchanged. `auth-assert` gives each witness row its `result` and `reason` as today, so a pre-assertion shows as `REJECTED` with reason `NOT_OPEN` at every witness and exits 1. `auth-check` closes the session on `AUTHENTICATED`, as today.

**Ordering and replay.**
- A witness stores an `ASSERTED` record only over an `OPEN` record, which it wrote on an `AUTH_OPEN` that only a holder of the verifier's pad copy could build (C-03). Bob's client builds that frame only after the session value is durable, and never builds an `AUTH_OPEN` for that value again in another run. So an assertion a witness accepts was sent after Bob's `auth-open` run began, if the verifier side follows the protocol.
- A replayed `AUTH_OPEN`, `AUTH_ASSERT` or `VOUCH_REQ` frame is refused by the link (C-05).
- A frame kept back and delivered later is accepted by the link but changes nothing: `AUTH_OPEN` and `AUTH_ASSERT` are idempotent for the same session, prover and link, and a late `VOUCH_REQ` carries an old `n`. That `n` either finds the record already `VOUCHED` with another value (`NO_ASSERTION`) or consumes it under its own `n`, which the current run then sees as `NO_ASSERTION`. Both reduce liveness only.
- Every handler writes its record, and the write is durable, before the answer frame is built. The witness handles one frame at a time (`serialised`, unchanged).
- Liveness costs: a witness that is down at `auth-open` cannot record that session's assertion. Three witnesses must be reachable at all three steps, which is the bound C-12 already states.

**Pad cost.** Each authentication now spends one more slice in each direction on each of the verifier's five witness links: the `AUTH_OPEN` and its `OPEN_ACK`. The prover's links are unchanged. `tests/e2e/witness-pad-cost.test.ts` sends no authentication frame and is not changed. The README's cost figures are lane H2's.

**A3, redirects (CANON-0019).** The witness `fetch` in `packages/client/src/pad-port.ts` sets `redirect: 'error'`, as `packages/local/src/call.ts` already does. A stand-in witness that answers 307 to a second listener: the client counts that witness `UNREACHABLE` with the hint it gives any network error today, and the second listener receives no request.

**A4, echo tests (CANON-0034).** For each echo term in each accepting predicate of `flows.ts` there is one test in `packages/client/test/flows.test.ts` that sends an answer differing only in that term, and asserts that the witness is counted `UNREACHABLE` with hint `BAD_ECHO`. These are the terms: `n` and `witness` (`HELLO_ACK`); `session`, `prover` and `witness` (`OPEN_ACK`); `session`, `n` and `witness` (`AUTH_ACK`); `session`, `prover`, `verifier`, `n` and `witness` (`VOUCH`); `act_id` and `witness` (`ASSENT_ACK`); `act_id`, `signer`, `n` and `witness` (`ATTESTATION`). Add one more test for the party rule of `attest`: a `RECORDED` answer naming another counterparty is not counted for a third party. Each test must fail when its term is removed. Report each such mutant.

**A5, temporary directories (CANON-0062, client part).** `packages/client/test/cli.test.ts`, `sequence.test.ts` and `flows.test.ts` remove every directory they create, in an `after` hook that also runs when a test fails.

**Tests whose expectations lane A changes.** `auth-open` now sends frames and its output has four keys, so these change with it:
- `packages/client/test/cli.test.ts`: lines 106, 306 to 311, 327 to 333 and 363. The last runs with one witness link, so it now exits 1.
- `tests/drills/one-process.test.ts`: lines 88 to 95. REQ-WIT-11's scenario now reads "those that did not exit 3 printed distinct session ids".
- `tests/e2e/slice.test.ts`, `tests/e2e/auth.test.ts` and `tests/drills/auth-faults.test.ts`.

`tests/e2e/trap.test.ts` runs `auth-open` against honest witnesses and checks only the session id. It belongs to lane B, and lane A must not edit it. If lane A's change makes it fail, lane A stops and reports.

**Scripted liar (`tests/support/byzantine-witness.ts`).** Every mode handles `AUTH_OPEN` as an honest witness does, and echoes `n` wherever an honest witness would, unless its mode says otherwise. The existing modes keep their behaviour. Two modes are new:

| Mode | Behaviour |
|---|---|
| `open-refuse` | Answers every `AUTH_OPEN` with `REJECTED`, reason `SESSION_EXISTS`, and records nothing. Otherwise honest. |
| `replay-first` | Answers honestly, and keeps the meta of the first answer it builds for each answer type. Every later request of that type gets that same meta, with its old `n`, in a new frame. This is what a network adversary achieves by keeping back that first answer and delivering it later. Records are kept honestly. |

**New drills.** REQ-DRL-15 and REQ-DRL-16, in `witness-flows.md` with their expected values. REQ-DRL-15 covers pre-assertion and liveness with witnesses that refuse to open. REQ-DRL-16 covers kept-back answers in `verify` and `dispute`.

**Ledger changes, written by `@architect` in lane H2 when `@qa` has confirmed lane A:**
- **C-11** becomes: "False authentication. A verifier reaches `AUTHENTICATED` for a session the prover did not assert after the verifier's `auth-open` run for it began, or on vouches built for another run of `auth-check`." The bound and the dependencies are unchanged.
- **C-12** gains: "`auth-open` exits 0 under the same faults."
- **New C-17:** "Fresh answers. Every witness answer counted by `auth-assert`, `auth-check`, `verify` or `dispute` carries this run's `n`, taken from a durable sequence and never reused. If its builder follows the protocol, it was built after this run's request (REQ-WIT-12). As for C-16, a holder that does not follow it can build an answer for the next `n` in advance; that gains it nothing a corrupt witness does not already have. This holds only while `seq.json` is never rolled back or deleted (A-04)." Bound: "at most 2^-62 per link that a counted answer was not built by a holder of the witness's copy (C-03)". Rests on: THEOREM (C-03) plus CUSTODY (C-04, C-05). Depends on: A-01, A-03, A-04, C-04.
- **R-07** gains: "The session is fresh (C-11 as amended); the channel binding is still missing."
- **X-03** (the meaning of `REFUTED`) is true after A1; lane H2 checks its wording against REQ-DRL-16.

**Mutants for lane A.** Each is applied in a scratch copy and run with `node --test --test-timeout`, as D-SLC-15 prescribes. The report records the file, the line, the text replaced, the commit and the assertion that fails. A mutant that survives is reported, not explained away. Mutants are not committed.

| Scenario | Mutant (one change) | Must fail on |
|---|---|---|
| REQ-DRL-15 "An assertion made before the session is opened is refused" | `onAuthAssert` treats a missing record as `OPEN` for the sender | `recorded` 0 at the first `auth-assert` |
| REQ-DRL-15 "An assertion made before the session is opened is refused" | `onVouchReq` answers `ASSERTED` for a record in state `OPEN` | result `NOT_AUTHENTICATED` at the first `auth-check` |
| REQ-WIT-05 "A vouch is given for one run only" | `onVouchReq` no longer writes `VOUCHED` | vouches 0 at the second run |
| REQ-WIT-05 "The run's own retry still gets the vouch" | the `VOUCHED`-with-same-`n` case removed | status `ASSERTED` on the repeated request |
| REQ-WIT-05 "An assertion does not survive the prover's re-enrollment" | the `prover_link` comparison removed from `onVouchReq` | status `NO_ASSERTION` |
| REQ-WIT-05 "A re-enrolled verifier does not meet an old session" | the record key uses the verifier's party id instead of the link id | status `OPENED` for the new link |
| REQ-WIT-05 "Opening twice is answered the same" | the same-prover `OPEN` case removed from `onAuthOpen` | status `OPENED` on the second request |
| REQ-DRL-15 "Two witnesses that refuse to open do not stop authentication" | `Q_AUTH` set to 4 | result `AUTHENTICATED` |
| REQ-DRL-16 "A kept-back answer does not count in a dispute" | the `m.n === n` term removed from `attest` | result `INCONCLUSIVE`, not `REFUTED` |
| REQ-DRL-16 "A kept-back answer does not count in a verify" | the same | w1's outcome `UNREACHABLE` with hint `BAD_ECHO` (it would be `NO_RECORD`) |
| REQ-WIT-12, one row per request type | the `m.n === n` term removed from `authAssert`, then (separately) from `authCheck` | the outcome of the A4 test for that term |
| REQ-WIT-12 "A missing req reads as 0" | the default for a missing `req` changed to 1 | first `n` 1 |
| A3 "A redirect is not followed" | `redirect: 'error'` removed | the second listener received 0 requests |

**Amendments to lane A (D-SLC-19, 2026-12-10, on `fix/lane-a-witness-freshness` at `aa5334b`).** Rulings on the lane's questions; none changes the design above.
- **A-am1, `tests/drills/replay.test.ts`.** REQ-DRL-05 builds an `ATTEST_REQ` by hand to show a link-level replay (`409 STALE_COUNTER`). The codec now requires `n`, so the meta gains `n: 1` and nothing else; the value is irrelevant to the drill, which tests the link counter, not the client's echo check. The file joins lane A's row for that one change.
- **A-am2, `seq.json` holds four keys.** `nextSequence` writes every kind it read, and a missing `req` reads 0 (A1 item 3). So `packages/client/test/sequence.test.ts` "The HELLO value is persisted before use" expects `{act: 4, session: 2, hello: 2, req: 0}`. This is the intent: a file is rewritten whole, with each absent key at its default.
- **A-am3, "any command" in REQ-WIT-12 means any command that takes a sequence value.** `seq.json` is read only when a sequence value is taken, and a damaged `act`, `session` or `hello` already behaves this way. So a `req` that is not a non-negative integer makes every command that takes a sequence value (`sign`, `auth-open`, `enroll-confirm`, `auth-assert`, `auth-check` on an open session, `verify`, `dispute`) exit 2 before it sends a frame. A command that takes none (`status`, `link add`, `auth-check` on a session that is not open) does not read `seq.json` and is unaffected. Making it stricter would add a read of `seq.json` to commands that do not need it. REQ-WIT-12 item 3 and its scenario "A missing req reads as 0" are reworded to say this, in `witness-flows.md`.
- **A-am4, the scripted liar keeps no enrollment table.** Accepted. It is the adversary, not the code under test, and on `main` it already omits `UNKNOWN_VERIFIER` for this reason. It now also omits `UNKNOWN_PROVER` on `AUTH_OPEN` and the `prover_link` comparison on `VOUCH_REQ`: every drill world enrolls both people with every witness and no drill re-enrolls a prover while a liar runs, so neither check could change a drill's outcome. Both checks are shown on the honest witness by `packages/witness/test/core.test.ts` and the mutants above. Condition: a drill that re-enrolls a prover, or uses a party not enrolled at every witness, while a liar runs needs a new ruling first; the narrowing stays stated in the header comment of `tests/support/byzantine-witness.ts`.

### Lane B: the core-path checker and the trap (CANON-0004, -0010, -0017, -0031, -0037, -0066)

The requirement text is amended in `assumptions-ledger.md` (REQ-LED-04, -05, -06, -08) under paragraphs marked "D-SLC-19".

- **B1, package entry points (CANON-0004).** The checker reads every `packages/<pkg>/package.json`. These fail with `CORE-DEP`:
  - an `exports` target, at any depth of a conditions object, that is not `./src/<path>.ts` naming a file that the manifest's `files` map lists for that package;
  - an `imports` field;
  - a `main` field;
  - a `bin` value that is not `./dist/<path>.js` with no `..` segment.
  
  Separately, any `@chitpad/<pkg>/<subpath>` specifier in a core file fails `CORE-IMPORT`. Only the bare `@chitpad/<pkg>` may be imported. At `02e29af` every package's `exports` is `{".": "./src/index.ts"}`, no package has `imports` or `main`, and the four `bin` values are `./dist/...js`, so `main` stays green.
- **B2, the pinned exception list (CANON-0017).** `tools/check-core.mjs` holds the one permitted exception as a constant (path, `allow`, `ledger`, `importable_from`), and `lint:core` fails with `CORE-EXCEPTION` unless `exceptions` deep-equals the list holding exactly that entry. Its `reason` text is not compared. The pin test in `check-core.test.mjs` stays.
- **B3, `fetch` and compression streams (CANON-0010).**
  - **Trap.** `tools/trap-primitives.mjs` replaces the global `fetch` with a plain function. That function takes the target from a string, a `URL`, or a `Request`'s `url`. When the parsed scheme is anything other than `http:`, or the target does not parse, it records `fetch:<scheme>` (or `fetch:unparsable`) and throws. Otherwise it calls the original, which is held only in the trap's closure. The replacement obeys the D-SLC-10 and D-SLC-12 rules for every replacement: no route from it leads back to an untrapped function. The trap also replaces the `CompressionStream` and `DecompressionStream` constructors with functions that record and throw.
  - **Checker.** `CompressionStream` and `DecompressionStream` join REQ-LED-05's banned globals and banned property names.
  - **Ledger (H2).** R-12 is amended to say that these two routes are closed by the trap, and that a redirect from an `http:` target is followed inside Node's `fetch`, after the trap's check. Against that, every core `fetch` sets `redirect: 'error'`: `local/src/call.ts` does today, and `client/src/pad-port.ts` does after A3. A third `fetch` without it is not detected by any tool.
- **B4, the canary (CANON-0037).** On load, the trap appends one line `LOADED <pid>` to the trap log. `tests/e2e/trap.test.ts` separates these lines from all others. It asserts that their count is at least the number of `chitpad` commands the test ran, and that no other line exists. With the trap not loaded the count is 0 and the test fails.
- **B5, mutant copies (CANON-0066, checker part).** `tools/check-core.test.mjs` writes each mutant copy of the checker into a directory made with `mkdtempSync` under `os.tmpdir()`, and removes that directory in `finally`. The copy's `import ts from 'typescript'` is rewritten to the file URL that `import.meta.resolve('typescript')` gives in the repository. Nothing is written under `tools/`.
- **B6, the pad-file boundary (CANON-0031).** `tools/pad-boundary.test.mjs` searches every directory `packages/*/src` that it finds by listing `packages/`, except `padmgr` and `provision`, so `local` is covered and a new package will be too. One fixture test plants `a2b.pad` in a temporary copy and asserts that the search finds it.
- **Mutants for lane B:**

| Test | Mutant | Must fail on |
|---|---|---|
| B1 `exports` | the `exports` check removed | `CORE-DEP` for `{"./x": "./vendor/x.js"}` |
| B1 subpath | the subpath term of the workspace-import regex restored to `(/.*)?` | `CORE-IMPORT` for `@chitpad/link/src/engine.ts` |
| B2 | the deep-equal replaced by the old shape check | `CORE-EXCEPTION` for an `allow` of `["node:crypto","node:tls"]` |
| B3 `fetch` | the scheme check removed | the trap log names `fetch:https:` for a call to `https://127.0.0.1:1/` (the call must not complete) |
| B3 streams | the `CompressionStream` replacement removed | the trap log names `CompressionStream` |
| B4 | the `LOADED` line removed | the canary assertion |
| B6 | the directory list restored to the three fixed names | the fixture test |

### Lane C: build and the nested gate (CANON-0016, -0066)

- **The build script.** The root `build` script becomes `npm run build --workspaces --if-present`, and `tools/build.mjs` is deleted. No shell ever receives a directory name. The reason recorded for the wrapper (B0: no workspace yet) no longer holds. npm runs the workspaces in the order the `packages/*` glob gives (alphabetical). Each package's `build` is `tsc -p tsconfig.build.json`, and lane C shows that this order builds from a fresh clone: the nested gate does.
- **Mentions of the wrapper.** No test names `build.mjs`; a search of `tests/`, `tools/*.test.mjs` and `packages/` at `02e29af` found none. `docs/specs/slice-plan.md` lines 75, 108 and 237 and `README.md` lines 579 and 751 mention it. They are lane H2's, not lane C's.
- **The nested gate.** `tests/e2e/gate.test.ts` line 125 runs `npm ci --ignore-scripts` instead of `npm ci`. Lane C reports the full gate passing with it.
- **Test.** A gate assertion: in the fresh clone, `npm run build` exits 0 and every package with a `build` script has a `dist/`.
- **Mutant.** The `--if-present` flag removed while a package without a `build` script is planted in the clone. The planted package is in the test only; the result is reported either way, as evidence of what the flag does.

### Lane D: the file entropy source (CANON-0002, the lean fix)

REQ-PRV-03 is amended in `pad-manager.md` under a paragraph marked "D-SLC-19". `FileSource` (`packages/provision/src/sources/file.ts`) changes in three ways:

1. **Lock.** Before its first read it takes `acquireLock` from `@chitpad/local` on `<real path>.chitpad.lock`, beside the source's resolved real path. It holds the lock until `close()`. A second run on the same file, whether by another process or another source in the same run, is refused with exit code 3 (`EXIT.SOURCE`) and the message `file source <path> is in use by another run`. A lock left by a process that is no longer running is taken over, under the lock's existing rule. A source whose directory cannot hold the lock file is refused with exit code 3.
2. **Zeroing on read.** After its existing all-zero check, each `read(n)` overwrites the region it read with zeros and fsyncs the file before returning the bytes. If that write fails, the bytes are zeroed in memory and the run fails with exit code 3. A run that is killed after any read has therefore already zeroed what it read. The next run reads from offset 0 as today, meets the all-zero block, and is refused.
3. **`close()`** only closes the file and releases the lock.

CANON-0002's reproduction (two concurrent runs, or a killed run followed by a new one) can then no longer produce two identical pads. The lock's process-id rule (CANON-0007) is unchanged and remains a "can follow" item.

**Tests** in `packages/provision/test/provision.test.ts`:
- A second `FileSource` on the same file is refused with exit code 3 while the first holds it.
- A child process reads one slice and is killed. A new run on the same file is then refused with exit code 3 (all-zero block), and the first `SLICE_BYTES` of the file are zero on disk.

**Mutants:**
- Lock acquisition removed: the first test fails.
- Zeroing moved back into `close()`: the second test fails.

### Lane E: one durable-write helper (CANON-0013)

- **The helper.** `packages/local/src/durable.ts` exports `writeFileDurable(path, bytes, fs?, platform?)`. It:
  - writes `<path>.tmp-<pid>` with flag `wx` and mode `0o600`;
  - writes all the bytes, fsyncs the file and closes it;
  - renames it over `path`;
  - opens the directory, fsyncs it and closes it.
  
  The directory fsync is skipped when `platform` is `win32`, as `fsyncDir` in `packages/padmgr/src/fs-storage.ts` (lines 173 to 181) does today. On failure it removes the temporary file and rethrows. `fs` and `platform` default to the real ones; they are test seams.
- **Where it is used.** These sites call it:
  - `packages/client/src/state.ts` (lines 30 to 44);
  - `packages/witness/src/node/files.ts` (lines 10 to 18);
  - `packages/padmgr/src/capability.ts` (the rename at line 51);
  - `packages/padmgr/src/server.ts` (`saveLinks`, line 247, which today has no fsync at all);
  - `packages/padmgr/src/fs-storage.ts` (the state write, lines 222 to 226).
  
  Their own write code is removed.
- **Manifest and ledger.** `core-manifest.json` gains `"packages/local/src/durable.ts": "L-17"`. `node:fs` and `node:path` are already allowed under `packages/local/src/`. L-17's component text gains ", the durable-write helper" (H2).
- **Tests** in `packages/local/test/durable.test.ts`:
  - With an injected file system, the order of calls is: open temporary (`wx`, `0o600`), write, fsync, close, rename, open directory, fsync directory, close. With `platform` `win32` the last three are absent.
  - A failed rename leaves no temporary file.
  - A source search finds no `renameSync` in any `packages/*/src` file except `local/src/durable.ts` and `local/src/lock.ts`.
- **Mutants:**
  - The directory fsync removed: the order test fails.
  - `server.ts` restored to its own `renameSync`: the search test fails.

**Lane E amendments (ruling on the lane's first gate run).** The drill `INTERNAL -> 503 PADMGR_UNAVAILABLE` in `tests/drills/pad-refusals.test.ts` forced the state write to fail by making a directory at `<pad dir>/state.json.tmp`. The helper writes `<path>.tmp-<pid>`, with the pad manager's process id, so that blocker no longer triggers and the request answers 200.

- **E-am1, `tests/drills/pad-refusals.test.ts` (that one test only).** The blocker becomes "the write is refused by the file system":
  1. Before the first request, record the modes of `<pad dir>` and `<pad dir>/state.json` (`statSync(...).mode & 0o777`).
  2. Run `chmodSync(<pad dir>/state.json, 0o444)`, then `chmodSync(<pad dir>, 0o555)`.
  3. In the `finally`, restore the directory's recorded mode first, then the file's.

  How it fails:
  - **POSIX:** the directory has no write bit, so the helper's `open` of the temporary file fails with `EACCES`.
  - **Windows:** `chmodSync` sets the read-only attribute. Renaming over a read-only `state.json` fails with `EPERM`; verified on Node 26.13.1 under Windows 11. The attribute on the directory does not stop the temporary file from being created, so the helper creates it and then removes it.

  In both cases `readState` still reads `state.json`, the failure comes from inside `writeFileDurable`, and the drill does not need the process id. There is one code path and no platform branch. On POSIX the test first fails with the message `this drill needs a non-root user: root ignores directory modes` when `process.getuid()` is 0. The POSIX run uses `-u node`, uid 1000.

  One assertion is added: after the two failed calls and before the restore, no entry of `<pad dir>` matches `/^state\.json\.tmp/`. Every expected value of the test stays as it is:
  - 503 `PADMGR_UNAVAILABLE`;
  - the direct call's 500 `{ error: 'INTERNAL', detail: {} }`;
  - `ACTIVE`;
  - the retry's 200.

  Rejected alternatives:
  - **`state.json` as a directory.** The engine reads state at the start of every request (`packages/link/src/engine.ts:87`), so the answer would be 500 `INVALID_STATE`, not `INTERNAL`.
  - **Reading the pid from the pad `lock` file.** It ties the drill to the process id.
- **E-am2, the helper's temporary file on failure.** Every failure removes `<path>.tmp-<pid>`, then rethrows the original error. An error from that removal is swallowed. This includes `open` failing with `EEXIST`. A file of that name at open time was left by a dead process with the same id: two live processes cannot share an id, and the helper is synchronous. Removing it lets the next write succeed. The lane's `durable.ts` already does this; nothing changes.
- **E-am3, leftovers in the pad directory.** The `FileStorage` constructor still runs after the pad lock is taken (`server.ts`, `acquireLock` before `new FileStorage`). It now removes every entry of the pad directory whose name matches `/^state\.json\.tmp(-[0-9]+)?$/`: the old name, and the helper's name for any process id. Each entry is removed with the existing `removeIfPresent`. `STATE_TMP` is kept for the old name. REQ-PAD-02 in `pad-manager.md` is amended to match. No other write site gains a startup clean-up: each of them reads only its target, never a temporary file.

  `packages/padmgr/test/storage.test.ts` returns to lane E for two changes:
  - the test at line 44 also asserts that no entry matches `/^state\.json\.tmp/`;
  - a new test writes a decoy `state.json.tmp-4242` with `tx.next = 99`, opens the storage, and asserts that `tx.next` is 5 and the decoy is gone.

  The tests at lines 53 to 56 and 227 to 230 are unchanged. **Mutant:** the pattern narrowed back to `state.json.tmp`, which the new test must fail.
- **Other references, by search.**
  - `packages/client/test/sequence.test.ts` (lines 28, 62 and 107) asserts that `seq.json.tmp` is absent. That is now true by construction. The file stays in lane A's row, unchanged; the helper's own "a failed rename leaves no temporary file" test carries the property.
  - Row `fs-storage.ts` in the earlier table at line 383 is the record of an earlier ruling and is left as it stands.
  - The `${path}.${pid}.tmp` in `packages/local/src/lock.ts` is the lock's own and is unaffected.

### Lane F: tests that do not yet catch what they cite (CANON-0024, -0042, -0043, -0037, -0023)

- **The lock race test (CANON-0024).** In `packages/local/test/lock-race.test.ts` and `lock-race-child.ts`, each holder does the following inside its critical section:
  - creates the marker file `inside` with flag `wx`;
  - asserts `holds()` at entry and again just before leaving;
  - removes the marker, then releases.
  
  A second holder inside at the same time fails on `EEXIST`. A variant makes every third holder exit without releasing, after removing its marker. Every hold must still complete, and no two holders may overlap. Must kill: `isProcessAlive` in `packages/local/src/lock.ts` returning `false` always, so that a live holder's lock is stolen. The marker assertion must fail on it.
- **Poly1305 vectors (CANON-0042).** `packages/link/test/poly1305.test.ts` gains 10 vectors whose final reduction carries out of bit 130. Lane F finds them by search with the libsodium oracle and records each as hex (key, message, tag). The test asserts both libsodium and `poly1305.ts` on each. Must kill both mutants:
  - M1, `pass < 4` changed to `pass < 1` (`poly1305.ts:86`);
  - M3, `+ c * 5` changed at `poly1305.ts:31` as CANON-0042 gives it.
- **The reject count (C-03, CANON-0037 item 1).** `packages/link/test/engine.test.ts`: three frames with bad tags, then one accepted frame; the direction's reject count is still 3. Must kill: the count reset to 0 on an accepted frame.
- **The header comment (CANON-0043, -0023).** It is `packages/link/src/poly1305.ts`'s only non-test change. It states the bound that holds: limb 1 at most 16,460 after a block is added, per CANON-0043. It gives the product and sum bounds recomputed from that, with the arithmetic shown for the reviewer. It also says that this describes the source, and that the compiled code is not constant-time (R-08 as amended by H).

### Lane G: one parse of the request target (CANON-0028, -0062)

REQ-WIT-03 is amended in `witness-flows.md` under a paragraph marked "D-SLC-19". In `packages/witness/src/node/server.ts`:
1. A request target that does not begin with `/`, or that begins with `//`, is answered 404 `NOT_FOUND` before any other check.
2. Otherwise the target is parsed once, as `new URL('http://127.0.0.1' + target)`. Its `pathname` is used for the content-type door, the lock check and routing, and the `Request` handed to the witness logic is built from that same `URL` object.

**Tests** in `packages/witness/test/node.test.ts`:

| Target | Condition | Answer |
|---|---|---|
| `*/v1/frames` | | 404 |
| `//v1/frames` | | 404 |
| `/v1/x/../frames` | wrong content type | 415 |
| `/v1/x/../frames` | `witness.lock` replaced | 503 `WITNESS_LOCKED` |

The test file also removes its temporary directories (CANON-0062, witness part).

**Mutant:** the door and the router given separate parses again. A row fails.

### Lane H1: documentation on `main`

As the plan's section 5 and section 7 give it, by `@architect`, with no code or test file touched:
- R-18 and R-19;
- the X-12, RD-02, AS-03 and AS-04 rewordings;
- the proxy sentence;
- the R-08 extension and REQ-LNK-01's reworded sentence;
- the claims of section 7 marked H.

OQ-SLC-27's three statements wait for the user's reading (decided 2026-12-11; see the D-SLC-19 status). H2, after lanes A to G are merged, writes:
- the ledger changes named in this ruling (C-11, C-12, C-17, R-07, R-12, L-17);
- the README's cost figures for authentication;
- the claims-to-tests rows of every new test;
- the "implemented at `<sha>`" notes.

### Lane J1: the POSIX run scripts (CANON-0065)

- **What is committed.** `tools/posix/run.sh`, `tools/posix/mutants.sh` and `tools/posix/mutate.mjs`, taken from the text recorded in `docs/verification/posix-run.log`.
- **How they are run.** The commit and the input directory are passed as arguments. The container image is named by digest, never by tag.
- **What they do not do.** The scripts never push and never touch a remote.
- **Test.** `@qa` runs them once against a lane commit and reports the log's first and last lines.

### File ownership: no file is in two lanes

| Lane | Files it may change (and only these) |
|---|---|
| A | `packages/link/src/messages.ts`, `packages/link/test/messages.test.ts`, `packages/witness/src/core/handler.ts`, `packages/witness/src/core/records.ts`, `packages/witness/test/core.test.ts`, `packages/client/src/flows.ts`, `packages/client/src/state.ts` (the `req` kind only), `packages/client/src/pad-port.ts`, `packages/client/src/cli.ts`, `packages/client/test/flows.test.ts`, `packages/client/test/cli.test.ts`, `packages/client/test/sequence.test.ts`, `tests/support/byzantine-witness.ts`, `tests/drills/auth-faults.test.ts`, `tests/drills/witness-lies.test.ts`, `tests/drills/one-process.test.ts`, `tests/drills/replay.test.ts` (the `n: 1` in REQ-DRL-05's `ATTEST_REQ` meta only, A-am1), `tests/drills/auth-freshness.test.ts` (new, REQ-DRL-15), `tests/drills/stale-answers.test.ts` (new, REQ-DRL-16), `tests/e2e/auth.test.ts`, `tests/e2e/slice.test.ts` |
| B | `tools/check-core.mjs`, `tools/check-core.test.mjs`, `tools/trap-primitives.mjs`, `tools/pad-boundary.test.mjs`, `tests/e2e/trap.test.ts` |
| C | `tools/build.mjs` (deleted), `package.json` (the `build` script only), `tests/e2e/gate.test.ts` |
| D | `packages/provision/src/sources/file.ts`, `packages/provision/test/provision.test.ts` |
| E (after A has merged) | `packages/local/src/durable.ts` (new), `packages/local/src/index.ts`, `core-manifest.json` (one entry), `packages/client/src/state.ts`, `packages/witness/src/node/files.ts`, `packages/padmgr/src/capability.ts`, `packages/padmgr/src/server.ts`, `packages/padmgr/src/fs-storage.ts`, `packages/local/test/durable.test.ts` (new), `tests/drills/pad-refusals.test.ts` (the `INTERNAL -> 503` test only, E-am1), `packages/padmgr/test/storage.test.ts` (E-am3 only) |
| F | `packages/local/test/lock-race.test.ts`, `packages/local/test/lock-race-child.ts`, `packages/link/test/poly1305.test.ts`, `packages/link/test/engine.test.ts`, `packages/link/src/poly1305.ts` (comment only) |
| G | `packages/witness/src/node/server.ts`, `packages/witness/test/node.test.ts` |
| H1, H2 | `README.md`, `docs/specs/*.md` outside the D-SLC-19 section and outside the REQ text this ruling wrote, `docs/artifacts/*.html`, `packages/witness/package.json` (`description` only) |
| J1 | `tools/posix/run.sh`, `tools/posix/mutants.sh`, `tools/posix/mutate.mjs` (new) |

This table differs from the plan's in three ways:
- `tests/e2e/witness-pad-cost.test.ts` leaves lane A, which does not need it.
- `tests/drills/one-process.test.ts` and `tests/e2e/slice.test.ts` join lane A, which changes their `auth-open` expectations.
- `packages/padmgr/test/storage.test.ts` and `packages/witness/test/files.test.ts` leave lane E, whose new helper test and source search cover the five sites. `storage.test.ts` came back for E-am3, and `tests/drills/pad-refusals.test.ts` joined for E-am1.

A lane that finds it needs a file outside its row stops and asks; it never edits another lane's file.

### Status: implemented (lane H2, 2026-12-11, read at `d3b6ae0`)

**Merged.** Lanes A, B, C, D, F, G and J1 were squash-merged in PR #4 as `6f2e03d`; a test-harness fix for the REQ-DRL-14 failure on Windows (lane K, not designed here: `tests/support/harness.ts` removes a lock only after it has seen its process exit) in PR #5 as `9179096`; lane E in PR #6 as `d3b6ae0`. The lane heads and the runs each pull request reports are in `README.md` section 9. The POSIX runs at PR #4's integration commit (761 of 761) and at lane E's head (768 of 768) are reported by their pull requests; no record of them is committed, and `docs/verification/posix-run.md` still names `1b53ab8`.

**Lanes H1 and H2** (branch `docs/lanes-h-claims`) wrote the ledger changes this ruling names (C-11, C-12, new C-17, R-07, R-12, L-17), the stated limits of the plan's section 5 (R-08 extended, R-18, R-19, X-12, RD-02, AS-03, AS-04, the proxy sentence), the claims of the plan's section 7, the README's authentication cost, and the claims-to-tests rows of the new tests. R-19's "why it remains" says what `main` has (the nested gate's `npm ci --ignore-scripts`), not the CI and `CONTRIBUTING.md` of the public tree. Not written here: CANON-0051 (the primary paper could not be read in this lane either; C-02's source note is unchanged), and the "by review" wording of CANON-0037, whose list of weak tests is in the scan report, not in this repository.

**The Windows full suite is not reliable under load; the POSIX run is the authoritative one.** Full `npm test` runs on Windows failed intermittently in tests that kill a real pad manager or witness node and take over its lock (ledger R-15, a reused process id as the best-supported cause, not a proven one) and in the nested gate under load (CANON-0078). Every failing file passed alone. Lane K did not remove these failures. The lane F variant of the lock-race test, whose deadline is 120 s, can also run out on a loaded machine. These failures are reported in PR #4 and PR #5 and stated in `README.md` sections 8 and 9. The user was told of them and decided on 2026-12-11 not to open a new question on them under D-SLC-14.

**Corrections to the text above, recorded rather than rewritten:**
- **E-am2.** "Two live processes cannot share an id" holds within one pid namespace only. Processes in different containers that share a directory can have the same id; the pid-based locks have the same limit, which the ledger now states under R-15. Within one namespace the reasoning stands.
- **Lane F's line references have moved.** In `packages/link/src/poly1305.ts` at `d3b6ae0`, `pass < 4` (M1) is line 109, and `+ c * 5` (M3) is line 54 (in `carryAll`) and line 102 (per block); the header comment is lines 1 to 31.
- **Lane D.** What was built, and its limits, are stated under REQ-PRV-03 in `pad-manager.md` (lane H2 paragraph): zeroing on every read, before any check; the lock is per resolved path name, so two concurrent runs under two names for one file are not refused and can yield the same bytes; a lock whose process id now belongs to a live process fails closed; the source is not checked to be a regular file, so a device that opens for reading and writing is used like a file; zeroing is an overwrite, not erasure (A-05).
- **Lane A.** A-04 now names `req` among the values a rolled-back or deleted `seq.json` hands out again, with the consequence for C-17. A-am3's list is seven commands, and `packages/client/test/cli.test.ts` checks exactly those seven.
- **Lane B.** What the trapped `fetch` hands on, `fetch:unparsable` for any other argument, `redirect: 'error'` checked by no tool, and the symbolically linked package directory skipped by the dependency and entry-point checks (refused by `CORE-FILE` instead) are stated under R-12.
- **Lane E.** On Windows the directory is never fsynced (accepted by REQ-PAD-02). A crash before the rename leaves `<file>.tmp-<pid>` at the four write sites other than the pad state, mode 0600 in private directories; only the pad state's are removed at startup (E-am3).
- **Lane G.** No test sends a request target with a backslash or a percent-encoded segment; `witness-flows.md` says so under REQ-WIT-03.
- **Lane C's mentions of the wrapper** (in this file, as D-SLC-19 cites them at `d3b6ae0`: lines 75, 108 and 237; and in the README) are updated.
- **OQ-SLC-27, decided by the user on 2026-12-11.** The characterisation of libsodium is kept and pinned to its dated measurement (2026-12-05, `libsodium-wrappers-sumo` 0.8.4, libsodium 1.0.22) in `link-layer.md`, this file and the README; the prior-art line of the README is kept as lane H worded it; the course-project link in the design-session transcript is now a plain description, with no file name or URL. (In this edition the transcript is replaced by `docs/session/design-rationale.md`, which describes the course project the same way.)
- **`tools/posix/run.sh`** checks the commit out detached, so its bundle must carry the commit under a branch, a tag or `HEAD` (for example `git bundle create chitpad.bundle HEAD`); a bundle whose only ref is a remote-tracking ref (`refs/remotes/*`) clones empty and the checkout fails. Its header says "a git bundle that contains the commit", which is true but does not name that condition. Adding it is an optional, comment-only follow-up for lane J1's file; `README.md` section 9 states it meanwhile.

**Order and the gate.** Lanes A, B, C, D, F, G, H1 and J1 may run at once, each on its own branch and worktree under `.worktrees/`, cut from `main`. E starts from `main` after A has merged. Full gate runs are serialised on the one development machine (plan section 6.2). Each lane passes `@reviewer` and `@security` before the user merges it. If a drill or test fails on the product, the lane stops and reports it to `@architect` for a ruling. Nobody edits the expected values to match.

### Files this decision obligates

| Path | Owning agent | What must change |
|---|---|---|
| `docs/specs/slice-plan.md` | `@architect` (this commit) | This decision; OQ-SLC-22 to -26 and -28 recorded as decided. |
| `docs/specs/witness-flows.md` | `@architect` (this commit) | REQ-WIT-02 table, value rules and round-trip scenario (13 types); REQ-WIT-03 note (lane G); REQ-WIT-05 rewritten; REQ-WIT-07 echo; REQ-WIT-09 `req`; new REQ-WIT-12; REQ-DRL-11 modes note; new REQ-DRL-15 and REQ-DRL-16; state on disk; the `auth-open` command row; traceability. |
| `docs/specs/assumptions-ledger.md` | `@architect` (this commit) | The D-SLC-19 paragraphs under REQ-LED-04, -05, -06 and -08. The ledger tables are not touched (H2). |
| `docs/specs/pad-manager.md` | `@architect` (this commit) | The D-SLC-19 paragraph under REQ-PRV-03. |
| `docs/specs/00_SPEC_INDEX.md` | `@architect` (this commit) | Status line, D-SLC count, REQ-WIT and REQ-DRL counts, OQ row. |
| The publication plan (development repository only) | `@architect` (this commit) | Section 11 records the user's answers; section 8.2 drops the mailbox; section 6.2 points to this ruling's ownership table. |
| Every file in the ownership table | the lane's owner | As this ruling gives it. |

## Traceability

| REQ | Gherkin scenario | Planned test file or E2E id |
| --- | ---------------- | --------------------------- |
| REQ-SLC-01 | No third-party runtime dependency anywhere | `tools/check-core.test.mjs` |
| REQ-SLC-01 | Tests run from source without a build | `@qa — tests/e2e/gate.test.ts` |
| REQ-SLC-02 | Package dependency direction | `tools/check-core.test.mjs` |
| REQ-SLC-03 | Gate passes on a clean clone | `@qa — tests/e2e/gate.test.ts` |
| REQ-SLC-03 | No unexplained skips | `@qa — tests/e2e/gate.test.ts` |
| REQ-SLC-03 | Built binaries start | `@qa — tests/e2e/gate.test.ts` |
| REQ-SLC-04 | Enroll, authenticate, sign, verify, dispute | `@qa — tests/e2e/slice.test.ts` |

## Verified facts

All runs: 2026-12-05, Windows 11, Node 26.13.1. "Scratch" means a directory outside the repository; "repository" means the working tree at commit `5dad1be` (`feature/b0-scaffold`).

| Fact the spec relies on | Source |
| ----------------------- | ------ |
| Node 26.13.1 runs a `.test.ts` file that imports `../src/xor.ts` with `node --test "test/*.test.ts"`, with no build step. | Scratch project; 1 test passed. |
| TypeScript 6.0.3 is the only TypeScript installed, and it accepts the flags the repository uses: `erasableSyntaxOnly`, `verbatimModuleSyntax`, `rewriteRelativeImportExtensions`, `module` and `moduleResolution` `NodeNext`, `strict`, `noUncheckedIndexedAccess`, `allowJs`, `checkJs`, `noEmit`. | Repository: `npm ls typescript` shows 6.0.3 throughout; `npm run typecheck` exits 0. |
| TypeScript 6.0.3 also emits with those flags: `tsc --noEmit` and `tsc` exit 0 on the scratch project, and the emitted test imports `../src/xor.js`. | Scratch project with `typescript@6.0.3`. |
| The `typescript` 7.0.2 package has no JavaScript compiler API: `require('typescript')` yields an object with 2 keys and no `createSourceFile`; its `exports` map offers only a version file and `./unstable/*` entry points. Version 6.0.3 exports `createSourceFile` and `forEachChild`. | Scratch project with `typescript@7.0.2`; repository for 6.0.3. (An earlier revision of this table recorded the flag check on 7.0.2; that version is not used.) |
| `typescript-eslint` 8.74.0 declares the peer range `typescript` `>=4.8.4 <6.1.0`. | Repository: `node_modules/typescript-eslint/package.json`. |
| `npm run build`, `npm run typecheck`, `npm run lint` and `npm test` each exit 0; `npm test` reports 83 tests, 83 passed. | Repository at `5dad1be`. |
| The built output runs: `node --test "dist/test/*.test.js"` passes. | Scratch project with `typescript@6.0.3`. |

## Security Requirements

The security requirements of the slice are the four specs' own. This document adds:

- The gate (REQ-SLC-03) includes the core-path rule. A commit that fails it is not reviewable.
- Nobody edits a test, the checker, the pinned exception list or a lint rule to make their own change pass. An exemption is a spec amendment by `@architect`.
- Pads, entropy files and data directories never enter git: the `.gitignore` excludes `*.pad`, `demo-data/`, `test-data/` and `.chitpad-data/`, and any other data root is kept outside the checkout.

## Pipeline Contract

- **Project shape**: monorepo with npm workspaces. Six packages, all libraries or command-line programs. None is a deploy target.
- **Deploy targets**: none. **No deployment of any kind is in scope for the slice.** No Cloudflare resource and no `wrangler` configuration; the only workflows are the CI of the public edition (D-SLC-18).
- **Cross-package dependencies**: `link` is consumed by the other five, and `local` by `padmgr`, `provision`, `witness` and `client`, as source through the workspace. No generated artifact crosses a package boundary.
- **End-to-end coverage**: `tests/e2e/` and `tests/drills/` under `npm test`. There is no browser interface. Each pad manager and witness node has a local `GET /health`, exercised by the tests.
- **Local verification gate** (stands in for the pipeline): `npm run build`, `npm run typecheck`, `npm run lint`, `npm test`, each exiting 0 at a named commit SHA (REQ-SLC-03).
- **Manual / human-gated verification**: two items, and one item the user has closed by decision (item 3). Every acceptance criterion in the four specs is gated by `npm run lint` or `npm test`; these two are what those commands cannot establish on this machine.
  1. **Windows access lists** (ledger A-03, REQ-PAD-10). **Owner:** the user. **Procedure:** for the data directory of every pad manager, witness node and client, run `icacls <directory>` and confirm that the only entries are the user's own account, `SYSTEM` and `Administrators`. **Evidence:** the command output, kept with the run notes. **Re-verify:** whenever a data directory is created or moved, and before any demonstration.
  2. **A POSIX run of the gate** (D-SLC-07 to D-SLC-10). Runs are recorded in `docs/verification/posix-run.md`; a record stands for the commit it names and for no other. **Owner:** `@qa`, in a Linux container the user has started, so that nothing is written outside the repository. A run in WSL keeps a clone in the user's Linux home directory; it is the user's to make, or `@qa`'s only if the user has said so. **Procedure:** from the commit under test, mount the repository read-only into a Linux container with Node 24 or later, clone it inside the container so that the work happens on the container's own file system, and run `npm ci`, `npm run build`, `npm run typecheck`, `npm run lint`, `npm test` in that clone. In WSL, clone onto the distribution's own ext4 file system, never under `/mnt/c`, where permission bits are not real. **Evidence, two files, a QA obligation in every part.** `docs/verification/posix-run.log`: the complete, unedited output of the five commands, and with it the `docker run` command and the image digest, or a note beside them that they were taken on the host. `docs/verification/posix-run.md`: the date of the run; the commit SHA; how it was run (image and digest, or distribution and kernel); `node --version`; the file system type of the working directory; the exit code of each command; the test tally (tests, passed, failed, skipped); the name of every skipped test and why it was skipped; for every POSIX-only test, the line number in the raw log at which it is shown to have run and passed; and the POSIX-only mutants. Those are the product checks that only POSIX can exercise, each removed in turn: the mode check on `endpoint.json` and its directory; the mode check on the capability files; the data-directory check of the pad manager; that of the witness node; that of the client; and the mode check on pad files. Each is made in a scratch copy inside the container, run with `node --test --test-timeout` so that no mutant hangs, and recorded with the name of the test that fails. **The method is in the log, not only in the summary** (D-SLC-10). Before it runs, every script the container runs (for example `run.sh` and `mutants.sh`) is printed into `posix-run.log` in full, between marker lines that name it. Each mutant's commands are echoed into the log as they run: the copy command, the edit (file, text replaced, replacement, and the number of matches, which must be 1), and the `node --test` command line with its time limit. `posix-run.md` cites the log line of each script's text and of each mutant's commands. **Checked before commit:** every line number the record cites shows, in the log, what the record says it shows, and every count in the record equals the number of items it lists. **Why the tally can be believed:** a POSIX-only test is declared skipped on other systems and never returns early as passed (QA plan, item 9), so "skipped 0" on POSIX says those tests ran. **Re-verify:** at the commit on which the slice is declared done, for which a record of an earlier commit does not stand in; and after any change to file modes, locks or the capability. The slice is declared done at the last commit of its last lane that `@reviewer` and `@security` have passed. That commit may differ from the record's run commit only in files under `docs/verification/` and `docs/specs/` (D-SLC-12, widening D-SLC-10): every path that `git diff --name-only <run commit> <done commit>` prints starts with `docs/verification/` or `docs/specs/`, or is `README.md` (D-SLC-17: no test, tool, lint rule or build step reads `README.md`). The record itself, and a ruling or supersession note written after the run, therefore need no new POSIX run. A change to any other file after the run does, a fix made in answer to review included, and so does a spec edit that obliges a change to any other file, once that change is made.
  3. **Closed by the user's decision: the clone drill's failure, on the lock fix** (D-SLC-11 to D-SLC-14, OQ-SLC-14, OQ-SLC-15). `tests/drills/clone.test.ts:43` failed with `link alice.w1.1 is not registered` after `cloneLink` restarted the genuine pad manager, about once in 650 runs on Windows. **The user decided on 2026-12-06 to close it on D-SLC-13's lock fix** (OQ-SLC-15); one more campaign and keeping it open were rejected. The cause is the most likely one, not proven: D-SLC-13's lock defect reproduces the failure (R3s) and the fix stops it, but the precondition was never seen in a real run (D-SLC-14). That is a residual risk the user accepted (ledger R-15). **By a separate decision** (OQ-SLC-16, 2026-12-06), the user accepted the eight-manager race's 4294967295 exit and run A2's two nested failures as residuals, each seen once and unexplained; investigating them first and blocking on them were rejected (D-SLC-14). **The capture stays:** D1 and D2 in `tests/support/harness.ts`, the startup line with its code, and the race test's message with `signalCode`, process id, stdout and stderr. **A recurrence of any of them** is reported at once with that evidence and taken to the user as a new open question (D-SLC-14, "What a recurrence triggers"); it is never called a flake or retried to green.
- **Done-conditions of the slice** (D-SLC-13, D-SLC-14). Met as of `578496c`, except three: **the port scan's limit at 40 s** in `packages/local/test/ports.test.ts` (D-SLC-14, a code commit by `@qa`), then **the container run** of item 2, then **the final `@reviewer` and `@security` passes**. The run is made at the lane's last commit that changes a file outside `docs/verification/` and `docs/specs/`, which is that test commit or a later one, never `578496c`; the slice is declared done at the commit those passes approve, which may differ from the run commit only under those two directories. **D-SLC-15's lane** (the `HELLO` fix, the new drills and the 507 row) changes files outside `docs/`, so the same three conditions apply to it again at its own last commits (D-SLC-15, "Done").
- **Secrets and environment variables**: none.
- **One-time setup**: `npm ci --ignore-scripts` (the gate's nested clone does the same, D-SLC-19 lane C).
- **CI** (public edition, D-SLC-18): `.github/workflows/gate.yml` runs `npm ci --ignore-scripts` and the same four scripts on every pull request into `main` and every push to `main`, on Linux with Node 26 and Node 24 and on Windows with Node 26; the two Linux jobs are to be the required checks of the repository's ruleset (until the ruleset requires them, no job is required), and the Windows job is never required (user decision, 2026-12-11). `.github/workflows/guard.yml` (`pull_request_target`, workflow file taken from the default branch) refuses fork pull requests that change the gate files or more than 3000 files. Its first run was on pull request #8 of the development repository (run 48863558596): all three gate jobs passed; the guard did not run there, because that repository's default branch has no `guard.yml`. Adding a deploy target is a spec amendment that fills in this section.

## Technical Constraints

- Node.js 24 or later. Developed and checked on Node 26.13.1, Windows 11. The recorded POSIX run is in `docs/verification/posix-run.md` (Pipeline Contract item 2). The Windows full suite is not reliable under load; the POSIX run is the authoritative one (D-SLC-19, status below).
- TypeScript 6.x. Version 7 is excluded until it ships a JavaScript compiler API and `typescript-eslint` supports it (D-SLC-02).
- The working copy may be CRLF on Windows; `.gitattributes` fixes line endings to LF so that tests reading source text behave the same everywhere.
- A full run starts up to twelve processes on loopback ports chosen by the operating system.
- Only `packages/link/src/` and `packages/witness/src/core/` are written to be portable to Cloudflare Workers. The pad manager, provisioning tool, witness adapter and client are Node programs.

## Open Questions / Assumptions

**No question is open.** The questions raised by D-SLC-18 (the public evaluation edition) blocked publication steps only, and nothing in the slice itself. The user decided OQ-SLC-22 (the owner), OQ-SLC-23 to OQ-SLC-26 and OQ-SLC-28 on 2026-12-10, OQ-SLC-27 on 2026-12-11, and OQ-SLC-17 (the licences, then the copyright holder), OQ-SLC-18 to OQ-SLC-21 and the name in OQ-SLC-22 on 2026-12-11 (all relayed by the orchestrator; where the user named no other choice, the user took the recommendation); each decision is in the row's Recommendation column, and the alternatives not chosen are not part of the plan.

| ID | Question | Options and consequences | Recommendation | Blocks |
| -- | -------- | ------------------------ | -------------- | ------ |
| OQ-SLC-17 | Under which licence is the code published, under which the prose and the two explainer pages, and who is the copyright holder (the user or an organisation)? | Listed with their consequences in the plan, "Community files" (permissive with a patent grant, permissive without one, reciprocal, or no licence with the terms stated in the README). | None: the choice is the user's. **Decided (user, 2026-12-11): Apache-2.0 for the code, CC BY 4.0 for the documents** ("I like your recommendation"). `LICENSE` and `LICENSE-DOCS.md` say which files fall under which. **Copyright holder decided (user, 2026-12-11): "Cyberfide"** (the recommended option); the line "Copyright (c) 2026 Cyberfide" is in `NOTICE` (Apache-2.0, section 4(d); `LICENSE` stays unedited), in `LICENSE-DOCS.md` with the CC BY 4.0 attribution, and in the README's licence section. | `LICENSE`, `NOTICE`, `LICENSE-DOCS.md`, the `license` field of seven manifests, `CONTRIBUTING.md` (lane I). |
| OQ-SLC-18 | Under which public name is the project published: `chitpad`, or another? | Keeping the name ties the edition to the npm names checked in OQ-SLC-26; a new name means a rename pass over README, specs and manifests before export. | Keep `chitpad` unless the user knows a reason not to. **Decided (user, 2026-12-11): as recommended**; the project keeps the name `chitpad`, and the repository is named apart from it (OQ-SLC-22). | The README title, the repository name (OQ-SLC-22), OQ-SLC-26. |
| OQ-SLC-19 | Which author name and e-mail address does the public history carry? | A GitHub no-reply address keeps the personal address out of the history; the address in a public commit cannot be changed afterwards. | A no-reply address, with "Keep my email addresses private" and "Block command line pushes that expose my email" switched on first. **Decided (user, 2026-12-11), not the recommendation: one fresh commit authored as "Cyberfide" with the address `issues@security.cyberfide.com`.** That address is only the author address recorded in the two export commits; it is not a channel for reports, which go through the forms `SECURITY.md` and `CODE_OF_CONDUCT.md` name. | The first public commit (plan, "New repository"). |
| OQ-SLC-20 | Do the session link in the commit messages and the two artifact links in the transcript open for anyone signed out? | Only the user may open them. If the session link shows content signed out, it is a High exposure to switch off before anything else. | Check in a private window, signed out, before any other publication step. **Decided (user, 2026-12-11): as recommended;** the check is the user's to make before the export. The transcript is not published (OQ-SLC-23) and the new history carries no trailer, so neither link is in this edition. | The export; OQ-SLC-23. |
| OQ-SLC-21 | Run the throwaway-repository test before the first push? | It shows, in the user's own organisation, what a public repository exposes and whether the organisation ruleset refuses the first push to `main` of a new repository. | Run it. **Decided (user, 2026-12-11): as recommended;** the test is the user's to run before the first push. | The push to the new repository. |
| OQ-SLC-22 | What is the new repository called, and does it live in the organisation or under a personal account? | The organisation ruleset `main-requires-pr` may refuse the first push of a new repository there (OQ-SLC-21 shows it). | **Owner decided (user, 2026-12-10): the same organisation, `cyberfide-science`, under a slightly different name.** **Name decided (user, 2026-12-11): `chitpad-reference`.** | The push to the new repository. |
| OQ-SLC-23 | Publish the design-session transcript edited, or a short design rationale in its place? | The transcript holds the user's verbatim prompts, background and millisecond timestamps, and two artifact links; about 58 places point at it. A rationale needs writing, an edited transcript needs a careful pass and a changed line 3. | **Decided (user, 2026-12-10): a design rationale in its place;** the transcript stays in this repository. | Lane I1 (rows 5, 8, 19 of D-SLC-18, the 58 references). |
| OQ-SLC-24 | How is witness authentication made fresh (CANON-0003)? | (a) The verifier registers each session with the witnesses (`AUTH_OPEN`) and a witness records an assertion only for a session it has seen opened, then consumes it on the first vouch: closes pre-assertion, costs one more frame per witness on the verifier's links. (b) The `HELLO` pattern only (an echoed request value): closes the replay of a withheld vouch, not the pre-assertion, which is then written as a stated limit. | **Decided (user, 2026-12-10): (a)**, designed in D-SLC-19 (the consumption is bound to the vouching run's request value, so the run's own retry is still answered). | Lane A. |
| OQ-SLC-25 | May the CI workflow run in this private repository (for pull requests into `edition/public`) before publication, or only in the new repository? | Running it here tests it before anything is public but is the first remote CI this repository has, with Actions minutes on a private repository. Running it only in the new repository means its first run happens after the push. | **Decided (user, 2026-12-10): yes, here first,** triggered by pull requests only; no agent dispatches or re-runs it. | Lane I2's validation; the ruleset of the new repository. |
| OQ-SLC-26 | Check, and possibly reserve, the npm names (`chitpad` and the `@chitpad` scope)? | Every manifest keeps `"private": true`, so nothing is ever installed from the registry by this repository; the exposure is a stranger publishing under the name. | **Decided (user, 2026-12-10): no check.** The edition is a research posting and the packages stay private. | Nothing. |
| OQ-SLC-27 | Do the statements about named third parties go out as written (CANON-0055)? | Three of them: a security characterisation of a named product, a prior-art sentence, and a source link naming student accounts. | **Decided (user, 2026-12-11):** (1) the characterisation of libsodium is kept, pinned to the dated measurement (2026-12-05, `libsodium-wrappers-sumo` 0.8.4, libsodium 1.0.22); (2) the prior-art sentence is kept as worded in lane H (a brief search, not a survey); (3) the course-project source link in the design-session transcript is reworded to a plain description, without the file name or URL. | Lane H. |
| OQ-SLC-28 | Which private channel receives vulnerability reports besides GitHub's form: a mailbox made for the purpose, or the form only? | The form exists only after the repository is public; a mailbox covers the minutes before and reporters without an account. | **Decided (user, 2026-12-10): GitHub's private advisory form only; no mailbox.** Closed. `SECURITY.md` says the form is the one private channel, and that it opens when the repository becomes public. | `SECURITY.md` (lane I1). |

The user decided OQ-SLC-01 to OQ-SLC-09 on 2026-12-05, accepting each recommended default; decided OQ-SLC-11 to OQ-SLC-13 on 2026-12-05 against the recommended default, so all three are built now; and decided OQ-SLC-14 to OQ-SLC-16 on 2026-12-06 (decisions relayed by the orchestrator). The alternatives named in the question column were not chosen and are not part of the design. The clone drill's investigation, which OQ-SLC-14 decided on, is closed by OQ-SLC-15 (Pipeline Contract item 3, D-SLC-14).

| ID | Question | Options | Decision (user, 2026-12-06) |
| -- | -------- | ------- | -------- |
| OQ-SLC-15 | D4's campaign at `33f2ec0` (2,000 runs, 0 failures) caught no failure, so D-SLC-12's D5(1) is not met: the lock defect reproduces the clone drill's failure and D-SLC-13's fix stops it, but the precondition was never seen in a real run. How is the item closed? | (a) Close on the fix: the most likely cause, not proven, accepted as a residual risk with the capture kept. (b) One more campaign. (c) Keep it open. | **Decided: (a), close on the fix.** Scope: the clone drill's failure only. (b) and (c) were rejected: no further campaign is run and the item is not carried as open. Recorded in D-SLC-14 (Decision 1), with what a recurrence triggers. |
| OQ-SLC-16 | Two other failures were each seen once and have no named cause: a loser of the eight-manager race (`tests/e2e/padmgr-lock.test.ts`) exited with 4294967295, its stderr empty; and run A2's nested gate failures, `tests/e2e/slice.test.ts:57` ("recorded 5", `4 !== 5`) and `tools/check-core.test.mjs` (72.9 s). How are they treated? | (a) Accept both as residual, with the capture in place. (b) Investigate them first. (c) Block the slice on them. | **Decided: (a), accept both as residual.** (b) and (c) were rejected. Recorded in D-SLC-14 (Decision 2), with what a recurrence triggers. |
| OQ-SLC-14 | The clone drill failed about once in 650 Windows runs (`tests/drills/clone.test.ts:43`, `link alice.w1.1 is not registered` after `cloneLink` restarted the genuine pad manager), and no cause has been named (D-SLC-11, Pipeline Contract item 3). QA plan item 10 says the slice is not declared done while it is open. How is it closed? | (a) Investigation continues: `@qa` runs the drill until the capture of `325763e` catches a failure, and the slice waits for a named cause. (b) The slice is declared done with this item recorded as open and unexplained, and the capture stays in place so that a later failure names its cause. No `@architect` recommendation: the cost of (a) is open-ended run time, and the cost of (b) is a known unexplained failure in a drill about clone detection. | **Decided: (a), keep investigating.** (b) was rejected: the slice is not declared done with the failure recorded as open. The investigation, with its closing condition and its bound on runs, is D-SLC-12. If the bound is reached without a cause, the user is asked again; the slice still waits. |

| ID | Question | Decision (user, 2026-12-05) | Implemented by |
| -- | -------- | --------------------------- | -------------- |
| OQ-SLC-11 | Should the slice give the pad manager's local API a caller capability? The recommended default was to state the gap and leave it for later. | **Decided: yes, build it now.** Designed as two secret values per start, drawn from a provisioned capability pad and read through an owner-only file. | D-SLC-06; REQ-PAD-10, REQ-PRV-05, REQ-DRL-09; ledger C-14, R-13. |
| OQ-SLC-12 | Should the slice add an authenticated stale notice, so that a clone cannot blind the alarm by jumping the counter? The recommended default was to state the limit and show it by a drill. | **Decided: yes, add it now.** | D-SLC-06; REQ-LNK-15, REQ-DRL-08; ledger C-06, C-15, R-03. |
| OQ-SLC-13 | Should the slice enforce one witness node and one client command per data directory? The recommended default was an operating rule. | **Decided: yes, enforce it**, with the lock code in a shared package. | D-SLC-06; REQ-WIT-11, REQ-SLC-02, REQ-DRL-10; ledger R-14. |

The nine decided earlier:

| ID | Question | Decision (user, 2026-12-05) | Implemented by |
| -- | -------- | --------------------------- | -------------- |
| OQ-SLC-01 | Which is worse: a signer being framed, or a signer escaping? With 5 witnesses and the requirement that everything works with one lying and one offline, a dispute must be upheld on 2 matching witnesses, and then 2 colluding witnesses can frame a signer. The alternative was 4 receipts to confirm and 3 to uphold. | **Decided: 3 to confirm, 2 to uphold.** | `Q_CONFIRM = 3`, `D_UPHOLD = 2`; D-WIT-01, REQ-WIT-01, REQ-WIT-07, REQ-WIT-08; ledger C-08 to C-10, C-12. |
| OQ-SLC-02 | Should documents be hidden on the wire in v1? Hiding costs one pad byte per document byte, per witness, in each direction. | **Decided: authenticate only.** Sealing is built and tested in the link layer and pad manager, and is not used by the flows. | REQ-WIT-02; REQ-LNK-04 and REQ-PAD-05 for the sealing that exists. |
| OQ-SLC-03 | Is a 16 MB limit on a signed document acceptable for v1? | **Decided: yes.** 16,000,000 bytes, bound 2^-83. | `MAX_AUTH_BYTES`, `MAX_DOC_BYTES`; REQ-LNK-03, REQ-WIT-02; ledger C-02, C-03. |
| OQ-SLC-04 | Will the demo use real entropy? | **Decided: build and test with the placeholder.** If a hardware source is bought, a dump of its output is fed in with `--source file:<dump file>`, with no spec change. (The file must be writable, since consumed bytes are zeroed; D-SLC-04.) | REQ-PRV-02, REQ-PRV-03; ledger A-01, R-01. |
| OQ-SLC-05 | Who may ask the witnesses in a dispute? | **Decided: the signer and the counterparty only.** Each gets its own verdict. | REQ-WIT-07, REQ-WIT-08; ledger R-06. |
| OQ-SLC-06 | If a signer's pad is later found to have been cloned, do acts already recorded on that link still stand? | **Decided: they stand.** The signer carries the risk of a stolen pad until it is reported. | REQ-WIT-08; ledger R-11. |
| OQ-SLC-07 | Is witnessed authentication without channel binding enough for the slice? | **Decided: yes.** The relay limit is accepted and recorded. | REQ-WIT-05; ledger R-07. |
| OQ-SLC-08 | May the tests depend on libsodium (development only, never imported by core) as an independent check on our Poly1305? | **Decided: yes.** | REQ-LNK-01, REQ-SLC-01. |
| OQ-SLC-09 | Zero runtime dependencies, which means no Hono and no Zod in the slice? | **Decided: yes.** | REQ-LED-03, REQ-SLC-01. |

OQ-SLC-10 is withdrawn and its number is not reused. It is superseded by D-SLC-01 below.

### Decision D-SLC-01: the repository is private, permanently (superseded for this edition by D-SLC-18)

**Decision (user, 2026-12-05, relayed by the orchestrator): this repository will never be made public, and nothing in it is published.**

**Superseded for the public evaluation edition by D-SLC-18 (user, 2026-12-10).** D-SLC-01 still governs the private development repository, which is never made public; the bullets below describe that repository.

- The plan ends at review and security audit (step B5). There is no release step after it.
- The specs, the ledger, the code, the session transcript and the artifact pages are for the user's own use.
- No requirement, test, script or document in the slice prepares material for anyone outside the repository.
- This also settles what was OQ-SLC-10: `docs/session/` and `docs/artifacts/` stay where they are, as private background.

**Assumptions made without asking** (say so if any is wrong):

| ID | Assumption | What changes if it is wrong |
| -- | ---------- | --------------------------- |
| AS-SLC-01 | Party ids (`alice`, `w1`) are operator-chosen labels. No identity proofing in software. | REQ-WIT-04. |
| AS-SLC-02 | Demo pads are 32,768 slices per half (1 MiB per half, about 2 MiB per copy, ten pads). | `--slices` in the demo only. |
| AS-SLC-03 | `SUSPECT_CLONE` and `LOCKED` are terminal. There is no operator override; recovery is a new pad. | REQ-LNK-09, REQ-LNK-10. |
| AS-SLC-04 | Device ranges, hardware tokens, top-ups and the "reserve" of last slices are out of the slice. One pad directory per link per party. | Nothing in the slice. |
| AS-SLC-05 | Five witnesses run as local processes under one operator, which is not independence. | Ledger A-06 says so. |
| AS-SLC-06 | Witness records, including documents, are kept in clear and indefinitely. | REQ-WIT-03's record store. |
| AS-SLC-07 | The public tree's text lives on a branch `edition/public` of this repository, cut from `main` after the plan's fix lanes merge and never merged back; `main` keeps D-SLC-01's premise (D-SLC-18). | If the user prefers one tree, the 19 lines change on `main` too, against D-SLC-18 item 4, which then needs a new decision. |
| AS-SLC-08 | The verification record of the edition is a container run at the new repository's first commit, committed there as its second commit (the record cannot live in the commit it names). | If the user wants the record inside the reviewed snapshot, it is made at the `edition/public` commit and names a commit that the public history does not contain. |
