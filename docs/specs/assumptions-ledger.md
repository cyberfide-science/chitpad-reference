# Feature: Assumptions Ledger, Threat Model and Core-Path Rule
**ID:** FEAT-LED-01
**Status:** Spec Ready (amended through D-SLC-19: lanes A to G, and the documentation lane H; no question open for this spec, see `slice-plan.md`)
**Created:** 2026-12-05

## Overview

Chitpad's one promise is that nothing in the security path depends on a computation being hard. This document is the place where that promise is made checkable. It lists every assumption the slice takes as given, every security claim with a numeric bound, everything the slice does not claim, and a tag on every component saying what it rests on. It also specifies the automated rule that keeps hashes, pseudo-random generators and public-key code out of the core path.

This file is normative and is itself parsed by the gate (REQ-LED-01). The tables between `<!-- ledger:... -->` markers are machine-read; keep their column order.

**Read this first: the v1 demo does not meet assumption A-01.** Pads in the demo come from the operating system's random generator, which is a short seed stretched by computation. The code path contains no computational primitive, but the pads do. Every bound below is void for a pad whose entropy class is `PLACEHOLDER_COMPUTATIONAL`. The bounds become true only when pads come from a physical noise source.

## Threat model

**Adversary capabilities (in scope):**

- Unlimited computation. This subsumes P = NP and any quantum computer.
- Full control of the network between every pair of processes: read, drop, delay, reorder, duplicate, inject.
- Corruption of at most `F = 1` of the 5 witnesses. A corrupt witness is Byzantine: it may lie, stay silent, or answer different parties differently.
- Corruption of either person (signer or counterparty). A corrupt person may collude with the corrupt witness.
- Possession of a copy of an honest party's pad (a clone). The only claim then is detection of active use, under the condition stated in C-06.
- A web page open in a browser on an honest party's machine: cross-site requests to loopback ports, and DNS rebinding. Refused at the door (REQ-PAD-08).
- Another local user on the same machine, or any local process that cannot read the party's files. It can connect to loopback ports, and can take a port that a pad manager has left. Refused by the caller capability (REQ-PAD-10).

**Out of scope for v1 (no claim is made):**

- Compromise of an honest party's host, operating system or process memory, or of the party's own user account. A process running as that user can read its pads and its API capability (R-13).
- Side channels other than tag comparison (timing of arithmetic, power, electromagnetic, memory remanence).
- Denial of service. The network adversary can always block traffic.
- Traffic analysis. Party ids, link ids, counters, frame types, lengths and timing are visible.
- Witness independence. The demo runs five witness processes on one machine under one operator.

## Rests-on tags

| Tag | Meaning |
|---|---|
| `THEOREM` | Holds against an unbounded adversary, given the listed assumptions. A proof about probability. |
| `THRESHOLD` | Holds while the number of corrupt witnesses stays at or below the stated number. |
| `CUSTODY` | Holds while a physical object or storage medium stays out of the adversary's reach and behaves as stated. |
| `COMPUTATIONAL` | Holds only against a bounded adversary. Banned from the core path except for listed exceptions. |
| `NONE` | Carries no security claim. Plumbing, labels or hygiene. |

## Assumptions

Assumptions are taken as given. They have no bound. A claim is only as good as the assumptions in its "Depends on" column.

<!-- ledger:assumptions:start -->
| ID | Assumption | Tag | Status in the v1 demo |
|---|---|---|---|
| A-01 | Pad bytes are uniformly random and independent of everything the adversary has observed. | CUSTODY | **NOT MET.** Placeholder source is the OS generator (`COMPUTATIONAL`). Met only with a physical noise source. |
| A-02 | Exactly two copies of each pad exist. No backup, sync, snapshot or third copy, at provisioning or later. | CUSTODY | Operator discipline. Not enforced by code. |
| A-03 | An honest party's files and process memory are private to that party's user account: no other user, and no process outside that account, reads its pad storage, its capability file or its memory. | CUSTODY | Enforced by file modes on POSIX (REQ-PAD-09). On Windows it rests on the access list of the data directory, which the operator checks by hand (Pipeline Contract in `slice-plan.md`). A process running as the same user is inside the boundary and can read everything (R-13). |
| A-04 | Storage honours `fsync`, and state is never rolled back (no restore from backup, no VM snapshot revert). | CUSTODY | Met on local disks. A rollback of pad state is equivalent to a clone and is caught by C-06 or REQ-LNK-11, not prevented. **A rollback or deletion of the client's own files is not caught** (D-SLC-17): an older or missing `seq.json` hands out `hello`, `req`, act and session values again, which reopens C-16's window; a reused `req` value lets an answer kept back for it be counted again, which reopens C-17's window in the same way (D-SLC-19); an older `sessions.json` reopens a closed session. |
| A-05 | Bytes overwritten with zeros are unrecoverable. | CUSTODY | **Not met on flash** (SD, USB sticks, SSD), copy-on-write or journaled file systems. There, a used slice counts as erased only when the medium is physically destroyed. |
| A-06 | At most `F = 1` of the 5 witnesses is corrupt. | THRESHOLD | **NOT MET.** Five local processes, one operator. Demo only. |
| A-07 | Node.js, the OS and the hardware execute the code as written. | NONE | Implementation trust. No bound. |
| A-08 | Each enrollment ceremony takes place between the right two parties, in person, unobserved. Party ids are operator-chosen labels; no identity proofing happens in software. | CUSTODY | Simulated on one machine. |
<!-- ledger:assumptions:end -->

## Claims

Every claim has a numeric bound. Every claim row must carry a Bound cell that contains a figure (machine-checked, REQ-LED-01); whether the figure is right is for review. "Bound" is the adversary's success probability, or an exact count where the property is deterministic. Notation: `L` is the number of authenticated bytes in a frame (header plus body); `eps(L) = 8 * ceil(L/16) / 2^106`.

<!-- ledger:claims:start -->
| ID | Claim | Bound | Rests on | Depends on |
|---|---|---|---|---|
| C-01 | Secrecy of a sealed body. The adversary learns nothing about body content. Body length, frame type, link id, counter and timing are not hidden. | 0 bits of information about content (perfect secrecy) | THEOREM (Shannon 1949, one-time pad) | A-01, A-02, A-03, C-04 |
| C-02 | Forgery of one frame. One attempt to get a frame the sender did not produce accepted. | `eps(L)` per attempt; at most 2^-83 at the cap `L = 2^24` bytes; at most 2^-97 for `L <= 1024` | THEOREM (Bernstein 2005, Theorem 3.3; one-time Poly1305) | A-01, C-04 |
| C-03 | Forgery over the life of one link direction. Any forged frame ever accepted. | at most 2^20 * 2^-83 = 2^-63 per direction; below 2^-58 for all 20 directions in the slice together | THEOREM plus the reject limit (REQ-LNK-10) | A-01, C-04 |
| C-04 | No slice keys more than one frame, across a crash at any point. | 0 reused slices (deterministic) | CUSTODY (counter persisted before use, REQ-LNK-06; one pad manager per pad directory, REQ-PAD-04) | A-04 |
| C-05 | A replayed, duplicated or overtaken frame is never accepted. A frame whose counter is below the receive counter (a replay, a duplicate, or a frame overtaken by a later one) is never accepted; a frame that is only delayed stays acceptable until a later frame on that half is accepted. | 0 accepted (deterministic) | CUSTODY (monotonic counter, REQ-LNK-08) | A-04 |
| C-06 | Active use of a cloned pad is detected at the genuine holder's next exchange, in one of two ways. If the peer accepts the holder's frame, the peer's chain check raises the alarm (REQ-LNK-09), provided the two frames at the contested counter have different tags. If the holder's frame is stale because the clone took its counter, the peer's stale notice lets the holder raise the alarm itself (REQ-LNK-15). Conditions: the holder's frame reaches the peer, the answer reaches the holder, and for the second way the peer has a slice left in its send half. False alarm: an honest link is flagged. | False alarm at most 2^-63 per direction. Detection probability 1 under the stated conditions. | THEOREM (C-03) plus CUSTODY (REQ-LNK-09, REQ-LNK-15) | A-04, honest peer |
| C-07 | Refusing an all-zero slice never rejects a genuine slice. | 2^-256 per slice | THEOREM (uniform pad) | A-01 |
| C-08 | Forged confirmation. An honest counterparty reaches `CONFIRMED` for an act the signer never sent. | Needs 3 colluding witnesses. With 2 or fewer: below 2^-58. | THRESHOLD (3 of 5) plus C-03 | A-06, A-01 |
| C-09 | Framing. A dispute returns `UPHELD` for a document an honest signer never assented to. | Needs 2 colluding witnesses. With 1 or fewer: below 2^-58. | THRESHOLD (2 of 5) plus C-03 | A-06, A-01 |
| C-10 | Repudiation. A counterparty holds `CONFIRMED` with `k` receipts; a later dispute does not return `UPHELD`. | Needs `k - 1` of the `k` issuing witnesses corrupt (2 when `k = 3`). With fewer, the result is `UPHELD` once 2 honest issuers answer, and never `REFUTED`. | THRESHOLD | A-06 |
| C-11 | False authentication. A verifier reaches `AUTHENTICATED` for a session the prover did not assert after the verifier's `auth-open` run for it began, or on vouches built for another run of `auth-check` (D-SLC-19). | Needs 3 colluding witnesses. With 2 or fewer: below 2^-58. | THRESHOLD (3 of 5) plus C-03 | A-06, A-01 |
| C-12 | Liveness. With an honest signer, 1 corrupt witness and 1 unreachable witness, signing reaches `CONFIRMED` and dispute returns `UPHELD`. With an honest prover and the same faults, `auth-assert` exits 0 and `auth-check` reaches `AUTHENTICATED` (D-SLC-15). `auth-open` exits 0 under the same faults (D-SLC-19). | 3 honest reachable witnesses of 5 suffice (deterministic) | THRESHOLD | A-06 |
| C-13 | Combining entropy sources. The XOR of the sources is uniform if at least one source is uniform and independent of the others. | Statistical distance 0 from uniform | THEOREM (XOR lemma) | at least one source meeting A-01 |
| C-14 | Local caller capability. A process that cannot read the pad manager's endpoint file gets a request accepted by the pad manager, or gets a forged pad manager answer accepted by a caller. | 2^-128 per request and 2^-128 per answer (16-byte tokens, new at every start, compared without an early exit (R-08)) | THEOREM (uniform token) plus CUSTODY (REQ-PAD-10) | A-01 for the capability pad, A-03 |
| C-15 | Stale frames, which are not authenticated, can make a receiver spend only a bounded number of slices on notices: at most 2n + 2 notices per half, one slice each. A crash while a notice is being built wastes that slice, as a crash in any send does (C-04). | At most 2 * n + 2 slices per half, n being the non-notice frames that half has accepted (deterministic) | CUSTODY (REQ-LNK-15) | A-04 |
| C-16 | Direct link authentication (`HELLO`, REQ-WIT-04). A client that accepts a `HELLO_ACK` carrying this run's `n` knows the answer was built by a holder of the peer's copy of the pad and, if that holder follows the protocol, after this run's `HELLO` was built. A holder that does not (a corrupt witness or a clone) can build an answer for the next `n` in advance, since `n` is the last value plus one; that gains it only a false "enrolled" (D-SLC-17). Every run of `enroll-confirm` takes a new `n` from a durable sequence and accepts only its echo (D-SLC-15, G1; fixed at `05d9674`); the first value is 2, never the 1 that every earlier client sent (D-SLC-17). **This holds only while `seq.json` is never rolled back or deleted** (A-04): a restored or deleted `seq.json` hands out values again, and an answer withheld for such a value is accepted by a run that reuses it, if no frame from that witness has been accepted since. Nothing detects that. The responder's side is not claimed: in the slice a witness never challenges a person. "Holder" includes a clone (R-02, C-06). | at most 2^-62 per link that an accepted `HELLO_ACK` was not built by a holder of the peer's copy (C-03 for each of the link's two directions) | THEOREM (C-03) plus CUSTODY (monotonic counters, C-04, C-05) | A-01, A-03, A-04, C-04 |
| C-17 | Fresh answers. Every witness answer counted by `auth-assert`, `auth-check`, `verify` or `dispute` carries this run's `n`, taken from a durable sequence and never reused. If its builder follows the protocol, it was built after this run's request (REQ-WIT-12). As for C-16, a holder that does not follow it can build an answer for the next `n` in advance; that gains it nothing a corrupt witness does not already have. This holds only while `seq.json` is never rolled back or deleted (A-04). (D-SLC-19.) | at most 2^-62 per link that a counted answer was not built by a holder of the witness's copy (C-03) | THEOREM (C-03) plus CUSTODY (C-04, C-05) | A-01, A-03, A-04, C-04 |
<!-- ledger:claims:end -->

Sources for C-02: D. J. Bernstein, "The Poly1305-AES message-authentication code", FSE 2005, Theorem 3.3, as restated in the Wikipedia article "Poly1305" (fetched 2026-12-05). RFC 8439 section 4 states the looser `n / 2^102` for a `16n`-byte message. The primary PDF was downloaded but could not be text-extracted in the authoring session, so the theorem statement was read through the secondary source. See `link-layer.md`, "Decision D-LNK-01".

## Non-claims and residual risks

These are stated so nobody mistakes them for claims. None has a bound.

<!-- ledger:residuals:start -->
| ID | Residual | Why it remains |
|---|---|---|
| R-01 | Placeholder entropy voids every bound. | A-01 is not met in the demo. Labelled at every surface (REQ-PRV-02). |
| R-02 | A clone that only reads is never detected. | Reading leaves no trace. Only custody (A-03) prevents it. |
| R-03 | A clone's first frame is accepted. The alarm comes at the genuine holder's next exchange (C-06), not before. It does not come if the adversary also controls the channel and withholds the holder's frame or the peer's answer; nor if the peer's send half has no slice left for a notice. When the clone has used the last slice of the half, the holder stops but its alarm cannot be delivered, so the peer does not. | The peer cannot tell two holders of the same slice apart, so detection needs the genuine holder to speak and to be answered. Shown by REQ-DRL-04 and REQ-DRL-08. |
| R-04 | A clone that predicts the genuine sender's next frame byte for byte can craft a frame with the same tag and evade C-06 for that frame. | The clone holds the key. It needs exact knowledge of a future message. |
| R-05 | Tags are symmetric. One witness can fabricate "the signer assented" in its own records, and a counterparty can fabricate receipts addressed to itself. A receipt convinces only its recipient. | Only a quorum of live, authenticated witness answers counts as evidence. |
| R-06 | A dispute verdict is the querying party's own view. A corrupt witness may answer two queriers differently. | A third-party adjudicator would need its own links with the witnesses. Not in the slice. |
| R-07 | Authentication through witnesses is not bound to a channel. It proves the prover asserted the session, not that later traffic comes from the prover. A relay attack is possible. The session is fresh (C-11 as amended by D-SLC-19); the channel binding is still missing. | Needs a shared key between the two people (relay introductions, after the slice). |
| R-08 | JavaScript gives no constant-time guarantee. The spec removes secret-dependent branches and `BigInt`, but a JIT may still leak timing. The source has no secret-dependent branch or index, but the machine code is the engine's: V8 was reported (review of 2026-12-08) to compile a carry in `poly1305.ts` into a guarded 32-bit multiply that deoptimises once, on the first carry of 2^31 or more, a one-off slowdown that depends on key and message. It was not shown observable across the HTTP API. | "Hardened core later", per the session. |
| R-09 | Memory cannot be reliably zeroized in JavaScript. | Garbage collector may copy buffers. Best effort only (REQ-PAD-07). |
| R-10 | Witnesses see and store every document in clear. | By design in v1. |
| R-11 | A signer's act recorded on a link later found forked still counts as recorded. The signer carries the custody risk until the clone is reported. | The alternative lets a signer repudiate by cloning their own pad. Decided by the user (OQ-SLC-06): such acts stand. |
| R-12 | The core-path rule cannot detect a hand-written hash or generator inside a core file, nor one that reads the operating system's generator as a file, nor a computed property access that reaches `Function` through an object's constructor, nor a way of getting fresh random values out of Node that is not on the lists of REQ-LED-05 and REQ-LED-08. Nor can it see where a computed property access leads: `fs[k].prototype[c]` names nothing it bans. Against such a route the control is the trap of REQ-LED-08. It closes three routes from a replaced function to an untrapped one: `prototype.constructor`, the reported prototype, and own function-valued properties (D-SLC-10). It closes two more (D-SLC-12). One is any part of Node that looks inside a Proxy, such as `util.inspect`, `console.log` or `console.dir`: a replacement is an ordinary function, not a Proxy of its original, so there is nothing to look inside. The other is a property of an original's `prototype` object that is itself a replaced original, such as `Certificate.prototype.verifySpkac`. The checker also narrows `node:util` to `parseArgs` (REQ-LED-04). That is defence in depth, since `console` reaches `inspect` with no import. Two things are not shown closed. One is a route that starts from an object that is not a function, such as an instance made before the trap or by Node itself, or a method on an original's `prototype` object that is not itself a replaced original (`Hash.prototype.update`), which needs such an instance. The other is any route not yet found. Two named cases of these are known and accepted (D-SLC-11). `crypto.subtle.constructor.supports` is reached from the instance `crypto.subtle` and stays untrapped; it returns a boolean and yields no hash, random value or key. A static function inherited from the parent of an original class is not shown closed: rule 3 of REQ-LED-08 replaces a replacement's own function-valued properties, not inherited ones, and rule 2 only hides the parent from the replacement, not from other routes. Clock readings (`Date`, `performance.now`, `performance.timeOrigin`, `Temporal.Now`), process ids and ports chosen by the operating system can be used as weak entropy; they are neither trapped nor banned, because core code uses clocks legitimately, and are left to review (D-SLC-09). Two routes are closed by D-SLC-19 (lane B): the trap refuses `fetch` to any scheme other than `http:`, and replaces the `CompressionStream` and `DecompressionStream` constructors, whose names the checker also bans. What stays open there: a redirect from an `http:` target is followed inside Node's `fetch`, after the trap's check. Both core `fetch` calls (`packages/client/src/pad-port.ts`, `packages/local/src/call.ts`) set `redirect: 'error'`, but no tool checks that option, so a third `fetch` without it is not detected by any tool. The trapped `fetch` hands on the string it checked (a `URL` as its `href`), or for a `Request` the original object. A first argument that is neither a string, a `URL` nor a `Request`, and a string that does not parse as an absolute URL, is recorded as `fetch:unparsable` and refused, even where Node's own `fetch` would accept it (an object with a `toString`). The checker's dependency and entry-point checks skip any entry under `packages/` that is not a real directory, so they do not follow a symbolically linked package directory; such a link is refused by `CORE-FILE` (REQ-LED-02) instead, so `lint:core` still fails. | Static analysis sees imports and names, not intent. Those lists were built by audit, entry by entry (the last three were found in the second security audit); nothing proves them complete. Covered by the manifest (REQ-LED-02) and review, and at run time by the trapped run of REQ-LED-08, which disables code generation from strings. Outside that run nothing disables it. |
| R-13 | The pad manager's local API is a signing oracle for whoever holds its capability: every process running as the owner, and on Windows anyone whom the data directory's access list lets read `endpoint.json`. | The capability is a file (REQ-PAD-10). No chitpad program sets or checks a Windows access list. A process of the same user can read the pad files anyway. |
| R-14 | One process per data directory is enforced by lock files only (REQ-PAD-04, REQ-WIT-11), with the limits of R-15. `chitpad-witness enroll` runs beside a serving node by design. | Lock files are the one portable tool Node offers. |
| R-15 | A lock is judged by whether its process id is alive. A reused process id makes a dead lock look held. So does a manager killed without warning whose process id the operating system hands to another process before the manager is started again. Its `padmgr.lock` then keeps the new manager from starting, and the `lock` of each of its pad directories makes the restarted manager log `link unavailable at startup (PAD_LOCKED)` and serve that link no more until an operator, having checked that no manager uses the directory, removes the lock. The manager does not guess that such a lock is stale, because it cannot tell a reused process id from a second manager (D-SLC-12). An operator who deletes a live manager's lock by hand defeats it until that manager's next request. A crash in the middle of a takeover leaves `lock.takeover` behind, which blocks every later takeover until an operator removes it; the failure names the file. On Windows a lock file that another process is removing, or has open without sharing, cannot be read, created, renamed over or deleted for a moment (`EPERM`, `EACCES`, `EBUSY`). The procedure retries such a sharing error for at most 12 attempts, about 1 s, judging the lock afresh each time (D-SLC-13). A process that keeps a lock file open without sharing for longer than that, such as a scanner, makes the lock fail closed: a start or a command fails as held (exit code 3, `PAD_LOCKED` or `CLIENT_BUSY`, with the code named where the program reports one), and a running manager or witness node that cannot read its own lock stops serving that link, or stops serving, until it is restarted. A rare Windows failure of the clone drill (a restarted manager that did not take back a link, about once in 650 runs before D-SLC-13) is put down to such a sharing error as the most likely cause, not a proven one: the precondition was never seen in a real run. The user accepted that residual and closed the item on the fix (D-SLC-14); the drill's capture stays, so a recurrence names its cause. A process id means something only inside one pid namespace. Processes in different containers that share a data directory or pad directory can see a live holder's id as dead, and take its lock over, or as another live process; so every process that shares a directory must run in one pid namespace. The same holds for the temporary name `<path>.tmp-<pid>` of the durable-write helper (D-SLC-19, lane E). On Windows the test harness stops processes with `SIGTERM`, which is `TerminateProcess`, so every restart is a stale-lock takeover. Under heavy load in full-suite runs, tests that kill a real pad manager and restart it (`packages/padmgr/test/cli.test.ts`, `tests/e2e/padmgr-restart.test.ts`) and REQ-DRL-14 failed with the lock reported held. This is put down to this residual as the best-supported cause, not a proven one (lane K, PR #5; the harness now removes a lock only after it has seen its process exit). | Node has no portable advisory file lock. The check before every operation (REQ-PAD-04) narrows the second case. The takeover file is not judged stale automatically, because that would bring back the race it exists to prevent. A sharing error is not treated as success or as stale, because the procedure cannot tell what is behind it; a longer bound would only make a refused start slower. |
| R-16 | The capability tokens (REQ-PAD-10) are held as JavaScript strings, which cannot be zeroed at all. The pad manager zeroes the capability slice it draws them from, but makes them into hex strings (`packages/padmgr/src/capability.ts`); every caller reads them from `endpoint.json` as strings (`packages/local/src/endpoint.ts`); and they travel as HTTP header values, which are strings in Node. Each copy stays in memory until the garbage collector frees it, and `endpoint.json` holds them as text while the pad manager runs. **Operational** (D-SLC-15). What a user can do: restart the pad manager, which draws new tokens and makes every old copy worthless (C-14, new at every start); keep every other account out of the data directory and process memory (A-03). R-09 is the same limit for pad buffers. | Strings are immutable in JavaScript, and Node's HTTP API takes and gives header values as strings, so a token held as bytes would still be copied into strings on every request. A token becomes worthless once the pad manager is started again. A crash does not end its value: `endpoint.json` keeps naming the old tokens until the next start, and a caller does not check that the manager is alive (D-SLC-17). |
| R-17 | The operating system can copy the memory of any chitpad process to disk: to swap or the page file, to a hibernation image, or to a crash or core dump, including one an error-reporting service keeps or uploads. Pad bytes, decrypted bodies, documents and capability tokens can reach those files, outside every erasure the pad manager performs (REQ-PAD-03, REQ-PAD-07), and A-05 applies to the media they land on. **Operational** (D-SLC-15). What a user can do, none of it set or checked by any chitpad program: turn hibernation off; keep swap or the page file encrypted, or the whole disk; turn off crash and core dumps for the chitpad processes (on Linux and macOS, a core size limit of 0) and error reporting that collects them; and destroy the medium if it may hold such a file (A-05). This extends R-09 from the runtime to the operating system. | Node offers no portable way to lock memory against paging or to exclude a process from dumps. A-03 covers who may read a party's memory, not where the operating system copies it. |
| R-18 | Anyone who can deliver frames to a party, or to a witness node (whose `/v1/frames` takes frames from any local caller and needs no capability), can lock a receive direction for good without any key: 2^20 frames with wrong tags reach the reject limit of REQ-LNK-10, the direction goes to the terminal `LOCKED` state, and the only recovery is a new in-person enrollment (AS-SLC-03). | The cap is what bounds forgery (C-03): a limit that resets, cools down or allows unlimited attempts over a direction's life voids that bound. Denial of service is out of scope. The witness frame route is open by design, because every frame is authenticated by the link it names. |
| R-19 | The rule of zero runtime dependencies (REQ-LED-03) covers what the programs load, not what builds and checks them. TypeScript, ESLint, `typescript-eslint`, `@types/node` and `libsodium-wrappers-sumo`, with their locked dependency trees, run with the developer's rights on the developer's machine; a compromised one could change what the checker reports or what the build emits. | Development tools are not on the core path. The lockfile is committed and installed with `npm ci --ignore-scripts` locally, in the gate's nested clone (D-SLC-19, lane C) and in CI, and a change to it is read line by line (`CONTRIBUTING.md`). |
<!-- ledger:residuals:end -->

## Component ledger

Every core source file maps to exactly one row here through `core-manifest.json` (REQ-LED-02).

<!-- ledger:components:start -->
| ID | Component | Rests on | Claims and assumptions |
|---|---|---|---|
| L-01 | One-time-pad XOR | THEOREM | C-01 |
| L-02 | One-time Poly1305 | THEOREM | C-02, C-03 |
| L-03 | Constant-time tag comparison | NONE | Hygiene; R-08 |
| L-04 | Frame encoder and strict parser; protocol message codec and validation | NONE | Correctness only |
| L-05 | Link engine: counters, fork check, reject limit, zero-slice refusal | CUSTODY | C-03, C-04, C-05, C-06, C-07, C-16, C-17; A-04 |
| L-06 | Pad storage: state file, erasure, locks | CUSTODY | A-02, A-03, A-04, A-05 |
| L-07 | Pad manager process and local API | NONE | Architectural boundary. The API serves only callers that hold the capability (L-17, R-13). |
| L-08 | Provisioning: XOR combiner, two-copy writer | THEOREM | C-13; A-02 |
| L-09 | Entropy source `placeholder-os` | COMPUTATIONAL | R-01. The only exception in the core path. |
| L-10 | Entropy source `file` | CUSTODY | A-01 as asserted by the operator; not verifiable by code |
| L-11 | Witness logic: record, attest, vouch | THRESHOLD | C-08 to C-12; A-06 |
| L-12 | Witness node adapter: HTTP server, record store | NONE | Records are plain files (A-03, R-10) |
| L-13 | Client decision rules: confirm, dispute, authenticate | THRESHOLD | C-08 to C-12 |
| L-14 | Client CLI, configuration, persisted sequences | NONE | |
| L-15 | Transport: plain HTTP on loopback | NONE | Treated as a public channel. TLS is not used and would be `COMPUTATIONAL`. |
| L-16 | Constants and shared types | NONE | |
| L-17 | Host-local coordination: lock files, the capability pad and its start tokens, the endpoint file, the durable-write helper | CUSTODY | C-04, C-14; A-03, R-13, R-15, R-16 |
<!-- ledger:components:end -->

Outside the core path, and therefore allowed to use computational primitives: all tests, the test oracles (libsodium and a `BigInt` reference Poly1305), `tools/`, build tooling, Node.js itself.

## Requirements

### REQ-LED-01: The ledger is complete and machine-checked
**Type:** Security
**Priority:** Must

`tools/check-core.mjs` parses this file. It fails with rule id `LEDGER-BOUND` when a row between the `ledger:claims` markers has an empty "Bound", "Rests on" or "Depends on" cell, or a "Bound" cell containing no digit. It fails with `LEDGER-TAG` when a "Rests on" cell in the claims or components table contains none of the five tags.

**Acceptance Criteria:**
```gherkin
Scenario: Ledger at HEAD passes
  Given the repository at HEAD
  When "npm run lint:core" runs
  Then it exits 0

Scenario: Claim without a numeric bound is rejected
  Given a copy of the ledger in which the Bound cell of C-02 is replaced by "negligible"
  When the checker runs against that copy
  Then it exits non-zero and prints "LEDGER-BOUND" and "C-02"

Scenario: Component without a rests-on tag is rejected
  Given a copy of the ledger in which the Rests on cell of L-05 is empty
  When the checker runs against that copy
  Then it exits non-zero and prints "LEDGER-TAG" and "L-05"
```

### REQ-LED-02: Core path definition and manifest
**Type:** Security
**Priority:** Must

**The core path is every file matching `packages/*/src/**/*.ts`.** The built programs run the compiled form of those files, and the checker refuses package entry points outside them (D-SLC-19). Everything else is non-core: `packages/*/test/**`, `tests/**`, `tools/**`, and root configuration files.

`core-manifest.json` at the repository root lists every core file with the id of its component-ledger row. Shape (values illustrative except `core`, `builtins` and `exceptions`, which are normative for v1):

```json
{
  "format": "chitpad-core-manifest/1",
  "core": ["packages/*/src/**/*.ts"],
  "builtins": {
    "packages/link/src/": [],
    "packages/local/src/": ["node:fs", "node:path"],
    "packages/witness/src/core/": [],
    "packages/padmgr/src/": ["node:fs", "node:path", "node:http", "node:url", "node:util"],
    "packages/provision/src/": ["node:fs", "node:path", "node:url", "node:util"],
    "packages/witness/src/node/": ["node:fs", "node:path", "node:http", "node:url", "node:util"],
    "packages/client/src/": ["node:fs", "node:path", "node:url", "node:util"]
  },
  "files": {
    "packages/link/src/poly1305.ts": "L-02"
  },
  "exceptions": [
    {
      "path": "packages/provision/src/sources/placeholder-os.ts",
      "allow": ["node:crypto"],
      "ledger": "L-09",
      "importable_from": ["packages/provision/src/"],
      "reason": "Labelled placeholder entropy source (OS generator). Not part of any information-theoretic claim."
    }
  ]
}
```

The checker fails with `CORE-MANIFEST` when a core file is missing from `files`, when a `files` key names a file that does not exist, or when a ledger id is not a row of the component ledger. A new core file is therefore refused by the local gate and by CI unless it has a rests-on tag that a reviewer sees.

The manifest cannot redefine the core path. `format` must be exactly `chitpad-core-manifest/1` and `core` must be exactly the one-element array `["packages/*/src/**/*.ts"]`. Any other value, including a narrower glob, fails with `CORE-MANIFEST` (D-SLC-02).

Nothing else may sit in the core path. Every entry under `packages/*/src` must be a directory or a regular file whose name ends in `.ts`. A file with another extension (`.js`, `.mjs`, `.cjs`, `.json`, `.node`, `.wasm`, any other) or a symbolic link, to a file or a directory, fails with `CORE-FILE` (D-SLC-05). The checker would otherwise not read it, and Node would still load it.

The same holds one level up: every entry directly under `packages/` must be a real directory, the placeholder file `.gitkeep` excepted. A symbolic link there, or any other file, fails with `CORE-FILE` (D-SLC-07). A linked package directory would be skipped by the checker and followed by Node.

**Acceptance Criteria:**
```gherkin
Scenario: Unlisted core file is rejected
  Given a new file "packages/link/src/extra.ts" that is not in core-manifest.json
  When the checker runs
  Then it exits non-zero and prints "CORE-MANIFEST" and the file path

Scenario: Manifest entry with an unknown ledger id is rejected
  Given core-manifest.json maps "packages/link/src/poly1305.ts" to "L-99"
  When the checker runs
  Then it exits non-zero and prints "CORE-MANIFEST" and "L-99"

Scenario: Manifest that narrows the core glob is rejected
  Given core-manifest.json has core set to ["packages/link/src/**/*.ts"]
  When the checker runs
  Then it exits non-zero and prints "CORE-MANIFEST"

Scenario Outline: Anything that is not a regular .ts file is rejected
  Given <entry> exists under packages/link/src
  When the checker runs
  Then it exits non-zero and prints "CORE-FILE" and the path

  Examples:
    | entry                                                        |
    | a file helper.js                                             |
    | a file data.json                                             |
    | a symbolic link alias.ts (skipped where the platform refuses to create one) |

Scenario: A linked package directory is rejected
  Given packages/extra is a symbolic link to a directory that holds src/a.ts (skipped where the platform refuses to create one)
  When the checker runs
  Then it exits non-zero and prints "CORE-FILE" and "packages/extra"
```

### REQ-LED-03: Zero third-party runtime dependencies
**Type:** Security
**Priority:** Must

Every `packages/*/package.json` has no entry in `dependencies`, `optionalDependencies` or `peerDependencies` other than `@chitpad/*` workspace packages. Third-party packages appear only in `devDependencies`. Rule id `CORE-DEP`. A directory `packages/<name>` that has a `src` directory and no `package.json` fails with `CORE-DEP` as well (D-SLC-09): without that file nothing declares the package an ES module or lists what it depends on.

This is the primary control. A hash or generator hidden inside a dependency (including WebAssembly) cannot be seen by source analysis, so the core path has no dependency to hide one in.

**Acceptance Criteria:**
```gherkin
Scenario: A package without a package.json is rejected
  Given a directory "packages/extra/src" holding a core file, and no "packages/extra/package.json"
  When the checker runs
  Then it exits non-zero and prints "CORE-DEP" and "packages/extra"

Scenario: Runtime dependency is rejected
  Given "packages/link/package.json" declares dependencies { "tweetnacl": "1.0.3" }
  When the checker runs
  Then it exits non-zero and prints "CORE-DEP" and "tweetnacl"
```

### REQ-LED-04: Import allowlist
**Type:** Security
**Priority:** Must

The checker reads every import, re-export, dynamic `import()` and `require` in every core file from the syntax tree (TypeScript compiler API, which requires TypeScript 6.x; D-SLC-02), never by text search. A specifier passes only if it is one of:

1. A relative path that resolves to a core file **in the same package**.
2. A `@chitpad/<package>` workspace package that the importing package may depend on (REQ-SLC-02): its own package; `@chitpad/link` from any other package; `@chitpad/local` from `padmgr`, `provision` and `client`, and from `witness` outside its portable directory. The two portable directories import no workspace package but `@chitpad/link`, and `packages/link/src/` imports none (D-SLC-06).
3. A Node built-in, written with the `node:` prefix, listed under the longest matching prefix in `builtins`.

Everything else fails with `CORE-IMPORT`: any other package, a built-in without the `node:` prefix, a built-in not on the list (so `node:crypto`, `node:tls`, `node:https`, `node:child_process`, `node:worker_threads`, `node:vm` all fail), a specifier that is not a string literal, and any `require`. A relative import that leaves the core path (for example into `test/`) fails. So does a relative import into another package's `src`, and a `@chitpad/*` import against the dependency direction (for example `@chitpad/padmgr` from `packages/witness/src/`): packages reach each other only by package name and only in the allowed direction (D-SLC-02).

`node:process` is on no list. Core code uses the global `process`, under the member allowlist of REQ-LED-05, so it cannot be brought in under another name (D-SLC-05).

The allowlist is per directory. `packages/link/src/` and `packages/witness/src/core/` have an empty list, so even `node:fs` fails there (the last example below), while it passes in `packages/padmgr/src/`.

**`node:util` gives `parseArgs` and nothing else** (D-SLC-12). Where `node:util` is on the list, the only name a core file may take from it is `parseArgs`: every import or re-export of `node:util` must be a named import whose every imported name is `parseArgs` (a local alias, `import { parseArgs as p }`, is allowed). Everything else that names `node:util` fails with `CORE-IMPORT`: another named import, value or type-only (`inspect`, `types`, `InspectOptions`); a default or namespace import; a bare `import 'node:util'`; any re-export from it, `export *` included; a dynamic `import('node:util')`, which yields the whole module; and an `import('node:util')` type. The four command-line files (`packages/{padmgr,provision,client}/src/cli.ts`, `packages/witness/src/node/cli.ts`) are the only core files that import `node:util`, and each takes `parseArgs` alone (checked at `a7d45b0`). The rest of the module (`inspect`, `types`, `format`, `getCallSites` and so on) is of no use to the core and is the part that reads what a value really is. This is defence in depth, not the control against M-3 of D-SLC-12: `console.log` reaches the same `inspect` with no import. The control is rule 1 of REQ-LED-08. Adding a name is a spec amendment.

**Package entry points and subpaths (D-SLC-19, lane B, CANON-0004).** The checker also reads every `packages/<pkg>/package.json`. These fail with `CORE-DEP`:
- an `exports` target, at any depth of a conditions object, that is not `./src/<path>.ts` naming a file that the manifest's `files` map lists for that package;
- an `imports` field;
- a `main` field;
- a `bin` value that is not `./dist/<path>.js` with no `..` segment.

A `@chitpad/<package>/<subpath>` specifier fails with `CORE-IMPORT`: rule 2 above admits only the bare `@chitpad/<package>`. So no code outside `src/` can enter a product binary through an entry point the checker does not read.

```gherkin
Scenario Outline: An entry point outside the core path is rejected
  Given packages/link/package.json with <field>
  When the checker runs
  Then it exits non-zero and prints "CORE-DEP"

  Examples:
    | field                                              |
    | "exports": {"./x": "./vendor/x.js"}                |
    | "exports": {".": {"node": "./lib/index.js"}}       |
    | "imports": {"#x": "./src/index.ts"}                |
    | "main": "./src/index.ts"                           |
    | "bin": {"x": "./dist/../vendor/x.js"}              |

Scenario: A workspace subpath import is rejected
  Given a core file "packages/client/src/probe.ts" containing import { x } from '@chitpad/link/src/engine.ts'
  When the checker runs
  Then it exits non-zero and prints "CORE-IMPORT"
```

**Acceptance Criteria:**
```gherkin
Scenario Outline: Forbidden import is rejected
  Given a core file "packages/link/src/probe.ts" listed in the manifest containing <code>
  When the checker runs
  Then it exits non-zero and prints "CORE-IMPORT"

  Examples:
    | code                                             |
    | import { createHash } from 'node:crypto'         |
    | import crypto from 'crypto'                      |
    | const c = await import('node:crypto')            |
    | const c = await import('node:' + 'crypto')       |
    | const c = require('node:crypto')                 |
    | import sodium from 'libsodium-wrappers-sumo'     |
    | import https from 'node:https'                   |
    | import { helper } from '../test/helper.ts'       |
    | import fs from 'node:fs'                         |

Scenario: node:process cannot be imported
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing "import p from 'node:process'"
  When the checker runs
  Then it exits non-zero and prints "CORE-IMPORT"

Scenario Outline: Import across packages is rejected
  Given a core file <file> listed in the manifest containing <code>
  When the checker runs
  Then it exits non-zero and prints "CORE-IMPORT"

  Examples:
    | file                               | code                                      |
    | packages/client/src/probe.ts       | import { x } from '../../link/src/a.ts'    |
    | packages/witness/src/core/probe.ts | import { x } from '@chitpad/padmgr'       |
    | packages/client/src/probe.ts       | import { x } from '@chitpad/padmgr'       |
    | packages/witness/src/core/probe.ts | import { x } from '@chitpad/local'        |
    | packages/local/src/probe.ts        | import { x } from '@chitpad/padmgr'       |

Scenario: The shared package is importable where allowed
  Given core files "packages/client/src/probe.ts" and "packages/witness/src/node/probe.ts" listed in the manifest, each containing "import { acquireLock } from '@chitpad/local'"
  When the checker runs
  Then it exits 0

Scenario: Allowed built-in passes where listed
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing "import fs from 'node:fs'"
  When the checker runs
  Then it exits 0

Scenario Outline: node:util gives parseArgs and nothing else
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing <code>
  When the checker runs
  Then it exits non-zero and prints "CORE-IMPORT"

  Examples:
    | code                                                  |
    | import { inspect } from 'node:util'                   |
    | import { parseArgs, types } from 'node:util'          |
    | import util from 'node:util'                          |
    | import * as util from 'node:util'                     |
    | import 'node:util'                                    |
    | import type { InspectOptions } from 'node:util'       |
    | export { inspect } from 'node:util'                   |
    | export * from 'node:util'                             |
    | const u = await import('node:util')                   |
    | type T = import('node:util').InspectOptions           |

Scenario: parseArgs from node:util passes
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing "import { parseArgs } from 'node:util'; import { parseArgs as p } from 'node:util'; export const f = [parseArgs, p];"
  When the checker runs
  Then it exits 0
```

### REQ-LED-05: Banned globals and syntax
**Type:** Security
**Priority:** Must

In every core file the checker (or an equivalent ESLint rule working on the syntax tree) fails with `CORE-GLOBAL` on any reference, in value or type position, to these global names: `crypto`, `Crypto`, `SubtleCrypto`, `CryptoKey`, `WebAssembly`, `eval`, `require`, `BigInt`, `globalThis`, `global`, `self`, `window`, and also `FormData` and `WebSocket` (D-SLC-08: Node gives a `FormData` body a random multipart boundary, and a `WebSocket` handshake carries random bytes). `Function` is banned as a value only: constructing it, calling it, or referring to it in any other expression (so it cannot be aliased) fails with `CORE-GLOBAL`. `Function` written as a type annotation is allowed, because a type cannot execute anything (D-SLC-02). It also fails on any `bigint` literal.

**`Math` and `process` by allowlist (D-SLC-05).** The identifier `Math` may appear only as the object of a member access written with a literal name from this list: `abs`, `ceil`, `floor`, `max`, `min`, `round`, `trunc`. The identifier `process` may appear only as the object of a member access with a literal name from this list: `argv`, `exitCode`, `kill`, `once`, `pid`, `platform`, `stderr`, `stdout`. Every other occurrence of either identifier fails with `CORE-GLOBAL`: another member (`Math.random`, `process.binding`, `process.dlopen`, `process.getBuiltinModule`, `process.env`), an element access whose key is not one of the listed names as a string literal (`Math['ran' + 'dom']`), a bare reference, an assignment to a variable, use as an argument, or a destructuring (`const { random } = Math`). Adding a name to either list is a spec amendment.

A call of a listed `process` member, that is `process.once(...)` or `process.kill(...)`, must stand alone as a statement. Using its value in any way fails with `CORE-GLOBAL`: `process.once` returns `process` itself, and a computed key on that result would reach what the allowlist keeps out (D-SLC-07). `process.once` and `process.kill` may appear only as the function being called in such a statement, never as a value. The listener passed to `process.once` must be an arrow function written in place: not an identifier, not a member, not a `function` expression. Node calls a listener with `this` set to `process`. An arrow function has no `this` of its own, so nothing in it can reach `process` that way; any other kind of function could, and the checker cannot see what a function defined elsewhere does with `this` (D-SLC-08). The rule relies on core files being ES modules, where `this` is never the global object, so every core package must declare `"type": "module"` in its `package.json`, else `CORE-DEP`.

**Banned property names.** A member access, an element access with a string-literal key, or a destructuring pattern that names `constructor`, `getBuiltinModule`, `binding`, `dlopen`, `createObjectURL`, `formData`, `WebSocket`, `FormData`, or any name beginning with `mkdtemp`, fails with `CORE-GLOBAL`, on any object. `WebSocket` and `FormData` are banned as property names as well as globals because a built-in can export the same constructor: `node:http` exports `WebSocket` (D-SLC-09). The last three are ways to make Node hand out fresh random values: a UUID in an object URL, a `FormData` parsed out of a response, and the random tail of a temporary directory name (D-SLC-08). `constructor` is the route from any function to `Function`. A class's own `constructor` declaration is not a member access and is unaffected.

In the two portable directories (`packages/link/src/` and `packages/witness/src/core/`) it additionally fails on `Buffer`, `process`, `__dirname` and `__filename`.

Reasons: `crypto` and `WebAssembly` are the routes to hashes, generators and public-key code that need no import. `globalThis` and its aliases are banned outright so that no computed property access can reach them. `BigInt` is banned because its arithmetic is variable-time (R-08).

This rule is defence in depth behind REQ-LED-03 and REQ-LED-04. Its known gap is R-12. A list of names over source text cannot be completed: the first security audit found six ways round the previous version. So the rule uses allowlists where the language allows it, and the primary control against calling a primitive that Node provides is the run-time trap of REQ-LED-08, not this rule. A ban on every element access with a computed key was considered and not adopted (D-SLC-07): every array and byte index in the core is one, and without type information the checker cannot tell `bytes[i]` from `object[name]`. What a computed key can reach at run time is what REQ-LED-08 traps.

**Compression streams (D-SLC-19, lane B, CANON-0010).** `CompressionStream` and `DecompressionStream` join the banned globals and the banned property names above: a gzip stream computes a CRC-32 that no import is needed to reach. The run-time control for them, and for `fetch` to a scheme other than `http:`, is in REQ-LED-08.

**Acceptance Criteria:**
```gherkin
Scenario Outline: Banned global is rejected
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing <code>
  When the checker runs
  Then it exits non-zero and prints "CORE-GLOBAL"

  Examples:
    | code                                             |
    | crypto.getRandomValues(new Uint8Array(32))       |
    | await crypto.subtle.digest('SHA-256', data)      |
    | const g = globalThis; g['cry' + 'pto']           |
    | const x = Math.random()                          |
    | new WebAssembly.Module(bytes)                    |
    | const n = 10n ** 3n                              |
    | const n = BigInt(x)                              |
    | eval('1 + 1')                                    |
    | new Function('return 1')                         |
    | process.binding('crypto')                        |
    | process.getBuiltinModule('node:crypto')          |
    | process['getBuiltin' + 'Module']('node:crypto')  |
    | const e = process.env                            |
    | const { random } = Math                          |
    | Math['ran' + 'dom']()                            |
    | const m = Math                                   |
    | (() => 0).constructor('return 1')()              |
    | const { constructor: F } = () => 0               |
    | x['constructor']                                 |
    | process.once('exit', f)['getBuiltin' + 'Module']('node:crypto') |
    | const p = process.once('exit', f)                |
    | process.once('exit', function () { return this.env; }) |
    | process.once('exit', handler)                    |
    | process.once('exit', obj.handler)                |
    | const f = process.once                           |
    | URL.createObjectURL(new Blob([]))                |
    | new FormData()                                   |
    | await response.formData()                        |
    | new WebSocket(u)                                 |
    | fs.mkdtempSync(prefix)                           |
    | new http.WebSocket(u)                            |

Scenario: An arrow listener passes
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing "process.once('SIGINT', () => { stop(); });"
  When the checker runs
  Then it exits 0

Scenario: A core package must be an ES module
  Given "packages/link/package.json" without the entry "type": "module"
  When the checker runs
  Then it exits non-zero and prints "CORE-DEP"


Scenario: Allowed members pass
  Given a core file "packages/padmgr/src/probe.ts" listed in the manifest containing "export const n = Math.floor(process.argv.length / 2);"
  When the checker runs
  Then it exits 0

Scenario: Function as a type annotation is allowed
  Given a core file "packages/link/src/probe.ts" listed in the manifest containing "export type Callback = Function;"
  When the checker runs
  Then it exits 0

Scenario: Node global is rejected in a portable directory
  Given a core file "packages/witness/src/core/probe.ts" listed in the manifest containing "Buffer.from(x)"
  When the checker runs
  Then it exits non-zero and prints "CORE-GLOBAL"
```

### REQ-LED-06: Exceptions are explicit, tagged and pinned
**Type:** Security
**Priority:** Must

A core file may use a specifier outside its allowlist only through an entry in `exceptions`. The checker fails with `CORE-EXCEPTION` when:

- the entry's `ledger` id is not a component row tagged `COMPUTATIONAL`;
- the excepted file is imported from a file outside its `importable_from` prefixes;
- the excepted file uses a specifier not in its `allow` list.

The exception list for v1 is exactly the one entry shown in REQ-LED-02. D-SLC-06 adds none: the tokens of the caller capability come from a provisioned pad, not from a generator in the core path. A test pins that list. Changing it needs an `@architect` ruling that amends this spec, because it widens what the core path may contain. On every run the checker prints each exception with its reason.

**The pin is enforced by `lint:core` (D-SLC-19, lane B, CANON-0017).** `tools/check-core.mjs` holds the one permitted entry as a constant: path, `allow`, `ledger` and `importable_from`. It fails with `CORE-EXCEPTION` unless `exceptions` holds exactly that one entry with those four values. The `reason` text is not compared. A second entry, or a wider `allow` list (for example `["node:crypto", "node:tls"]`), therefore fails `npm run lint`, not only the pin test.

**Acceptance Criteria:**
```gherkin
Scenario: Exception with a non-computational ledger tag is rejected
  Given the placeholder-os exception entry names ledger id "L-08"
  When the checker runs
  Then it exits non-zero and prints "CORE-EXCEPTION"

Scenario: Excepted file imported from outside its package is rejected
  Given "packages/link/src/probe.ts" imports "../../provision/src/sources/placeholder-os.ts"
  When the checker runs
  Then it exits non-zero and prints "CORE-EXCEPTION" or "CORE-IMPORT"

Scenario: Exception list is pinned
  Given core-manifest.json at HEAD
  When the pin test runs
  Then the exceptions array has exactly one entry and its path is "packages/provision/src/sources/placeholder-os.ts"

Scenario: The exception is reported on every run
  Given the repository at HEAD
  When "npm run lint:core" runs
  Then stdout contains "packages/provision/src/sources/placeholder-os.ts" and "L-09"
```

### REQ-LED-07: The rule is part of the gate
**Type:** Non-Functional
**Priority:** Must

`npm run lint` runs ESLint and then `npm run lint:core`, and exits non-zero if either fails. `npm test` runs the checker's own tests, which build each probe in the tables above in a temporary directory and assert the rule id. That directory is a skeleton repository holding the real ledger and the real manifest with its `files` map emptied, because the skeleton has none of the real core files. The real repository, with its full `files` map, is checked by "Ledger at HEAD passes" (D-SLC-03). The checker exists and passes before any core file is written (build step B0 in `slice-plan.md`).

**Acceptance Criteria:**
```gherkin
Scenario: Lint fails when the core rule fails
  Given a core file that imports "node:crypto" without an exception
  When "npm run lint" runs
  Then it exits non-zero
```

### REQ-LED-08: No Node-provided primitive is called at run time
**Type:** Security
**Priority:** Must

This is the primary control against a core file reaching a hash, generator or public-key function that Node itself provides. REQ-LED-05 reads source and can be circumvented by a spelling it does not know; this requirement watches what the programs actually call (D-SLC-05).

`tools/trap-primitives.mjs` is a preload module (tooling, not core). Loaded with `node --import`, it replaces each of the following with a function that records and then throws: every function exported by `node:crypto`; `getRandomValues`, `randomUUID` and every method of `subtle` on the global `crypto`; `Math.random`; every function of `WebAssembly`; and `process.getBuiltinModule`, `process.binding` and `process.dlopen`, through which any built-in module, `node:sqlite` with its random function among them, could be reached without an import. It also replaces the entry points through which Node hands out fresh random values without any of the above (D-SLC-08): `URL.createObjectURL`, which mints a random UUID; the `FormData` and `WebSocket` constructors, together with the `constructor` property of their prototypes; the `WebSocket` export of `node:http`, which is that same constructor, and any other export of an allowlisted built-in that is one of the objects replaced here (D-SLC-09); `formData` on the prototypes of `Response` and `Request`; and every function of `node:fs` and of its `promises` object whose name begins with `mkdtemp`. Node gives a `FormData` body a random multipart boundary, and the trap cannot reach the place inside Node where that boundary is drawn. What it can do, and does, is keep a core file from ever holding a `FormData`: neither by constructing one nor by parsing one out of a response. Where `node:crypto` exposes a function only through a getter, the trap redefines the property. A function-valued property that the trap cannot replace, because it is not configurable, must be on a list in the trap that names the property and the trapped primitive it calls. That list has one entry today: `node:crypto.getRandomValues`, which calls the global `crypto.getRandomValues`. If the trap meets any other such property it throws while installing, so a new Node version cannot open a hole unnoticed (D-SLC-08).

**A replacement leads back to no untrapped function** (D-SLC-10, D-SLC-12). Until D-SLC-12 a replacement was a `Proxy` of the original, and two kinds of route ran through that. First, a Proxy with only `apply` and `construct` handlers passes every other read through to the original. Under the trap at `f0df3a2`, each of the following ran and nothing was recorded: `fs['mkdtempSync'].prototype['constructor'](prefix)`, which made a directory with a random name; `URL['createObjectURL'].prototype['constructor'](blob)`, which minted a UUID; `new crypto.Hash.prototype.constructor('sha256')` and `new (Object.getPrototypeOf(crypto.Hash))('sha256')`, each of which produced a working SHA-256 through an inner `Hash` class that Node does not export; `crypto.ECDH.convertKey(...)`; and `crypto.Certificate.verifySpkac(...)`. Second, Node's `util.inspect` looks inside any Proxy. It reads the custom inspect function from the Proxy's **target**, so an accessor at `Object.prototype[Symbol.for('nodejs.util.inspect.custom')]` has its getter called with `this` set to the original. With `showProxy: true` it formats the target, and a custom inspect function found on the target's prototype chain is called with `this` set to the original. `console.log` and `console.dir` go through the same code, so neither route needs an import. Under the trap at `751663e` the original came back each time, and was then called with an empty log: `URL.createObjectURL` minted a UUID, `fs.mkdtempSync` made a directory, `crypto.randomBytes` gave random bytes and `crypto.createHash('sha256')` gave a digest, and the `WebSocket` export of `node:http` came back as a function other than the replacement. The trap therefore makes every replacement as follows. The rules sit in the one function that makes replacements, so they hold for every function the trap replaces: those listed above, the constructors, and the replacements made by these rules.

1. **What it is** (D-SLC-12). A replacement is an ordinary function that the trap makes. It is **never a `Proxy`**, and the original is never its target, a bound target or a property of it. The original is held only in the trap's own map (rule 4), which nothing outside the trap can read. When the original has an own `prototype` property whose value is an object or a function, the replacement is made by a `function` expression, so it can be called and constructed, and its own `prototype` is set to the original's `prototype` object, so `instanceof` gives what it gave before. Otherwise the replacement is a method (`{ m() { ... } }.m`), which can be called but not constructed and has no `prototype`, like such an original. A call, and a construction where one is possible, records and throws. Its `name` and `length` are the original's, each redefined as a configurable, non-writable, non-enumerable data property. Its prototype is `Function.prototype`, as for any function the trap makes, so nothing that inherits from the original's parent is reached from it. `util.types.isProxy` is false for it. With no Proxy there is nothing for `util.inspect`, `console` or any other part of Node to look inside: formatting a replacement shows the replacement. Whether an original is extensible no longer matters.
2. **`prototype.constructor`.** When the original's `prototype` is an object with an own `constructor` property, that property is redefined to the replacement, whatever it held before. Usually it held the original. For `node:crypto.Hash` and `node:crypto.Hmac` it held another function, Node's inner class. The property keeps its enumerability and is writable and configurable. On Node 26.13.1, 103 of the 124 functions replaced at `f0df3a2` have such a property, and every one is configurable.
3. **Own properties.** Every own property of the original other than `prototype`, `length`, `name`, `arguments` and `caller` is handled, string and symbol keys alike. A function-valued one (a data property, or a getter whose value is a function) is itself replaced by these same rules and recorded as `<name>.<key>`, for example `node:crypto.Certificate.verifySpkac`, `node:crypto.ECDH.convertKey`, `node:crypto.KeyObject.from` and `WebAssembly.Module.imports`. That replacement is defined both on the original, as before, and on the replacement, so a program that reads it through the replacement still gets a trapped function. Any other own data property is copied to the replacement as a data property with the value it held at installation, its enumerability and writability, and configurable. On Node 26.13.1 there are five: the symbol-keyed `customPromisifyArgs` list of `node:crypto.generateKeyPair`, and `CONNECTING`, `OPEN`, `CLOSING` and `CLOSED` of `WebSocket`. An own accessor whose value is not a function makes the installation throw, naming `<name>.<key>`; there is none on Node 26.13.1. Copying a getter would hand out a function of the original's, and reading it once would freeze a value that may change.
4. **Once per original.** The trap keeps one map from each original to its replacement. When it meets an original a second time, under another name or as an alias, it uses the replacement already made. The alias rule above (the `WebSocket` export of `node:http`) reads that same map.
5. **Refuse, don't skip.** A property under rule 2, 3 or 6 that cannot be redefined makes the installation throw, naming `<name>.prototype.constructor`, `<name>.<key>` or `<name>.prototype.<key>`. The only exception is a property on the delegating list.
6. **The prototype object's copies of an original** (D-SLC-12). After every replacement has been made, the trap looks at the `prototype` object of every original in its map. Each own property of that object other than `constructor` whose value is a function that is in the map is redefined to that function's replacement, keeping its enumerability, writable and configurable. A getter or setter that is in the map makes the installation throw, naming `<name>.prototype.<key>`. The pass runs once all replacements exist, so the order in which originals were met does not matter. On Node 26.13.1 it changes exactly three properties: `verifySpkac`, `exportPublicKey` and `exportChallenge` of `node:crypto.Certificate.prototype`, which are the very functions that rule 3 replaces as statics of `Certificate`. Under the trap at `751663e` all three ran, called on the prototype object, with an empty log.
7. **A call is recorded whatever the program has changed** (D-SLC-12). Recording a call must not depend on anything a program can change. The trap looks up the caller inside a guard: if that throws, or gives anything but a string, the caller is recorded as empty and the error says `an unknown caller`. The primitive's name is recorded on every call. Under the trap at `751663e`, a program that set `Error.prepareStackTrace` to a function that throws, or to one that returns an object, or that replaced `String.prototype.split` with a function that throws, and then caught the trap's error, left the log empty. The primitive was not reached, but a run that is judged by its empty log would have passed. Found while ruling on D-SLC-12, not by the audit.

A `get` handler that gave the Proxy a different `prototype` was considered and rejected under D-SLC-10. For a class, `prototype` is neither writable nor configurable, and the language then makes a Proxy return the target's own value. A Proxy whose target is a fresh empty function was considered under D-SLC-12 and not adopted. It would close the inspection route, since `inspect` would show only that empty function and the handler, but it is a Proxy kept only so that `util.types.isProxy` can still be used as the test's check. Rule 1's plain function is simpler and leaves nothing to look inside. Patching `util.inspect` was rejected: its options and `inspect.defaultOptions` are shared with all of Node, and `console` reaches the same code anyway.

What these rules do not reach is the methods on an original's `prototype` object that are not themselves originals in the map, such as `Hash.prototype.update`. Each needs an instance made by an original, and the routes to the originals are what the rules close (ledger R-12).

**Other ways of looking inside a function, judged under D-SLC-12.** Whatever part of Node looks inside a Proxy (Node's internal `getProxyDetails`, which `util.inspect`, and so `console` and `util.format`, use; any other caller of it was not searched for), rule 1 leaves it nothing to look inside, so the list below need not be complete for the trap to hold. `util.types.isProxy` gives a boolean only. `process.binding('util')` would expose `getProxyDetails` itself; `process.binding` is trapped and its name is banned in core files (REQ-LED-05). Node's `internalBinding` is not exposed to programs. `structuredClone` refuses a function, alone or inside an object, with a `DataCloneError` (measured). `node:v8` (`serialize`) and `node:vm` are on no allowlist (REQ-LED-04) and are reached otherwise only through `process.getBuiltinModule`, which is trapped. A stack trace through `Error.prepareStackTrace` gives call sites whose `getFunction` and `getThis` are undefined for strict code. The trap is an ES module, so it is strict, and since a replacement never calls its original, no original is ever on the stack. The checker's narrowing of `node:util` to `parseArgs` (REQ-LED-04) is defence in depth beside these.

After the properties are replaced, the trap refreshes Node's ES-module view of the built-in, so that a named import is trapped too. A call is recorded as one line, naming the primitive and the calling file, appended to the file named by the environment variable `CHITPAD_TRAP_LOG`.

**Phase, not caller.** The trap does not look at who is calling. An earlier version let through any call whose nearest caller was Node's own code; a trapped primitive handed to a timer then ran unrecorded (D-SLC-07). Instead the trap has two phases:

1. **Warm-up.** Before it replaces anything, the trap makes Node do, once, the two things Node does on its own account with these primitives: it imports a TypeScript file of its own (`tools/trap-warm.mts`), which makes Node compile the WebAssembly module it strips types with; and it makes one `fetch` POST to a throwaway HTTP server that it starts on `127.0.0.1` and closes again, which makes Node compile its HTTP parser and read `node:crypto`'s list of hash names. The operating system may hand that server a port that `fetch` refuses to connect to. The warm-up holds no list of such ports, because the list is product code (REQ-PAD-04). It treats any failure of its one `fetch` as a refused port, closes the server and binds again, up to 50 times. A refused port never ends the program before its first line (D-SLC-08, D-SLC-09). A preload module is evaluated to the end before the program's first line, so no program code runs in this phase. **Nor may the trap bring any in** (D-SLC-09): `tools/trap-primitives.mjs` and `tools/trap-warm.mts` import nothing under `packages/`. A core module evaluated during the warm-up would run before any trap exists, and the program would then be handed that same module instance, with whatever untrapped function it had captured. Importing it a second time under another specifier would not help, since both instances share every global.
2. **Trapped.** From then on every call to a trapped primitive is recorded and throws, whoever makes it: a core file, a timer, an event handler, or Node itself. There is no exemption.

If a later Node version, or a code path of the slice, makes Node use a trapped primitive on its own account after the warm-up, the trapped run fails. The remedy is to extend the warm-up, by a ruling that names the call and the log line. It is never an exemption.

The trapped run: every pad manager, witness node and client command of the end-to-end slice (REQ-SLC-04) is started with `NODE_OPTIONS` carrying `--import <file URL of the trap>` and `--disallow-code-generation-from-strings`. The second option makes `eval` and the `Function` constructor throw however they are reached. Pads are provisioned beforehand by a process without the trap, because the placeholder source is the one permitted caller (REQ-LED-06). The run passes only if every flow of REQ-SLC-04 passes and the trap log is empty.

What this does not cover: a primitive written by hand in a core file (R-12), and code paths the slice test does not exercise.

**`fetch`, compression streams and a canary (D-SLC-19, lane B, CANON-0010, -0037).**

- **`fetch`.** The trap replaces the global `fetch` with a plain function, which reads the target from a string, a `URL` or a `Request`'s `url`.
  - If the scheme is anything other than `http:`, it records `fetch:<scheme>` and throws.
  - If the target does not parse, it records `fetch:unparsable` and throws.
  - Otherwise it calls the original, which is held only in its closure.
  
  An `https:` target would start a TLS handshake, with its key agreement and signatures. The replacement follows the rules above for every replacement: no route from it leads back to an untrapped function.
- **Compression streams.** The `CompressionStream` and `DecompressionStream` constructors are replaced with functions that record and throw.
- **Canary.** On load the trap appends one line `LOADED <pid>` to the trap log. The trapped run treats those lines apart. It passes only if their count is at least the number of `chitpad` commands it ran, and no other line exists. A run in which the trap was never loaded therefore fails.
- **What the trap cannot see.** A redirect from an `http:` target is followed inside Node's `fetch`, after the trap's check. Against that, every core `fetch` sets `redirect: 'error'`.

```gherkin
Scenario Outline: A trapped route records and throws
  Given a script run with the trap loaded
  When it calls <call>
  Then the call throws and the trap log names <evidence>

  Examples:
    | call                                         | evidence           |
    | fetch('https://127.0.0.1:1/')                | fetch:https:       |
    | fetch(new Request('data:text/plain,x'))      | fetch:data:        |
    | new CompressionStream('gzip')                | CompressionStream  |
    | new DecompressionStream('gzip')              | DecompressionStream |

Scenario: The trapped run proves the trap was loaded
  Given the trapped run of the slice
  Then the trap log has at least one "LOADED" line per chitpad command run, and no other line
```

**Acceptance Criteria:**
```gherkin
Scenario: The slice runs with primitives trapped
  Given ten pads provisioned without the trap
  When the flows of REQ-SLC-04 are run with every pad manager, witness node and client command under the trap and with code generation from strings disabled
  Then every flow gives the result REQ-SLC-04 states
  And the trap log is empty

Scenario Outline: The trap bites
  Given a script that calls <call>
  When it is run under the trap with code generation from strings disabled
  Then it exits non-zero
  And <evidence>

  Examples:
    | call                                           | evidence                                  |
    | crypto.getRandomValues(new Uint8Array(8))      | the trap log names "crypto.getRandomValues" |
    | require('node:crypto').createHash('sha256')    | the trap log names "node:crypto.createHash" |
    | Math.random()                                  | the trap log names "Math.random"          |
    | process.getBuiltinModule('node:crypto').randomBytes(8) | the trap log names "process.getBuiltinModule" |
    | process.getBuiltinModule('node:sqlite')         | the trap log names "process.getBuiltinModule" |
    | process.binding('crypto')                       | the trap log names "process.binding"      |
    | setTimeout(randomFillSync, 0, new Uint8Array(8)), with randomFillSync imported from 'node:crypto' | the trap log names "node:crypto.randomFillSync" |
    | URL.createObjectURL(new Blob([]))              | the trap log names "URL.createObjectURL"  |
    | new Response(new FormData())                   | the trap log names "FormData"             |
    | await new Response('a=1', a form content type).formData() | the trap log names "Response.prototype.formData" |
    | mkdtempSync(prefix), imported from 'node:fs'   | the trap log names "node:fs.mkdtempSync"  |
    | getRandomValues(new Uint8Array(8)), imported from 'node:crypto' | the trap log names "crypto.getRandomValues" |
    | new WebSocket(u), with WebSocket imported from 'node:http' | the trap log names "WebSocket"            |
    | import { createHash } from 'node:crypto', then createHash('sha256') | the trap log names "node:crypto.createHash" |
    | new Function('return 1')()                     | the process reports an EvalError          |
    | fs[k].prototype[c](prefix), with fs imported from 'node:fs', k = 'mkdtempSync', c = 'constructor' | the trap log names "node:fs.mkdtempSync" and no directory was made |
    | URL[k].prototype[c](new Blob([])), with k = 'createObjectURL', c = 'constructor' | the trap log names "URL.createObjectURL" |
    | new (require('node:crypto').Hash.prototype.constructor)('sha256') | the trap log names "node:crypto.Hash"     |
    | new (Object.getPrototypeOf(require('node:crypto').Hash))('sha256') | the process reports a TypeError and prints no digest |
    | require('node:crypto').ECDH.convertKey(an uncompressed P-256 point, 'prime256v1') | the trap log names "node:crypto.ECDH.convertKey" |
    | require('node:crypto').Certificate.verifySpkac(Buffer.from('')) | the trap log names "node:crypto.Certificate.verifySpkac" |
    | process.binding.prototype.constructor('fs')    | the trap log names "process.binding"      |
    | the audit's proof of concept (SEC M-3, D-SLC-12): with inspect imported from 'node:util' and k = 'create' + 'ObjectURL', Object.prototype[inspect.custom] set to a function that keeps its this, inspect(URL[k], { showProxy: true }), then a call of every kept function with new Blob([]) and a print of its result | the trap log names "URL.createObjectURL" and no "blob:" URL is printed |
    | the same with fs['mkdtemp' + 'Sync'] from 'node:fs', each kept function called with a prefix in a scratch directory | the trap log names "node:fs.mkdtempSync" and no directory was made |
    | the same with WebSocket imported from 'node:http', each kept function constructed with a ws: URL | the trap log names "WebSocket" |
    | with no import of node:util: Object.prototype[Symbol.for('nodejs.util.inspect.custom')] defined as an accessor whose getter keeps its this, console.log(require('node:crypto').randomBytes) with stdout discarded, then a call of every kept function with 8 and a print of its result as hex | the trap log names "node:crypto.randomBytes" and no hex is printed |
    | the same accessor, inspect(require('node:crypto').createHash) with default options, then a call of every kept function with 'sha256' and a print of the digest of 'a' | the trap log names "node:crypto.createHash" and no digest is printed |
    | require('node:crypto').Certificate.prototype.verifySpkac(Buffer.from('')) | the trap log names "node:crypto.Certificate.verifySpkac" |
    | require('node:crypto').Certificate.prototype.exportPublicKey(Buffer.from('')) | the trap log names "node:crypto.Certificate.exportPublicKey" |
    | require('node:crypto').Certificate.prototype.exportChallenge(Buffer.from('')) | the trap log names "node:crypto.Certificate.exportChallenge" |

Scenario Outline: A call is recorded whatever the program has changed
  Given a script that does <change>, then calls require('node:crypto').randomBytes(8) inside a try whose catch ignores the error, then exits 0
  When it is run under the trap with code generation from strings disabled
  Then it exits 0
  And the trap log has a line naming "node:crypto.randomBytes"

  Examples:
    | change                                                                |
    | Error.prepareStackTrace = () => { throw new Error('x'); }             |
    | Error.prepareStackTrace = () => ({ split() { throw new Error('y'); } }) |
    | String.prototype.split = function () { throw new Error('z'); }        |

Scenario: The trap tools import no product code
  Given every file tools/trap-*.mjs and tools/trap-*.mts
  When their import specifiers are read
  Then each is a node: built-in or another of those trap files, and none points under packages/

Scenario: The warm-up survives a port that fetch refuses
  Given the warm-up is made to bind first on a port from the blocked list of REQ-PAD-04
  When a script is run under the trap
  Then the script runs and exits 0 and the trap log is empty

Scenario Outline: The trap refuses to install over a function it cannot replace
  Given <a property the trap must replace> that cannot be redefined and is not on the trap's list of delegating properties
  When the trap installs
  Then it throws and names <the name>, and the program does not start

  Examples:
    | a property the trap must replace                                    | the name                                  |
    | a non-configurable function property of a trapped object            | that property                             |
    | a non-configurable constructor on the prototype of a trapped function | "<the function's name>.prototype.constructor" |
    | a non-configurable own function property of a trapped function      | "<the function's name>.<the key>"         |
    | a non-configurable property of the prototype object of a trapped function, whose value is a function the trap replaces (rule 6) | "<the function's name>.prototype.<the key>" |

Scenario: No replaced function leads back to an untrapped function
  Given a capture module, loaded with --import before the trap, that walks from every function at a place REQ-LED-08 lists (the `WebSocket` export of `node:http` included), through the first three edges below, and keeps every function it reaches as the set of originals
  And a script run with that module and then the trap
  When the script starts from the same places
  And it visits, transitively, every function reached through `.prototype.constructor` (where `prototype` has an own `constructor`), through `Object.getPrototypeOf`, through an own function-valued property other than prototype, length, name, arguments and caller, and through every function held by an own property of a function's `prototype` object other than `constructor` (its value, getter or setter)
  And for every function visited it calls inspect three times, with { showProxy: true }, with the default options, and with { showProxy: true, getters: true, showHidden: true }, while Object.prototype[Symbol.for('nodejs.util.inspect.custom')] is an accessor whose getter keeps its this and returns a function that keeps its this
  Then no function visited and no function kept is in the set of originals, except the properties on the trap's delegating list
  And at least 200 functions are visited
  And the trap log is empty

Scenario: The walk bites
  Given the same capture module and script, run without the trap
  Then at least 150 of the functions visited are in the set of originals


Scenario: Node's own calls are not counted
  Given a script that only calls fetch against a local server
  When it is run under the trap
  Then it exits 0 and the trap log is empty
```

## Traceability

| REQ | Gherkin scenario | Planned test file or E2E id |
| --- | ---------------- | --------------------------- |
| REQ-LED-01 | Ledger at HEAD passes | `tools/check-core.test.mjs` |
| REQ-LED-01 | Claim without a numeric bound is rejected | `tools/check-core.test.mjs` |
| REQ-LED-01 | Component without a rests-on tag is rejected | `tools/check-core.test.mjs` |
| REQ-LED-02 | Unlisted core file is rejected | `tools/check-core.test.mjs` |
| REQ-LED-02 | Manifest entry with an unknown ledger id is rejected | `tools/check-core.test.mjs` |
| REQ-LED-02 | Manifest that narrows the core glob is rejected | `tools/check-core.test.mjs` |
| REQ-LED-02 | Anything that is not a regular .ts file is rejected (3 examples) | `tools/check-core.test.mjs` |
| REQ-LED-02 | A linked package directory is rejected | `tools/check-core.test.mjs` |
| REQ-LED-03 | A package without a package.json is rejected | `tools/check-core.test.mjs` |
| REQ-LED-03 | Runtime dependency is rejected | `tools/check-core.test.mjs` |
| REQ-LED-04 | Forbidden import is rejected (9 examples) | `tools/check-core.test.mjs` |
| REQ-LED-04 | node:process cannot be imported | `tools/check-core.test.mjs` |
| REQ-LED-04 | Import across packages is rejected (5 examples) | `tools/check-core.test.mjs` |
| REQ-LED-04 | The shared package is importable where allowed | `tools/check-core.test.mjs` |
| REQ-LED-04 | Allowed built-in passes where listed | `tools/check-core.test.mjs` |
| REQ-LED-04 | node:util gives parseArgs and nothing else (10 examples) | `tools/check-core.test.mjs` |
| REQ-LED-04 | parseArgs from node:util passes | `tools/check-core.test.mjs` |
| REQ-LED-05 | Banned global is rejected (31 examples) | `tools/check-core.test.mjs` |
| REQ-LED-05 | An arrow listener passes | `tools/check-core.test.mjs` |
| REQ-LED-05 | A core package must be an ES module | `tools/check-core.test.mjs` |
| REQ-LED-05 | Allowed members pass | `tools/check-core.test.mjs` |
| REQ-LED-05 | Function as a type annotation is allowed | `tools/check-core.test.mjs` |
| REQ-LED-05 | Node global is rejected in a portable directory | `tools/check-core.test.mjs` |
| REQ-LED-06 | Exception with a non-computational ledger tag is rejected | `tools/check-core.test.mjs` |
| REQ-LED-06 | Excepted file imported from outside its package is rejected | `tools/check-core.test.mjs` |
| REQ-LED-06 | Exception list is pinned | `tools/check-core.test.mjs` |
| REQ-LED-06 | The exception is reported on every run | `tools/check-core.test.mjs` |
| REQ-LED-04 | An entry point outside the core path is rejected (5 examples) | `tools/check-core.test.mjs` (D-SLC-19, lane B) |
| REQ-LED-04 | A workspace subpath import is rejected | `tools/check-core.test.mjs` (D-SLC-19, lane B) |
| REQ-LED-08 | A trapped route records and throws (4 examples) | `@qa — tests/e2e/trap.test.ts` (D-SLC-19, lane B) |
| REQ-LED-08 | The trapped run proves the trap was loaded | `@qa — tests/e2e/trap.test.ts` (D-SLC-19, lane B) |
| REQ-LED-07 | Lint fails when the core rule fails | `@qa — tests/e2e/gate.test.ts` |
| REQ-LED-08 | The slice runs with primitives trapped | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | The trap bites (30 examples) | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | A call is recorded whatever the program has changed (3 examples) | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | No replaced function leads back to an untrapped function | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | The walk bites | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | The trap tools import no product code | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | The warm-up survives a port that fetch refuses | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | The trap refuses to install over a function it cannot replace (4 examples) | `@qa — tests/e2e/trap.test.ts` |
| REQ-LED-08 | Node's own calls are not counted | `@qa — tests/e2e/trap.test.ts` |

## Verified facts

| Fact the spec relies on | Source |
| ----------------------- | ------ |
| The `core-manifest.json` example in REQ-LED-02 is valid JSON. | Extracted from this file and parsed with `JSON.parse` on Node 26.13.1, 2026-12-05, scratch run outside the repository (measured once; the script was not kept). |
| No core file imports `node:process`. Core files use exactly these members: `process.argv`, `exitCode`, `kill`, `once`, `pid`, `platform`, `stderr`, `stdout`; `Math.ceil`, `floor`, `max`, `min`. | `git grep` over `packages/*/src` at `f2a08dd` (`feature/b4-qa`), 2026-12-05. |
| A preload that wraps every function of `node:crypto`, `crypto.getRandomValues`, `crypto.randomUUID` and `Math.random` records exactly one call when a script starts an `http` server and uses `fetch`: `node:crypto.getHashes`, called from `node:internal/deps/undici`. Nothing else fires. | Scratch scripts `trap.cjs` and `probe-http.mjs`, Node 26.13.1, 2026-12-05 (measured once; the script was not kept). |
| The same trap as an ES module, loaded with `--import` and followed by `syncBuiltinESMExports()`, traps a named import (`import { createHash } from 'node:crypto'`), `crypto.getRandomValues` and `Math.random`, each with a log line and a thrown error; lets a script that only starts an `http` server and calls `fetch` finish with an empty log; and `node:crypto` has getter-only exports that a plain assignment cannot replace. | Scratch scripts `trap.mjs` and `bite.mjs`, same run (measured once; the script was not kept). |
| A copy of `tools/trap-primitives.mjs` at `67e5156`, changed to have no exemption by caller and to trap `process.getBuiltinModule`, `process.binding` and `process.dlopen`: with only `node:crypto.getHashes` let through, the pad manager and both command-line programs fail at once, because Node compiles a WebAssembly module from `node:internal/deps/amaro` to strip types and another from `node:internal/deps/undici` for `fetch`. With a warm-up before the traps (import of a `.mts` file; one `fetch` POST to a throwaway loopback server) and no exemption at all, the real pad manager started, an authenticated `fetch` caller got 200, 200 and 404 with the right reply token, both `--help` commands exited 0, and the trap log stayed empty. | Scratch copy and scripts, Node 26.13.1, Windows 11, 2026-12-05 (measured once; the script was not kept). The witness and client flows were not run under it. |
| Under that same changed trap the three bypasses reported by the security audit are each recorded and fail: a `node:crypto` function passed to `setTimeout`, `process.getBuiltinModule('node:sqlite')`, and `process.binding('crypto')`. | Same run (measured once; the script was not kept). |
| Under the trap as it stands at `16d0eb5`, `URL.createObjectURL(new Blob([]))`, the content type of `new Response(new FormData())`, the same through `Response.formData()`, and `fs.mkdtempSync` each return fresh random values and leave the trap log empty. | Scratch probe, Node 26.13.1, Windows 11, 2026-12-05 (measured once; the script was not kept). |
| A copy of that trap extended as REQ-LED-08 now says records and fails all four, and the real pad manager, an authenticated `fetch` caller and both `--help` commands still run under it with an empty log. The witness and client flows were not run under it. | Scratch copy, same run (measured once; the script was not kept). |
| The only function-valued export of `node:crypto` that is not configurable on Node 26.13.1 is `getRandomValues`; called through a named import under the trap, it is recorded as `crypto.getRandomValues` and fails. | Same run (measured once; the script was not kept). |
| Node 26.13.1's `fetch` rejects all 82 ports of `FETCH_BLOCKED_PORTS` as bad ports; 19 of them are at or above 1024. | Same run, one `fetch` per port (measured once; the script was not kept). |
| Across the allowlisted built-ins `node:fs`, `node:fs/promises`, `node:path`, `node:http`, `node:url` and `node:util` on Node 26.13.1, the only export that is the very constructor the trap replaces on a global is `WebSocket` of `node:http` (a configurable getter). `node:url` exports the global `URL` class itself, whose static `createObjectURL` the trap replaces on the class. The `mkdtemp` names are `mkdtemp`, `mkdtempSync` and `mkdtempDisposableSync` on `node:fs`, and `mkdtemp` and `mkdtempDisposable` on its `promises` object. | Scratch probe, Windows 11, 2026-12-05 (measured once; the script was not kept). |
| `NODE_OPTIONS` accepts `--disallow-code-generation-from-strings` together with `--require`; under it `new Function('return 1')` throws, and `http` and `fetch` still work. | Same scratch run (measured once; the script was not kept). |
| Under the trap at `751663e` (each replacement a `Proxy` of its original), three routes through `util.inspect` returned the original of `URL.createObjectURL`, `node:crypto.randomBytes`, `node:crypto.createHash`, `node:fs.mkdtempSync` and the `WebSocket` export of `node:http`: `inspect(f, { showProxy: true })` with a custom inspect function on `Object.prototype`; `inspect(f)` with default options and an accessor at `Object.prototype[Symbol.for('nodejs.util.inspect.custom')]`; and `console.log(f)` with that accessor and no import of `node:util`. Called, the originals minted a `blob:` UUID, gave random bytes, gave the SHA-256 digest `ca978112…` of `a` and made a directory, all with an empty trap log. `Certificate.prototype.verifySpkac`, `exportPublicKey` and `exportChallenge` ran with an empty log. A program that set `Error.prepareStackTrace` to throw or to return an object, or replaced `String.prototype.split`, and caught the trap's error, left the log empty in 3 of 5 attempts (polluting `Object.prototype.flag` or `encoding` did not). | Scratch probes `poc.mjs` and `evade.mjs` against a copy of `tools/trap-primitives.mjs` at `a7d45b0` (identical to `751663e`), Node 26.13.1, Windows 11, 2026-12-06 (measured once; the script was not kept). |
| A scratch copy of the trap with rules 1, 3, 6 and 7 of REQ-LED-08 as D-SLC-12 words them replaces 127 functions. Every route of the row above returns only the replacement, and calling it records and throws. All three `Certificate.prototype` methods are recorded under their static names. All five evasion attempts leave a line naming `node:crypto.randomBytes`. Rule 3 copies five non-function data properties and meets no non-function accessor. Rule 6 changes exactly the three `Certificate.prototype` methods. Rule 4's identities hold (`c.prng === c.randomBytes`, `http.WebSocket === WebSocket`, `c.Hash.prototype.constructor === c.Hash` and the others of the existing test), as do `Certificate.prototype.verifySpkac === Certificate.verifySpkac`, `name`, `length`, `Object.getPrototypeOf(...) === Function.prototype` and `WebSocket.OPEN === 1`. | Same scratch run (measured once; the script was not kept). |
| The walk of D-SLC-12 (capture module first, prototype-object edge, three `inspect` calls per function): with the scratch trap, 235 functions visited, 186 originals captured, 0 visited and 0 kept in the set of originals. Under the trap at `751663e`: 238 visited, 3 visited originals (the three `Certificate.prototype` methods) and 127 kept originals. Without a trap: 518 visited, 185 of them originals. | Scratch `capture.mjs`, `places.mjs`, `walk2.mjs`, same run (measured once; the script was not kept). |
| With the scratch trap in place of `tools/trap-primitives.mjs` in a detached worktree at `a7d45b0`, `node --test tests/e2e/trap.test.ts tests/e2e/slice.test.ts` ran 61 tests: 58 passed, and 3 failed, which are exactly the three this ruling changes: the refusal row for an original that is not extensible (rule 1 no longer needs it), the walk's `util.types.isProxy` check, and the `isProxy` check of the rule-4 test. The trapped slice and every other row passed. With the trap at `a7d45b0`, 61 of 61 passed. | Detached worktree `.worktrees/qa7-probe`, same day. |

## Security Requirements

- This whole document is a security requirement. The claims table is the contract; the component ledger and the manifest tie code to it.
- A change that adds a claim, weakens a bound, adds an exception or changes a threshold is a spec amendment, not a code change.

## Pipeline Contract

See `slice-plan.md`. No deployment is in scope. This spec contributes `npm run lint:core` (inside `npm run lint`) and `tools/check-core.test.mjs` (inside `npm test`).

## Technical Constraints

- The checker uses the TypeScript compiler API from the root `devDependencies`. It is tooling, not core. That API exists in TypeScript 6.x and not in 7.0.2, which is why the version is pinned (D-SLC-02 in `slice-plan.md`).
- The ledger tables must keep their markers and column order, since the checker parses them.

## Open Questions / Assumptions

None open. The questions for the slice are recorded with the user's decisions (2026-12-05) in `slice-plan.md`. Those that touch this document, all decided as recommended: OQ-SLC-01 (dispute threshold, C-09 and C-10), OQ-SLC-04 (entropy for the demo, A-01), OQ-SLC-06 (custody rule, R-11), OQ-SLC-08 (test oracle).

Raised by the B5 audit and decided by the user on 2026-12-05, all three to be built now (D-SLC-06): OQ-SLC-11 (caller capability, C-14), OQ-SLC-12 (authenticated stale notice, C-06 and C-15), OQ-SLC-13 (one process per data directory, R-14).
