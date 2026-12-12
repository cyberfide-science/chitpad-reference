# Feature: Witness Node, Flows, Thresholds and Failure Drills
**ID:** FEAT-WIT-01
**Status:** Spec Ready (amended through D-SLC-19; see `slice-plan.md` for open questions)
**Created:** 2026-12-05

## Overview

A signature in chitpad is a witnessed act, not a number. A signer tells each of five witnesses "I assent to this document" over the link they share. Each witness records it. The counterparty asks each witness what it recorded and counts the answers. A dispute is settled the same way, later.

This document specifies the witness node (`@chitpad/witness`), the person-side client (`@chitpad/client`), the five flows (enroll, authenticate, sign, verify, dispute), the thresholds that apply to each, and the scripted failure drills.

Parties in the slice: two people (`alice`, `bob`) and five witnesses (`w1` to `w5`). Each person holds one link with each witness: ten pads. Alice and Bob share no pad. Witnesses share no pads with each other and never talk to each other. Every party runs its own pad manager.

Witnesses see every document in v1 and store it in clear (ledger R-10).

## Decision D-WIT-01: which threshold applies to which flow

The session gave two numbers: "five witnesses, three to confirm" for the slice, and later "a registry needs four of its five operators to agree, not three". They answer different questions. This section fixes which applies where.

Let `n = 5` witnesses, `f` of them corrupt, `c` of them honest but unreachable. Let `q` be the receipts a counterparty needs to treat an act as confirmed, and `d` the matching answers needed to uphold it in a dispute.

| # | Property | Condition |
|---|---|---|
| 1 | Signing completes despite faults | `q <= n - f - c` |
| 2 | Nobody forges a confirmation | `q >= f + 1` |
| 3 | Nobody frames a signer in a dispute | `d >= f + 1` |
| 4 | A confirmed act can be upheld later | `q - f >= d` (of the `q` issuers, `f` may later deny) |
| 5 | Two conflicting values are never both confirmed | `2q - n >= f + 1` |

The session's success criterion is that signing, verification and dispute all work "with one witness lying and one offline": `f = 1`, `c = 1`. Then (1) gives `q <= 3`, (3) gives `d >= 2`, and (4) gives `q >= d + 1 >= 3`. **The only solution is `q = 3`, `d = 2`.**

| Flow | Threshold | Constant | Why |
|---|---|---|---|
| Receipts to confirm a signing | 3 of 5 | `Q_CONFIRM = 3` | Properties 1, 2, 4. As in the session. |
| Vouches to authenticate | 3 of 5 | `Q_AUTH = 3` | Same reasoning as a confirmation. |
| Matching answers to uphold a dispute | 2 of 5 | `D_UPHOLD = 2` | Properties 3, 4. **Not in the session.** |
| Registry or any single-valued state | 4 of 5 | not used in the slice | Property 5 with `f = 1`. This is the session's "four of five". |

**Why signing does not need four.** Property 5 matters when the system must settle on one value: who owns asset X. If Alice assents to document D and to document D', both are true facts about Alice; neither invalidates the other. So the slice has no flow that needs 4 of 5. The number is recorded here so that the registry step later starts from it.

**Where the session was wrong.** It said: "Forging takes t colluding witnesses; repudiating takes you corrupting n - t + 1." With one threshold `t = 3` for both confirming and upholding, that gives 3 and 3. The second figure assumes every witness holds the record. A dishonest signer controls who receives the assent. She sends it to exactly three witnesses, one of which is corrupt. The counterparty collects three receipts and accepts. In the dispute the corrupt witness denies, two witnesses confirm, and two honestly have no record: two is below three, so the signer walks away. **With a single threshold of 3, a signer needs one corrupt witness to repudiate, not three.** Lowering the dispute threshold to 2 closes this.

**What each coalition can do** (with `Q_CONFIRM = 3`, `D_UPHOLD = 2`):

| Coalition | Can | Cannot |
|---|---|---|
| 1 witness | Deny, alter or invent its own answer. Counts as one voice. | Forge a confirmation. Frame a signer. Undo a confirmed act. |
| 2 witnesses plus a dishonest claimant | Get `UPHELD` for a document the signer never saw (ledger C-09). | Make an honest counterparty reach `CONFIRMED` (needs 3). |
| Signer plus 1 of the 3 issuing witnesses | Delay: if one of the two honest issuers is unreachable, the result is `INCONCLUSIVE` until it returns. | Get `REFUTED`. Prevent `UPHELD` once both honest issuers answer. |
| Signer plus 2 of the 3 issuing witnesses | Repudiate a 3-receipt act. | Repudiate an act with 4 or 5 receipts (needs `k - 1` of `k`). |
| 3 witnesses | Forge a confirmation. | |

The system tolerates exactly one corrupt witness for every safety property, plus one more unreachable for liveness. The cost of the choice is in row two: framing takes 2 colluding witnesses, where the session's figure was 3. The alternative (`q = 4`, `d = 3`) raises framing to 3 but cannot complete a signing with one witness lying and one offline. The user decided this trade on 2026-12-05 (OQ-SLC-01): `q = 3`, `d = 2`.

**Not designed here.** If witnesses relayed each assent to one another (reliable broadcast, which needs witness-to-witness pads and 4 of 5 echoes), every honest witness would hold every confirmed act and both thresholds could be 3. That belongs with the registry step.

## Requirements

### REQ-WIT-01: Thresholds are named constants used by pure decision functions
**Type:** Security
**Priority:** Must

`N_WITNESSES = 5`, `Q_CONFIRM = 3`, `Q_AUTH = 3`, `D_UPHOLD = 2` are exported constants of `@chitpad/client`. The three decisions (REQ-WIT-06, REQ-WIT-07, REQ-WIT-08) are pure functions of the list of per-witness outcomes, in `packages/client/src/decide.ts`. They perform no I/O. A witness contributes at most one outcome per decision, identified by the link the answer was authenticated on, not by the `witness` field inside the answer.

**Acceptance Criteria:**
```gherkin
Scenario: Constants have the specified values
  Given the constants exported by @chitpad/client
  Then N_WITNESSES is 5, Q_CONFIRM is 3, Q_AUTH is 3 and D_UPHOLD is 2

Scenario: A witness cannot vote twice
  Given two authenticated ATTESTATION answers received on the same link
  When a decision function is given both
  Then it counts one outcome for that witness
```

### REQ-WIT-02: Message types and body encoding
**Type:** Functional
**Priority:** Must

Every protocol message is one frame (`link-layer.md`), unsealed in v1 (decided, OQ-SLC-02). The frame body is:

```
meta_len (4 bytes, big-endian) || meta (meta_len bytes, UTF-8 JSON object) || doc (remaining bytes)
```

`meta_len` is at most 4,096. `doc` is at most 16,000,000 bytes (`MAX_DOC_BYTES`). `meta` must be a JSON object with exactly the keys listed for its type; a missing key, an extra key or a wrong value type makes the body invalid.

| Type | Name | From, to | `meta` keys | `doc` |
|---|---|---|---|---|
| `0x10` | `HELLO` | person to witness | `n` | empty |
| `0x11` | `HELLO_ACK` | witness to person | `n`, `witness` | empty |
| `0x20` | `ASSENT` | signer to witness | `act_id`, `signer`, `counterparty` | the document |
| `0x21` | `ASSENT_ACK` | witness to signer | `act_id`, `witness`, `status`, `reason`, `rx_seq` | empty |
| `0x22` | `ATTEST_REQ` | signer or counterparty to witness | `act_id`, `signer`, `n` | empty |
| `0x23` | `ATTESTATION` | witness to requester | `act_id`, `signer`, `counterparty`, `witness`, `status`, `rx_seq`, `conflicts`, `n` | the recorded document when `status` is `RECORDED`, else empty |
| `0x30` | `AUTH_ASSERT` | prover to witness | `session`, `prover`, `verifier`, `n` | empty |
| `0x31` | `AUTH_ACK` | witness to prover | `session`, `witness`, `status`, `reason`, `n` | empty |
| `0x32` | `VOUCH_REQ` | verifier to witness | `session`, `prover`, `n` | empty |
| `0x33` | `VOUCH` | witness to verifier | `session`, `prover`, `verifier`, `witness`, `status`, `n` | empty |
| `0x34` | `AUTH_OPEN` | verifier to witness | `session`, `prover` | empty |
| `0x35` | `OPEN_ACK` | witness to verifier | `session`, `prover`, `witness`, `status`, `reason` | empty |
| `0x3f` | `REJECTED` | witness to sender | `witness`, `reason` | empty |

Value rules: party ids match `^[a-z][a-z0-9-]{0,19}$`. `act_id` is `<signer>:<seq>` and `session` is `<verifier>:<seq>`, with `seq` a decimal integer of 1 to 10 digits. `n`, `rx_seq` and `conflicts` are non-negative integers (`rx_seq` may be `null`). `status` and `reason` are the values named in the flow requirements; `reason` is `null` unless the status is `REJECTED`. In every answer that has `n`, the witness sets it to the request's `n` (REQ-WIT-12, D-SLC-19).

**One codec.** The types, constants, encoder, decoder, validation and the byte-equality function live once, in `packages/link/src/messages.ts`, exported by `@chitpad/link`. The witness and the client both import them from there. Neither package keeps a copy (D-SLC-04).

Signing and authentication use different types on purpose. If authentication were "sign this challenge", a dishonest verifier could choose a challenge that reads as a contract.

A witness answers an authenticated frame whose body is invalid, or whose type it does not handle, with `REJECTED` and reason `BAD_BODY` or `UNKNOWN_TYPE`. A client treats an answer with an invalid body, an unexpected type, or ids that do not echo its request as no answer from that witness.

**Acceptance Criteria:**
```gherkin
Scenario Outline: Invalid body is rejected with an authenticated answer
  Given an enrolled person who sends a correctly tagged ASSENT frame whose body is <defect>
  When the witness handles it
  Then the witness returns a tagged REJECTED frame with reason "BAD_BODY" within 1 second
  And no act is recorded

  Examples:
    | defect                                                  |
    | 3 bytes long                                            |
    | meta_len of 5,000                                       |
    | meta_len larger than the body                           |
    | meta that is not JSON                                   |
    | meta that is a JSON array                               |
    | meta of 4,096 bytes of nested "[" characters            |
    | meta missing "counterparty"                             |
    | meta with an extra key "note"                           |
    | act_id "alice:" with no sequence                        |
    | signer "Alice" with an uppercase letter                 |

Scenario: Unknown type
  Given an enrolled person who sends a correctly tagged frame of type 0x55
  When the witness handles it
  Then the witness returns a tagged REJECTED frame with reason "UNKNOWN_TYPE"

Scenario: Encode and decode round trip for every type
  Given a valid message of each of the 13 types
  When it is encoded and decoded
  Then the decoded meta and doc equal the originals
```

### REQ-WIT-03: Witness node
**Type:** Functional
**Priority:** Must

`chitpad-witness serve --id <id> --data-dir <dir> --port <n> --padmgr-dir <dir>` serves two routes on `127.0.0.1` and prints the same ready line as the pad manager (REQ-PAD-04). The port rule of REQ-PAD-04 applies: a `--port` that `fetch` refuses is exit code 2, and with `--port 0` the node binds again (D-SLC-08). It applies the request checks of REQ-PAD-08 to both routes. They are made by the Node adapter (`src/node/server.ts`), which knows the bound port, before the body is read and before `handle` is called; `handle` assumes they have been made and does not repeat them. A port to another runtime must make the same checks in its own adapter, with that runtime's expected host, before it calls `handle` (D-SLC-07). `--padmgr-dir` is the data directory of the witness's own pad manager: for every pad request the node reads that directory's `endpoint.json` and follows the caller rule of REQ-PAD-10 (D-SLC-06). A relative `--padmgr-dir` is resolved once, when the command starts (D-SLC-07). Before it binds its port it takes `witness.lock` (REQ-WIT-11).

**One parse of the request target (D-SLC-19, lane G).** A request target that does not begin with `/`, or that begins with `//`, is answered 404 `NOT_FOUND` before any other check. Any other target is parsed once, as `new URL('http://127.0.0.1' + target)`; that object's `pathname` is what the content-type door, the lock check of REQ-WIT-11 and the routing all use, and the `Request` handed to `handle` is built from the same object. So `*/v1/frames` and `//v1/frames` get 404, and `/v1/x/../frames` meets the door (415 with a wrong content type) and the lock check (503 `WITNESS_LOCKED`) exactly as `/v1/frames` does.

**What the tests do not cover (lane H2).** The tests send `*/v1/frames`, `//v1/frames` and `/v1/x/../frames`. No test sends a target with a backslash or a percent-encoded segment (for example `%2e%2e` or `%2F`), so how such a target reaches the door, the lock check and the router is not shown by a test.

```gherkin
Scenario Outline: One parse of the request target
  Given a running witness node <condition>
  When a POST with request target <target> arrives
  Then the answer is <status>

  Examples:
    | target          | condition                          | status                 |
    | */v1/frames     | with nothing changed               | 404                    |
    | //v1/frames     | with nothing changed               | 404                    |
    | /v1/x/../frames | and a content type of text/plain   | 415                    |
    | /v1/x/../frames | whose witness.lock names another live process | 503 WITNESS_LOCKED |
```

The witness logic lives in `packages/witness/src/core/` as a function with the Web-standard shape `handle(request: Request, ports): Promise<Response>`. It uses no Node API. It reaches the outside through three injected ports: the pad port (send and receive on a link, implemented by HTTP calls to the pad manager), the record store (get and put by key), and the enrollment table (link id to person, person to link id). `packages/witness/src/node/` holds the Node adapter: the HTTP server, a file-backed record store, and the command line. This split is what lets the logic move to Cloudflare Workers later.

Handling of `POST /v1/frames`:

1. Refuse a body over `MAX_AUTH_BYTES + 16` with 413 before buffering more. A sender that is still writing can see the connection close instead of the 413. Either is a correct refusal; in both, nothing is recorded and no pad request is made (D-SLC-08).
2. `peekHeader`. Look up the link id in the enrollment table; unknown is 404 `UNKNOWN_LINK`.
3. Ask the pad port to receive the frame. Map failures per the API contract below.
4. The sender is the person enrolled on that link. Dispatch on type (REQ-WIT-05 to REQ-WIT-08).
5. Make any new record durable in the record store.
6. Ask the pad port to send the reply on the same link. Return it.

**An unread body ends the connection** (D-SLC-09, D-SLC-10). A request *announces a body* when it carries a `Transfer-Encoding` header, whatever its value, or a `Content-Length` above zero. Sometimes the node answers such a request without having read that body to its end. This holds for any method and any path. The answer then carries `Connection: close`, and the node closes the connection once the answer is sent. That covers the 413 of step 1; the refusals at the door of REQ-PAD-08; the 503 `WITNESS_LOCKED` of REQ-WIT-11; every answer to a method other than `POST`, whose body the node never reads (a 405 `METHOD_NOT_ALLOWED`, a 404, or `GET /health` sent with a body); and a 500 `INTERNAL` sent before the body was read to its end. An answer to a request that announces no body keeps the connection, and so does one whose body was read in full, which today means a `POST` within the limit. The node never leaves a kept-alive connection with an unread body on it.

Step 5 comes before step 6: a witness never acknowledges what it has not stored. A received `gap_slices` above zero is logged as one JSON line on stdout: `{"event":"gap","link_id":"...","slices":n}`.

A witness spends a slice of its own to answer a frame that passed tag verification, and otherwise only for the stale notice of REQ-LNK-15, whose cost is bounded (ledger C-15). Every other failure is answered with an untagged HTTP error, which costs no pad.

**Acceptance Criteria:**
```gherkin
Scenario: Health
  When GET /health is called on a running witness w1
  Then the response is 200 with JSON { "status": "ok", "witness": "w1" }

Scenario: Unauthenticated input costs the witness at most one slice
  Given a witness whose link with alice reports tx_next = T
  When 100 frames with invalid tags are posted
  Then every response is an HTTP error with a JSON body and the link still reports tx_next = T
  When 100 replays of an old valid frame are then posted
  Then every response is 200 with the same stale notice frame
  And the link reports tx_next = T + 1

Scenario Outline: An answer that leaves the body unread closes the connection
  Given a running witness node <node>
  When <request> is written on a raw socket to 127.0.0.1:<port>, with no "Connection" header, and the socket is left open
  Then the answer is <answer> with the header "Connection: close"
  And the node closes the socket within 5 seconds

  Examples:
    | node | request | answer |
    | as started by the tests | POST /v1/frames, Host 127.0.0.1:<port>, Content-Type application/octet-stream, Content-Length 99999999, no body bytes | 413 BODY_TOO_LARGE |
    | as started by the tests | POST /v1/frames, Host evil.example, Content-Type application/octet-stream, Content-Length 5000, no body bytes | 403 FORBIDDEN |
    | as started by the tests | POST /v1/frames, Host 127.0.0.1:<port>, Content-Type text/plain, Content-Length 5000, no body bytes | 415 UNSUPPORTED_MEDIA_TYPE |
    | as started by the tests | POST /v1/frames, Host evil.example, Content-Type application/octet-stream, Transfer-Encoding chunked, no Content-Length, no chunk | 403 FORBIDDEN |
    | given a lock whose holds() returns false | POST /v1/frames, Host 127.0.0.1:<port>, Content-Type application/octet-stream, Content-Length 10, no body bytes | 503 WITNESS_LOCKED |
    | as started by the tests | PUT /v1/frames, Host 127.0.0.1:<port>, Content-Type application/octet-stream, Content-Length 5, body "abcde" | 405 METHOD_NOT_ALLOWED |
    | as started by the tests | GET /health, Host 127.0.0.1:<port>, Content-Length 5, body "abcde" | 200 |

Scenario Outline: An answer with nothing unread keeps the connection
  Given a running witness node as started by the tests
  When <request> is written on a raw socket to 127.0.0.1:<port>, with no "Connection" header
  Then the answer is <answer> without a "Connection: close" header
  And the socket is still open 5 seconds later

  Examples:
    | request | answer |
    | GET /health, Host 127.0.0.1:<port>, no body | 200 |
    | GET /health, Host evil.example, no body | 403 FORBIDDEN |
    | POST /v1/frames, Host 127.0.0.1:<port>, Content-Type application/octet-stream, Content-Length 1, body one zero byte | the HTTP error that handle gives a malformed frame |

Scenario: Witness refuses a cross-site request
  Given a running witness whose link with alice reports rejects = R
  When a frame is posted to it with the header "Origin: http://evil.example"
  Then the response is 403 FORBIDDEN with no Access-Control header
  And the witness's pad manager received no request and the link still reports rejects = R

Scenario: The witness reaches its pad manager through the endpoint file
  Given a witness node started with --padmgr-dir D that has handled a frame
  When the pad manager on D is restarted, on another port and with new tokens
  Then the next frame posted to the witness is handled normally

Scenario Outline: Pad manager refusals map to witness responses
  Given the pad port answers the witness's <call> call with <pad manager answer>
  When a frame on an enrolled link is posted to the witness
  Then the witness responds <witness response>

  Examples:
    | call    | pad manager answer                       | witness response             |
    | receive | 409 CLONE_DETECTED with an alarm frame   | 200 with that frame as body  |
    | receive | 409 CLONE_DETECTED without an alarm frame | 423 LINK_NOT_ACTIVE          |
    | receive | 409 PEER_ALARM                           | 423 LINK_NOT_ACTIVE          |
    | receive | 423 ERASED_SLICE                         | 423 LINK_NOT_ACTIVE          |
    | receive | 423 LINK_NOT_ACTIVE                      | 423 LINK_NOT_ACTIVE          |
    | receive | 404 UNKNOWN_LINK                         | 503 PADMGR_UNAVAILABLE       |
    | receive | 500 INVALID_STATE                        | 503 PADMGR_UNAVAILABLE       |
    | receive | 500 INTERNAL                             | 503 PADMGR_UNAVAILABLE       |
    | receive | no connection                            | 503 PADMGR_UNAVAILABLE       |
    | receive | 409 STALE_COUNTER with a notice frame    | 200 with that frame as body  |
    | receive | 409 STALE_COUNTER without a notice frame | 409 STALE_COUNTER            |
    | receive | 409 STALE_NOTICE                         | 409 STALE_NOTICE             |
    | receive | 409 NOTICE_REFUSED                       | 409 NOTICE_REFUSED           |
    | send    | 507 PAD_EXHAUSTED                        | 507 PAD_EXHAUSTED            |

Scenario: Witness logic is portable
  Given the repository at HEAD
  When "npm run lint:core" runs
  Then it reports no CORE-IMPORT or CORE-GLOBAL finding under packages/witness/src/core/
```

### REQ-WIT-04: Enroll
**Type:** Functional
**Priority:** Must

Enrollment of person P with witness W:

1. In person, the two run `chitpad-provision --a P --b W ...` and each takes one output directory (`pad-manager.md`). Ledger A-08 covers what software cannot check here.
2. W's operator runs `chitpad-witness enroll --data-dir <dir> --padmgr-dir <dir> --pad-dir <dir>`. It registers the pad with W's pad manager and adds `{person, link_id}` to W's enrollment table, taking the person's id from the pad manager's response. A person has one current link per witness, and replacement is by epoch only: a link with a higher epoch replaces the current one, and the witness then answers frames on the earlier link with 404 `UNKNOWN_LINK`; enrolling the current link again changes nothing and exits 0; a link with a lower epoch is refused with exit code 1 and `OLDER_EPOCH` on stderr, and the table is unchanged. The epoch is the integer after the last `.` of the link id.
3. P runs `chitpad link add --pad-dir <dir> [--url <witness url>]`, which registers the pad with P's pad manager and records the witness's link id in `client.json`. `--url` is the base URL of that witness's node. If given, it must be an absolute `http:` URL, checked before any request (else exit 2), and it sets the witness's URL. If omitted, the URL already in `client.json` for that witness is kept; if there is none, the command exits 2 and asks for `--url`. The same epoch rule applies as at the witness (a lower epoch: exit 1 with `{"error":"OLDER_EPOCH"}`, configuration unchanged).

   Both `chitpad-witness enroll` and `chitpad link add` can be run again after any failure. Registering a directory that is already registered returns the existing link (REQ-PAD-05), so a run that registered the pad and then failed is completed by repeating it.
4. P runs `chitpad enroll-confirm`. The client takes the next sequence of kind `hello` and makes it durable before building any frame (as for the act and session sequences); that value is `n` for this run, for all five witnesses and for the one retry, and is never used again (D-SLC-15). The `hello` sequence counts 1 as already used: a missing `seq.json`, or one without the key `hello`, reads `hello` as 1, so the first value a client ever sends is 2. Every client before D-SLC-15 sent `n = 1` and kept no `hello` (D-SLC-17). For each configured witness the client sends `HELLO {n}` and accepts only a `HELLO_ACK` whose `n` equals this run's value and that names that witness; any other answer is `BAD_ECHO`. A verified `HELLO_ACK` shows that the next slice of each half matches in the two copies and that both directions work. The client records the witness as enrolled.

`enroll-confirm` exits 0 only when all five witnesses are enrolled. The same `HELLO` exchange is the direct authentication between two parties who share a link: the requester learns that the answer was built by a holder of the peer's copy and, if that holder follows the protocol, after this run's `HELLO` (ledger C-16). That holds while `seq.json` is never rolled back or deleted (ledger A-04, D-SLC-17). In the slice only the person sends `HELLO`; a witness never challenges a person, so the responder's side is not claimed.

**Why `n` must be new in every run** (D-SLC-15, G1). A link frame carries its sender's own last frame as `prev` (REQ-LNK-09), not the frame it answers, so nothing else binds an answer to its request. With the same `n` every run, an answer that the network withheld from one run can be delivered in a later run and is accepted: its counter is still at or above `rx.next`, and its tag verifies. `n` need not be unpredictable against the network: an honest witness builds an answer for a value only after accepting a tagged `HELLO` carrying it, and the client builds that `HELLO` only once. A holder that does not follow the protocol (a corrupt witness or a clone) can build an answer for the next value in advance, since `n` is the last value plus one. That gains it only a false "enrolled", which a corrupt witness can give anyway by answering (D-SLC-17).

**Acceptance Criteria:**
```gherkin
Scenario: Enrollment round trip
  Given pads provisioned for alice with each of w1 to w5 and registered on both sides
  When alice runs "chitpad enroll-confirm"
  Then the output lists 5 witnesses with enrolled true and the exit code is 0
  And each of alice's links reports tx_next = 1 and rx_next = 1

Scenario: Mismatched pad copies fail enrollment
  Given alice's copy of the pad with w2 has one byte of slice 0 of b2a.pad changed
  When alice runs "chitpad enroll-confirm"
  Then w2 is listed with enrolled false and the exit code is 1

Scenario: An answer withheld from one enrollment check does not answer the next
  Given alice runs "chitpad enroll-confirm" while every answer from w1 is withheld from her client
  And w1 received and answered both of her attempts, and the bodies of its answers are kept
  When alice runs "chitpad enroll-confirm" again, her frames to w1 are not delivered, and w1's first kept answer is returned to her with status 200
  Then w1 is listed with enrolled false and hint "BAD_ECHO", and the exit code is 1

Scenario: The HELLO value is persisted before use and never repeats
  Given alice's client has run "chitpad enroll-confirm" twice
  Then the two runs sent HELLO with different values of n, the second greater than the first
  And seq.json held each value before the first HELLO frame of its run was built
  And a seq.json without the key "hello", or no seq.json at all, is read as hello 1, so the first HELLO sends n = 2
  And a seq.json whose "hello" is not a non-negative integer exits 2

Scenario: An answer held back before the upgrade does not answer the first run after it
  Given w1's answer to a HELLO with n = 1, which every client before D-SLC-15 sent, was withheld from alice and kept
  And alice's seq.json is the pre-upgrade file {"act": A, "session": S}, with no "hello"
  When alice runs "chitpad enroll-confirm", her frames to w1 are not delivered, and the kept answer is returned to her with status 200
  Then the run sent n = 2, and w1 is listed with enrolled false and hint "BAD_ECHO", and the exit code is 1

Scenario: An earlier epoch does not replace a later one
  Given alice is enrolled at w1 on link "alice.w1.2"
  When w1's operator runs "chitpad-witness enroll" with the pad directory of link "alice.w1.1"
  Then it exits 1 and stderr contains "OLDER_EPOCH"
  And w1 still maps alice to "alice.w1.2"

Scenario: link add can be repeated after a failure
  Given client.json has no entry for w1
  And "chitpad link add" for w1's pad directory was run without --url and exited 2
  When it is run again with --url set to w1's address
  Then it exits 0 and client.json lists w1 with that url and the pad's link id

Scenario: A malformed witness URL is refused before anything is registered
  When "chitpad link add" is run with --url "not a url"
  Then it exits 2 and the pad manager received no request

Scenario: Unenrolled link is refused
  Given a correctly formed frame on link id "mallory.w1.1" that w1 has never enrolled
  When it is posted to w1
  Then the response is 404 UNKNOWN_LINK
```

### REQ-WIT-05: Authenticate to a stranger through witnesses
**Type:** Functional
**Priority:** Must

Bob (verifier) wants to know that the party he is dealing with is the person enrolled as `alice` (prover).

Rewritten by D-SLC-19 (lane A): a witness accepts an assertion only for a session the verifier has opened with it first, so an assertion made before Bob opened the session, by anyone who held Alice's pad then, does not authenticate.

1. Bob runs `chitpad auth-open --prover alice`. The client takes the next session sequence, **persists it before use**, records the session as open in `sessions.json` (durable), and only then sends `AUTH_OPEN {session, prover}` to each witness. A witness, with S the sender and K the link the frame arrived on, answers `OPEN_ACK`:
   - `REJECTED`, reason `BAD_SESSION`, when `session` does not start with `S:`;
   - `REJECTED`, reason `UNKNOWN_PROVER`, when `prover` is not enrolled;
   - `OPENED` after writing the record `session/K/<session>` = `{"state":"OPEN","prover":P}`, durable, when there is none;
   - `OPENED`, writing nothing, when that record is `OPEN` for the same prover (a retry);
   - `REJECTED`, reason `SESSION_EXISTS`, for any other record.

   The client counts an `OPEN_ACK` whose `session`, `prover` and `witness` echo the request. It prints `session`, `opened` (the number of `OPENED`), the witness rows and `suspect_clone`, and exits 0 when `opened >= Q_AUTH`, else 1. The session stays open locally either way. Bob passes the session id to Alice by any channel.
2. Alice runs `chitpad auth-assert --verifier bob --session bob:<seq>`. The client takes `n` (REQ-WIT-12) and sends `AUTH_ASSERT {session, prover, verifier, n}` to each witness. A witness first checks, as before, that `prover` is the sender (`NOT_SENDER`), that `session` starts with `<verifier>:` (`BAD_SESSION`) and that `verifier` is enrolled (`UNKNOWN_VERIFIER`). It then reads the record `session/V/<session>`, where V is the verifier's current link id, with S the sender and L the link the frame arrived on:
   - `OPEN` for prover S: it writes `{"state":"ASSERTED","prover":S,"prover_link":L}`, durable, and answers `RECORDED`;
   - `ASSERTED` for prover S and `prover_link` L: `RECORDED`, writing nothing;
   - anything else, or no record: `REJECTED`, reason `NOT_OPEN`, writing nothing.

   The answer is `AUTH_ACK` with the request's `n`. The command exits 0 when at least `Q_AUTH` witnesses answered `RECORDED`.
3. Bob runs `chitpad auth-check --session bob:<seq>`. The client takes `n` and sends `VOUCH_REQ {session, prover, n}` to each witness. A witness reads the record `session/K/<session>`, K being the link the request arrived on. It answers `VOUCH` with status `ASSERTED` only when the record names this prover, the prover's current link id equals its `prover_link`, and either:
   - the record is `ASSERTED`: the witness first writes `{"state":"VOUCHED", ..., "n":n}`, durable; or
   - the record is `VOUCHED` with this same `n`: a retry inside the run, writing nothing.

   Otherwise it answers `NO_ASSERTION` and writes nothing. Each assertion is vouched for in one run of `auth-check` only.
4. The result is `AUTHENTICATED` when at least `Q_AUTH` witnesses answered `ASSERTED` for a session that is open at this client. The client then closes the session. Otherwise `NOT_AUTHENTICATED`. A closed or unknown session is always `NOT_AUTHENTICATED`. The client decides that from its own `sessions.json` without contacting any witness, so no pad is spent and no `n` is taken; the output then has `reason` `"SESSION_NOT_OPEN"`, `vouches` 0 and an empty `witnesses` list.

The session id stays `<verifier>:<seq>` from the client's durable sequence and needs no unpredictability: only a holder of the verifier's pad copy can open it at a witness (C-03). The record is keyed by the verifier's link id, so a re-enrolled verifier never meets an old record; the records under the earlier key `auth/<prover>/<session>` are never read again. Each authentication costs one slice in each direction on each of the verifier's five witness links more than before (`AUTH_OPEN` and `OPEN_ACK`).

Limit (ledger R-07): this proves Alice asserted this session for Bob after Bob opened it. It does not bind any later traffic to Alice.

**Acceptance Criteria:**
```gherkin
Scenario: Successful authentication
  Given alice and bob enrolled with w1 to w5
  When bob opens a session, alice asserts it, and bob checks it
  Then bob's result is "AUTHENTICATED" with vouches 5 and exit code 0

Scenario: Nobody asserted
  Given bob has opened a session that alice never asserted
  When bob checks it
  Then the result is "NOT_AUTHENTICATED" with vouches 0 and exit code 1

Scenario: A session cannot be reused
  Given a session that bob has already checked with result "AUTHENTICATED"
  When bob checks the same session again
  Then the result is "NOT_AUTHENTICATED"

Scenario: A closed session's output is complete
  Given a session that bob has already checked with result "AUTHENTICATED"
  When bob checks the same session again
  Then the output has result "NOT_AUTHENTICATED", reason "SESSION_NOT_OPEN", vouches 0, an empty witnesses list and an empty suspect_clone list

Scenario: An assertion is not a signature
  Given alice has asserted session "bob:7"
  When bob sends ATTEST_REQ for act_id "alice:7" to every witness
  Then every witness answers status "NO_RECORD"

Scenario: Only the named verifier gets the vouch
  Given alice has asserted session "bob:7" naming verifier bob
  When a third enrolled person sends VOUCH_REQ for session "bob:7"
  Then the witness answers status "NO_ASSERTION"

Scenario Outline: Authentication decision
  Given <asserted> witnesses answer ASSERTED and the rest answer NO_ASSERTION or do not answer
  When the decision function runs for an open session
  Then the result is <result>

  Examples:
    | asserted | result            |
    | 5        | AUTHENTICATED     |
    | 3        | AUTHENTICATED     |
    | 2        | NOT_AUTHENTICATED |
    | 0        | NOT_AUTHENTICATED |

Scenario: Opening a session
  Given alice and bob enrolled with w1 to w5
  When bob runs "chitpad auth-open --prover alice"
  Then it exits 0 with session "bob:<seq>", opened 5, and every witness row has result "OPENED"
  And each witness holds the record session/<bob's link id>/bob:<seq> in state OPEN for alice

Scenario: An assertion before the session is opened is refused
  Given bob's next session id is "bob:<k>" and bob has not opened it
  When alice runs "chitpad auth-assert --verifier bob --session bob:<k>"
  Then it exits 1 with recorded 0, and every witness row has result "REJECTED" and reason "NOT_OPEN"
  And no witness has written a record

Scenario: Opening twice is answered the same
  Given a witness holds session "bob:7" in state OPEN for alice on bob's link
  When the same AUTH_OPEN for "bob:7" and alice arrives again
  Then the witness answers OPENED and writes nothing
  And an AUTH_OPEN for "bob:7" naming carol is answered REJECTED with reason "SESSION_EXISTS"

Scenario: Opening is refused for another verifier's session or an unknown prover
  Given bob is the sender of an AUTH_OPEN
  When its session is "carol:7", or its prover is a party that is not enrolled
  Then the witness answers REJECTED with reason "BAD_SESSION", or "UNKNOWN_PROVER", and writes nothing

Scenario: A vouch is given for one run only
  Given alice asserted bob's open session at w1 and bob's auth-check run with n = 40 got ASSERTED from w1
  When w1 receives VOUCH_REQ for the same session with n = 41
  Then w1 answers NO_ASSERTION

Scenario: The run's own retry still gets the vouch
  Given w1 answered ASSERTED to VOUCH_REQ with n = 40 and the answer was lost
  When w1 receives VOUCH_REQ for the same session with n = 40 again
  Then w1 answers ASSERTED with n 40

Scenario: An assertion does not survive the prover's re-enrollment
  Given alice asserted bob's open session at w1 on link alice.w1.1
  And alice has since been re-enrolled at w1 on link alice.w1.2
  When bob sends VOUCH_REQ for that session
  Then w1 answers NO_ASSERTION

Scenario: A re-enrolled verifier does not meet an old session
  Given w1 holds session "bob:7" in state VOUCHED under bob's link bob.w1.1
  And bob has been re-enrolled at w1 on link bob.w1.2 with a fresh seq.json
  When bob sends AUTH_OPEN for "bob:7" and alice on bob.w1.2
  Then w1 answers OPENED
```

### REQ-WIT-06: Sign
**Type:** Functional
**Priority:** Must

Alice runs `chitpad sign --counterparty bob --doc <file>`. The client takes the next act sequence, persists it before use, forms `act_id = alice:<seq>`, and sends `ASSENT {act_id, signer, counterparty}` with the document to each witness.

A witness handles `ASSENT` as follows. Records are keyed by `act_id`.

| Condition | Action | `ASSENT_ACK` status |
|---|---|---|
| `signer` is not the sender, `act_id` does not start with `<signer>:`, `counterparty` equals `signer`, or `counterparty` is not enrolled at this witness | none | `REJECTED`, reason `NOT_SENDER`, `BAD_ACT_ID`, `SELF_COUNTERPARTY` or `UNKNOWN_COUNTERPARTY` |
| No record for `act_id` | Store signer, counterparty, the document bytes, the next `rx_seq`, the link id and frame counter, and an informational wall-clock time | `RECORDED` |
| Record exists with the same counterparty and byte-identical document | none | `DUPLICATE` (same `rx_seq`) |
| Record exists and differs | Increment the record's `conflicts`. The first record stands. | `CONFLICT` |

`rx_seq` is the witness's own count of records. It starts at 1. The witness increments it and makes the new value durable before it writes the record, so a crash leaves a gap and never a repeat. One witness node per data directory is enforced by REQ-WIT-11. `DUPLICATE` and `CONFLICT` carry the existing record's `rx_seq`; `REJECTED` and `NO_RECORD` carry `null`.

The command prints the act id and each witness's result, and reports `recorded = k` (witnesses that answered `RECORDED` or `DUPLICATE`). It exits 0 when `k >= Q_CONFIRM`. The signer's view is informational; what counts is what the counterparty can collect.

A witness answers `DUPLICATE` to the same act and document, and the client's one retry inside a command uses that. After the command has ended, or after a crash, the client cannot send the same act again: every run of `sign` takes a new act id and no option names an old one, so a signing that reached fewer than `Q_CONFIRM` witnesses stays below the threshold.

**Acceptance Criteria:**
```gherkin
Scenario: Signing with all witnesses up
  Given alice and bob enrolled with w1 to w5
  When alice signs a 2,000-byte document for bob
  Then the output has recorded 5 and the exit code is 0
  And each witness holds one record for the act with that exact document

Scenario: Re-sending the same act is idempotent
  Given w1 has recorded act "alice:1" with document D
  When alice sends ASSENT for "alice:1" with document D again
  Then w1 answers "DUPLICATE" with the same rx_seq and still holds one record

Scenario: Same act id with a different document
  Given w1 has recorded act "alice:1" with document D
  When alice sends ASSENT for "alice:1" with document D2
  Then w1 answers "CONFLICT" and its record still holds D with conflicts 1

Scenario Outline: Assent that the witness must refuse
  Given alice sends ASSENT with <defect>
  When the witness handles it
  Then the answer is ASSENT_ACK with status "REJECTED" and reason <reason> and nothing is recorded

  Examples:
    | defect                         | reason               |
    | signer "bob"                   | NOT_SENDER           |
    | act_id "bob:1"                 | BAD_ACT_ID           |
    | counterparty "alice"           | SELF_COUNTERPARTY    |
    | counterparty "carol" (unknown) | UNKNOWN_COUNTERPARTY |

Scenario: Act sequence is persisted before use
  Given alice's client crashes after persisting act sequence 4 and before sending anything
  When alice signs again
  Then the new act id is "alice:5"
```

### REQ-WIT-07: Verify (collect receipts)
**Type:** Functional
**Priority:** Must

A receipt is a witness's authenticated `ATTESTATION` to the counterparty. Bob runs `chitpad verify --signer alice --act alice:<seq> [--doc <file>] [--out <file>]`. The client sends `ATTEST_REQ` to each witness.

A witness answers `ATTESTATION` with status `RECORDED` and the stored document when it holds the act and the requester is that act's signer or counterparty. In every other case it answers `NO_RECORD`. (The answer is the same whether the act does not exist or the requester is not a party, so nothing leaks to outsiders. In a `NO_RECORD` answer the `counterparty` field holds the requester's id and means nothing.)

Per-witness outcome at the client:

| Outcome | Condition |
|---|---|
| `RECORDED` | Authenticated `ATTESTATION`, status `RECORDED`, `act_id`, `signer` and `n` echo the request (`n`: REQ-WIT-12, D-SLC-19), and this client's party is that signer or the answer's `counterparty` |
| `NO_RECORD` | Authenticated `ATTESTATION`, status `NO_RECORD`, `act_id`, `signer` and `n` echo the request |
| `UNREACHABLE` | Anything else: no response, an HTTP error, a frame that fails verification, an invalid body. The unauthenticated error code, if any, is shown as a hint and is not evidence. |

Decision: group the `RECORDED` outcomes by document, **comparing documents byte for byte**. If `--doc` is given, only the group equal to that file counts; otherwise the largest group counts. The result is `CONFIRMED` when the counted group has at least `Q_CONFIRM` witnesses, otherwise `PENDING`. `conflict_seen` is true when there is more than one group or any answer has `conflicts > 0`. The output gives the result, `receipts = k` (size of the counted group) and every witness's outcome. With `--out`, the counted document is written to that file when the result is `CONFIRMED`. Exit code 0 only for `CONFIRMED`.

**No digest ever stands in for a document** (REQ-WIT-10). A receipt carries the whole document because, without hardness, nothing shorter can bind to it.

**Acceptance Criteria:**
```gherkin
Scenario: Verification after signing
  Given alice has signed document D for bob with all witnesses up
  When bob runs verify with --out F
  Then the result is "CONFIRMED" with receipts 5, conflict_seen false, exit code 0
  And file F is byte-identical to D

Scenario: A third party learns nothing
  Given alice has signed act "alice:1" for bob
  When a third enrolled person sends ATTEST_REQ for "alice:1"
  Then every witness answers status "NO_RECORD" with an empty document

Scenario Outline: Confirmation decision
  Given witness outcomes <outcomes>
  When the verify decision runs with claimed document D (or none where stated)
  Then the result is <result> with receipts <k> and conflict_seen <conflict>

  Examples:
    | outcomes                                              | result    | k | conflict |
    | D, D, D, D, D                                         | CONFIRMED | 5 | false    |
    | D, D, D, NO_RECORD, UNREACHABLE                       | CONFIRMED | 3 | false    |
    | D, D, D, X, UNREACHABLE                               | CONFIRMED | 3 | true     |
    | D, D, NO_RECORD, NO_RECORD, UNREACHABLE               | PENDING   | 2 | false    |
    | D, D, X, X, X (claimed D)                             | PENDING   | 2 | true     |
    | D, D, X, X, X (no claimed document)                   | CONFIRMED | 3 | true     |
    | UNREACHABLE x 5                                       | PENDING   | 0 | false    |

Scenario: Documents differing in one byte are different
  Given three witnesses return D and two return D with its last byte changed
  When the verify decision runs with no claimed document
  Then the result is "CONFIRMED" with receipts 3 and conflict_seen true
```

### REQ-WIT-08: Dispute
**Type:** Functional
**Priority:** Must

Either party of an act runs `chitpad dispute --signer alice --act alice:<seq> --doc <file>`. The question is: did `alice` assent to exactly this document under this act id? The client sends `ATTEST_REQ` to each witness, as in REQ-WIT-07.

Per-witness outcome: `MATCH` (a `RECORDED` answer whose document is byte-identical to `--doc`), `DIFFERENT` (a `RECORDED` answer with another document), `NO_RECORD`, or `UNREACHABLE`. Let `A` be the number of `MATCH` and `U` the number of `UNREACHABLE`.

| Verdict | Condition | Meaning |
|---|---|---|
| `UPHELD` | `A >= D_UPHOLD` | At least one honest witness received this document from the signer's pad. |
| `REFUTED` | `A + U < D_UPHOLD` | Even if every unreachable witness matched, the threshold could not be met. |
| `INCONCLUSIVE` | otherwise | Ask again when more witnesses are reachable. |

Exit code 0 only for `UPHELD`. The output gives the verdict, `A`, `U` and every witness's outcome.

The verdict is the querying party's own view (ledger R-06). A record made on a link that was later flagged `SUSPECT_CLONE` still counts (ledger R-11; decided, OQ-SLC-06).

**Acceptance Criteria:**
```gherkin
Scenario: Counterparty's claim is upheld
  Given alice signed document D for bob with all witnesses up
  When bob runs dispute with --doc D
  Then the verdict is "UPHELD" with match 5 and exit code 0

Scenario: Signer checks a document she never signed
  Given alice signed document D under act "alice:1"
  When alice runs dispute for act "alice:1" with a different document D2
  Then the verdict is "REFUTED" with match 0 and five outcomes "DIFFERENT"

Scenario Outline: Dispute decision
  Given <match> MATCH, <different> DIFFERENT, <none> NO_RECORD and <unreachable> UNREACHABLE outcomes
  When the dispute decision runs
  Then the verdict is <verdict>

  Examples:
    | match | different | none | unreachable | verdict      |
    | 5     | 0         | 0    | 0           | UPHELD       |
    | 3     | 0         | 1    | 1           | UPHELD       |
    | 2     | 0         | 3    | 0           | UPHELD       |
    | 2     | 1         | 0    | 2           | UPHELD       |
    | 1     | 0         | 3    | 1           | INCONCLUSIVE |
    | 0     | 0         | 3    | 2           | INCONCLUSIVE |
    | 0     | 0         | 0    | 5           | INCONCLUSIVE |
    | 1     | 0         | 4    | 0           | REFUTED      |
    | 1     | 1         | 3    | 0           | REFUTED      |
    | 0     | 0         | 4    | 1           | REFUTED      |
    | 0     | 1         | 4    | 0           | REFUTED      |
```

### REQ-WIT-09: Client request policy
**Type:** Functional
**Priority:** Must

For each witness in a command the client: asks its pad manager for the request frame, posts it to the witness with a 5,000 ms timeout, and hands the response body to its pad manager.

- It makes **at most one retry per witness per command**, with a new frame, and only after a timeout, a network error, HTTP 409 `STALE_COUNTER`, or an HTTP 5xx. It does not retry after 400, 401, 404 or 423.
- A 200 answer may be a stale notice (REQ-LNK-15). If the pad manager reports `STALE_NOTICE`, the client treats it as it treats `STALE_COUNTER`: the one retry is allowed. If the pad manager reports `CLONE_DETECTED` with an alarm frame, the client posts that alarm frame to the same witness once, ignores the answer, and makes no retry.
- If the client's own pad manager answers `STALE_COUNTER` with a notice frame while handling a witness's reply, the client posts that notice frame to the witness once and ignores the answer.
- Witnesses are contacted independently. One witness's failure never stops the others.
- A response that the pad manager reports as `PEER_ALARM` or `CLONE_DETECTED` marks that witness `UNREACHABLE` for the command, and the command's output names the link as `SUSPECT_CLONE`.
- Sequences (`act`, `session`, `hello`, `req`) live in `<data-dir>/seq.json`, written atomically and before use, with the same procedure as REQ-PAD-02. `req` is REQ-WIT-12's request value (D-SLC-19).
- The witness `fetch` sets `redirect: 'error'`: a redirect answer counts that witness `UNREACHABLE`, and the redirect's target is never contacted (D-SLC-19, CANON-0019).
- Client state is three files in `<data-dir>`: `client.json` (configuration), `seq.json` (sequences) and `sessions.json` (authentication sessions opened and not yet closed).
- `client.json` names the pad manager by its data directory, `padmgr_dir`, not by a URL, and the client follows the caller rule of REQ-PAD-10 (D-SLC-06). `padmgr_dir` must be a fully qualified path as REQ-PAD-10 defines it: on Windows a drive letter with a separator or a UNC path, on POSIX a leading `/`. Anything else, including a Windows path that begins with a single separator, is a configuration error (exit 2): a stored setting must not change meaning with the directory or the drive a command is run from (D-SLC-07, D-SLC-08). Every witness `url` in `client.json` and every `--url` must be exactly `http://127.0.0.1:<port>`: scheme `http`, the literal host `127.0.0.1`, an explicit port, and nothing else. Anything else, `localhost` included, is a configuration error (exit 2) raised before any request is made (D-SLC-05). A URL whose port `fetch` refuses (REQ-PAD-04) is such an error too (D-SLC-08).
- One client command runs at a time per data directory, enforced by `client.lock` (REQ-WIT-11).
- When the client cannot read the entropy class of a link a command uses, it writes `ENTROPY_CLASS_UNKNOWN_WARNING` (REQ-PRV-02) to stderr once and carries on.
- Every command prints exactly one JSON object on stdout, with the keys given under "Client commands". Human-readable progress and warnings go to stderr. Exit codes: 0 positive result, 1 negative result, 2 usage or configuration error, 3 the data directory is in use by another command.

**Acceptance Criteria:**
```gherkin
Scenario: A relative pad manager directory is refused
  Given client.json with padmgr_dir "padmgr"
  When any chitpad command is run
  Then it exits with code 2 and no request is made

Scenario Outline: A pad manager directory that is not fully qualified is refused on Windows
  Given a Windows system and client.json with padmgr_dir <value>
  When any chitpad command is run
  Then it exits with code 2 and no request is made

  Examples:
    | value            |
    | "/padmgr"        |
    | "\\padmgr"       |
    | "C:padmgr"       |
    | "padmgr"         |

Scenario Outline: A URL that is not loopback is refused
  Given <setting>
  When any chitpad command that contacts a witness is run
  Then it exits with code 2 and no request is made

  Examples:
    | setting                                                  |
    | client.json with a witness url "http://localhost:7201"   |
    | client.json with a witness url "http://192.168.1.5:7201" |
    | client.json with a witness url "https://127.0.0.1:7201"  |
    | client.json with a witness url "http://127.0.0.1"        |
    | client.json with a witness url "http://127.0.0.1:6000"   |

Scenario: An unreadable entropy label is announced
  Given a pad manager that answers GET /v1/links with an error
  When alice runs a command that contacts witnesses
  Then stderr contains ENTROPY_CLASS_UNKNOWN_WARNING exactly, once

Scenario: A stale notice that proves a fork is acted on at once
  Given w1 answers alice's request with a stale notice that her pad manager reports as CLONE_DETECTED with an alarm frame
  When alice signs
  Then the client posts that alarm frame to w1 exactly once and sends w1 nothing else
  And the output lists the link with w1 under suspect_clone

Scenario: A harmless stale notice allows the one retry
  Given w1 answers alice's first request with a stale notice that her pad manager reports as STALE_NOTICE
  When alice signs
  Then the client sends w1 one more request with a new frame, and no third

Scenario: One retry after a lost reply
  Given a witness that records the first ASSENT and drops its reply once
  When alice signs
  Then that witness's result is "DUPLICATE" and alice's link with it reports tx_next advanced by 2

Scenario: No retry after an authentication failure
  Given a witness that answers 401 BAD_TAG
  When alice signs
  Then that witness is "UNREACHABLE" and alice's link with it reports tx_next advanced by 1

Scenario: One witness down does not block the rest
  Given w4 is not running
  When alice signs
  Then the output has recorded 4, w4 "UNREACHABLE", exit code 0, within 15 seconds
```

### REQ-WIT-10: No digests
**Type:** Security
**Priority:** Must

Wherever a conventional design would compare or transmit a hash of a document, chitpad compares or transmits the document. Core code contains no checksum, fingerprint or digest of any kind over documents, frames, pads or records. Equality of documents is equality of length and of every byte. (This comparison is over data the adversary may know; it does not need to be constant-time.)

**Acceptance Criteria:**
```gherkin
Scenario: Record store holds full documents
  Given a witness that has recorded a 2,000-byte document
  When its data directory is inspected
  Then it contains the 2,000 document bytes unchanged
  And "npm run lint:core" reports no finding
```

### REQ-WIT-11: One process per data directory
**Type:** Security
**Priority:** Must

The witness node and the client take locks with the procedure of REQ-PAD-04, through the shared package `@chitpad/local` (D-SLC-06).

- `chitpad-witness serve` takes `<data-dir>/witness.lock` before it binds its port and holds it until it stops. If it cannot, it exits with code 3. Before it handles each frame it checks that the lock still names its own process; if not, it answers 503 `WITNESS_LOCKED`, reads and writes no record, and stops serving.
- `chitpad-witness enroll` takes `<data-dir>/enroll.lock` for the duration of the command, and exits with code 3 if it cannot. It does not need `witness.lock`: an enrollment takes effect on a running node.
- Every `chitpad` command except `--help` takes `<data-dir>/client.lock` before it reads any state and releases it when it ends. If it cannot, it exits with code 3 and prints one JSON object `{"error":"CLIENT_BUSY"}`.

A lock left by a process that is gone is taken over. An empty lock is held, and is removed by hand (REQ-PAD-04).

"If it cannot" includes a lock that stays unavailable through a sharing error (`EPERM`, `EACCES` or `EBUSY`, as Windows reports a lock file that another process is removing or has open without sharing) on all 12 attempts of the procedure (REQ-PAD-04, D-SLC-13). That is exit code 3, with `{"error":"CLIENT_BUSY"}` for the client, never the operating system's error and never another exit code. A sharing error that ends within those attempts is not seen by the command at all. A witness node that cannot read its own `witness.lock` through 12 reads treats it as no longer naming itself: 503 `WITNESS_LOCKED`, and it stops serving.

With these locks, `rx_seq`, the act sequence and the session sequence leave a gap after a crash and never repeat, and a witness's first-record-wins rule (REQ-WIT-06) cannot be broken by a second node.

**Acceptance Criteria:**
```gherkin
Scenario: A second witness node on the same data directory refuses to start
  Given a running witness node on data directory D
  When a second witness node is started on D with another port
  Then the second exits with code 3 and the first keeps serving

Scenario: Enrollment works while the node runs, one at a time
  Given a running witness node on data directory D
  When two "chitpad-witness enroll" commands for different people are started at the same moment
  Then each either succeeds or exits with code 3
  And every one that succeeded is in the enrollment table afterwards

Scenario: Two client commands at once
  Given a "chitpad sign" command that is still running in data directory D
  When a second "chitpad sign" is started in D
  Then the second exits with code 3 and prints {"error":"CLIENT_BUSY"}
  And only one act sequence was taken

Scenario: Of several client commands started together, sequences never repeat
  When eight "chitpad auth-open" commands are started in one data directory at the same moment
  Then the session ids printed by those that did not exit with code 3 are all different
  And at least one did not exit with code 3
  And every one that exited with code 3 printed {"error":"CLIENT_BUSY"} and no session id

Scenario: A stale client lock does not block
  Given a client.lock naming a process that is not running
  When a chitpad command is run
  Then it runs normally

Scenario: A witness node whose lock was replaced stops recording
  Given a running witness node whose witness.lock is overwritten with the id of another live process
  When a correctly tagged ASSENT is posted to it
  Then the response is 503 WITNESS_LOCKED and no record is written
```

### REQ-WIT-12: Every counted answer carries this run's request value
**Type:** Security
**Priority:** Must

Added by D-SLC-19 (lane A, CANON-0005). A link frame does not name the request it answers, so an answer that a network adversary keeps back from one run is accepted by the pad manager in a later run. REQ-WIT-04 closed this for `HELLO` (D-SLC-15); this requirement closes it for every other answer the client counts.

1. `ATTEST_REQ`, `AUTH_ASSERT` and `VOUCH_REQ` carry `n`. The witness copies it into its answer (`ATTESTATION`, `AUTH_ACK`, `VOUCH`) and keeps no state for it. `AUTH_OPEN` carries none: its session id is itself a fresh durable value.
2. The client takes `n` from the sequence kind `req` in `seq.json` and makes it durable before the first frame of the run is built. It takes one value per run of `auth-assert`, `auth-check`, `verify` and `dispute`. The same value goes to all five witnesses and is reused by the one retry of REQ-WIT-09, and it is never reused across runs. A run that sends no frame takes none.
3. A `seq.json` without `req`, or no `seq.json`, reads `req` as 0, so the first value is 1. A `req` that is not a non-negative integer is a configuration error (exit code 2) for every command that takes a sequence value, before it sends a frame, as for the other keys. A command that takes none (`status`, `link add`, `auth-check` on a session that is not open) does not read `seq.json` (D-SLC-19 A-am3).
4. An answer whose `n` is not this run's value counts as no answer from that witness: `UNREACHABLE`, with `hint` `"BAD_ECHO"`.

`n` need not be unpredictable, by the argument of D-SLC-15 for `HELLO`. A witness that follows the protocol builds an answer for a value only after accepting a tagged request carrying it, which only a holder of the client's copy can build (C-03). The client builds requests for a value only after making it durable, and never again in another run.

**Acceptance Criteria:**
```gherkin
Scenario Outline: An answer with another run's n is not counted
  Given a run of <command> that took n = 9
  When one witness answers <answer> with every field as an honest witness would, except n = 8
  Then that witness is counted UNREACHABLE with hint "BAD_ECHO"

  Examples:
    | command     | answer      |
    | auth-assert | AUTH_ACK    |
    | auth-check  | VOUCH       |
    | verify      | ATTESTATION |
    | dispute     | ATTESTATION |

Scenario: One value per run, reused by the retry, durable first
  Given seq.json with req 4
  When a verify run times out on w1 and retries it once
  Then both ATTEST_REQ frames to w1, and the ATTEST_REQ to every other witness, carry n = 5
  And seq.json held req 5 before the first ATTEST_REQ frame was built
  And the next run of auth-check sends n = 6

Scenario: A missing req reads as 0
  Given a seq.json written before D-SLC-19, with the keys act, session and hello only
  When verify runs
  Then its requests carry n = 1
  And a seq.json whose "req" is "x" makes every command that takes a sequence value exit 2 without sending a frame

Scenario: A closed session takes no request value
  Given seq.json with req 4 and a session that bob has already closed
  When bob runs auth-check on it
  Then seq.json still holds req 4

Scenario: A redirect is not followed
  Given w1's configured URL is a stand-in that answers every request with 307 to a second listener
  When alice runs sign
  Then w1's row is UNREACHABLE and the second listener received 0 requests
```

### REQ-DRL-01: Drill, a witness lies
**Type:** Security
**Priority:** Must

The lying witness is a test program (`tests/support/byzantine-witness.ts`) that holds w3's real pads through a real pad manager and misbehaves on script. No fault switch exists in core code.

**Acceptance Criteria:**
```gherkin
Scenario: Liar alters the document in its receipt
  Given alice signed D for bob, and w3 answers ATTEST_REQ with D altered in one byte
  When bob runs verify with --doc D
  Then the result is "CONFIRMED" with receipts 4 and conflict_seen true and w3's outcome is "RECORDED" in a different group

Scenario: Liar denies in a dispute
  Given alice signed D for bob, and w3 answers ATTEST_REQ with NO_RECORD
  When bob runs dispute with --doc D
  Then the verdict is "UPHELD" with match 4

Scenario: Liar invents an act
  Given alice never signed act "alice:9", and w3 answers ATTEST_REQ for it with RECORDED and a document F
  When bob runs verify for "alice:9"
  Then the result is "PENDING" with receipts 1
  When bob runs dispute for "alice:9" with --doc F
  Then the verdict is "REFUTED" with match 1

Scenario: Liar stays silent
  Given w3 accepts frames and never answers
  When alice signs D for bob
  Then the output has recorded 4 and exit code 0
```

### REQ-DRL-02: Drill, a witness is offline
**Type:** Security
**Priority:** Must

**Acceptance Criteria:**
```gherkin
Scenario: One witness offline throughout
  Given w5 is not running
  When alice signs D for bob, bob verifies, and bob disputes with --doc D
  Then signing reports recorded 4, verify is "CONFIRMED" with receipts 4, and the verdict is "UPHELD" with match 4 and unreachable 1
```

### REQ-DRL-03: Drill, one witness lying and one offline together
**Type:** Security
**Priority:** Must

This is the session's stated success criterion.

**Acceptance Criteria:**
```gherkin
Scenario: Signing, verification and dispute all succeed
  Given w5 is not running and w3 is the lying witness that denies every ATTEST_REQ
  When alice signs D for bob
  Then signing exits 0
  When bob runs verify with --doc D
  Then the result is "CONFIRMED" with receipts 3
  When bob runs dispute with --doc D
  Then the verdict is "UPHELD" with match 3 and unreachable 1
```

### REQ-DRL-04: Drill, a cloned pad is used
**Type:** Security
**Priority:** Must

**Acceptance Criteria:**
```gherkin
Scenario: Clone is flagged at the genuine holder's next exchange
  Given alice is enrolled, her pad manager is stopped, and her pad directory for w1 is copied byte for byte to a clone directory
  And a second pad manager (the clone) registers the copy and sends w1 an ASSENT for act "alice:50" with document X
  Then w1 answers the clone "RECORDED"
  When alice's own pad manager is restarted and alice signs document D for bob
  Then w1 answers alice's request with a stale notice, alice's pad manager reports CLONE_DETECTED with an alarm frame, and the client posts that frame to w1
  And alice's output marks the link with w1 as "SUSPECT_CLONE" and w1 as "UNREACHABLE"
  And alice's pad manager and w1's pad manager both report status "SUSPECT_CLONE" for that link
  And signing still reports recorded 4 and exit code 0
  And every later request on the link with w1, from alice or the clone, is refused with 423 LINK_NOT_ACTIVE

Scenario: A clone with a stale counter is refused without an alarm
  Given a clone copied before alice sent two more frames to w1
  When the clone sends w1 one frame
  Then the response is 200 with a stale notice and w1 reports the link "ACTIVE"
  When the clone's own pad manager is given that notice
  Then it reports CLONE_DETECTED
```

### REQ-DRL-05: Drill, a message is replayed
**Type:** Security
**Priority:** Must

**Acceptance Criteria:**
```gherkin
Scenario: Replay of a request to a witness
  Given the bytes of an ASSENT frame that w1 has already accepted
  When the same bytes are posted to w1 again
  Then the response is 200 with a stale notice
  And w1 still holds one record for the act, its receive counter and reject count are unchanged, exactly one slice of its send half was spent, and the link is "ACTIVE"
  When the same bytes are posted a third time
  Then the response is the same notice and no further slice is spent

Scenario: Replay of a witness's answer to a person
  Given the bytes of an ATTESTATION frame that bob's pad manager has already accepted
  When the same bytes are given to bob's pad manager again
  Then the response is 409 STALE_COUNTER with a notice frame and the link is "ACTIVE"
```

### REQ-DRL-06: Drill, a crash in the middle of a send
**Type:** Security
**Priority:** Must

The step-by-step crash matrix is REQ-LNK-12. This drill shows the same property with real processes.

**Acceptance Criteria:**
```gherkin
Scenario: Frame created, sender dies before transmitting
  Given the drill asks alice's pad manager for an ASSENT frame to w1 at counter C and discards the frame
  And alice's pad manager is killed without warning and restarted
  When alice signs document D for bob
  Then alice's frame to w1 uses a counter greater than C
  And w1 answers "RECORDED" and logs a gap event with slices 1
  And slice C of alice's send half is zero on disk
  And no link is "SUSPECT_CLONE"
```

### REQ-DRL-07: Drill, the threshold boundary
**Type:** Security
**Priority:** Should

The ledger says two colluding witnesses can frame a signer and cannot forge a confirmation. This drill demonstrates both sides of that line, so the limit is shown rather than only stated.

**Acceptance Criteria:**
```gherkin
Scenario: Two colluding witnesses
  Given alice never signed act "alice:9", and w2 and w3 both answer ATTEST_REQ for it with RECORDED and the same document F
  When bob runs verify for "alice:9"
  Then the result is "PENDING" with receipts 2
  When bob runs dispute for "alice:9" with --doc F
  Then the verdict is "UPHELD" with match 2
```

### REQ-DRL-08: Drill, a clone jumps the counter
**Type:** Security
**Priority:** Must

Before the stale notice existed this drill showed a blind spot. It now shows the alarm (REQ-LNK-15, D-SLC-06). The clone is the adversary's copy, so the drill edits that copy's `state.json` directly.

**Acceptance Criteria:**
```gherkin
Scenario: A clone at the last slice is detected by the genuine holder
  Given alice is enrolled, her pad manager is stopped, and her pad directory for w1 is copied byte for byte to a clone directory
  And the clone's state.json is edited so that tx.next is the last slice of the half
  And a second pad manager (the clone) registers the copy and sends w1 a HELLO, which w1 answers
  When alice's own pad manager is restarted and alice signs document D for bob
  Then alice's output lists the link with w1 under suspect_clone and w1 as "UNREACHABLE"
  And alice's pad manager reports status "SUSPECT_CLONE" for that link
  And w1's pad manager shows that exactly one more slice of its send half was spent
  And signing still reports recorded 4 and exit code 0

Scenario: A clone that jumps part of the way stops both sides
  Given the same setup, with the clone's tx.next edited to 100 slices above alice's
  And the clone sends w1 a HELLO, which w1 answers
  When alice's own pad manager is restarted and alice signs document D for bob
  Then alice's pad manager and w1's pad manager both report status "SUSPECT_CLONE" for that link
  And every later request on that link, from alice or the clone, is refused with 423 LINK_NOT_ACTIVE
```

### REQ-DRL-09: Drill, a local process without the capability
**Type:** Security
**Priority:** Must

**Acceptance Criteria:**
```gherkin
Scenario: A local process that cannot read the endpoint file gets nothing
  Given the running slice, and a script that knows alice's pad manager port and link ids but not her endpoint.json
  When the script requests a send on each of alice's links, lists her links, and tries to register a pad directory
  Then every response is 403 FORBIDDEN without an X-Chitpad-Reply header
  And no link of alice's has spent a slice and no link was registered

Scenario: A process on the pad manager's port cannot feed a witness
  Given w1's pad manager is killed without warning, and a script listens on its port
  And the script answers every receive request with 200, an ASSENT body naming alice and bob, and no X-Chitpad-Reply header
  When a frame is posted to w1
  Then w1 answers 503 PADMGR_UNAVAILABLE and records nothing

Scenario: A web page cannot reach it either
  Given the running slice
  When a request with the right X-Chitpad-Call but with "Origin: http://evil.example" is made to alice's pad manager
  Then the response is 403 FORBIDDEN
```

### REQ-DRL-10: Drill, a second process on a data directory
**Type:** Security
**Priority:** Must

**Acceptance Criteria:**
```gherkin
Scenario: Second witness node, second pad manager, second client command
  Given the running slice
  When a second witness node is started on w1's data directory, a second pad manager on alice's, and two "chitpad sign" commands are started together for bob
  Then the second witness node and the second pad manager exit with code 3
  And exactly one "chitpad sign" exits 0 or 1 with an act id and the other exits with code 3
  And w1's records hold no two acts with the same rx_seq
```

### REQ-DRL-11: Drill, a witness lies in authentication
**Type:** Security
**Priority:** Must

REQ-DRL-11 to REQ-DRL-13 do for authentication (REQ-WIT-05, ledger C-11 and C-12) what REQ-DRL-01, 03 and 07 do for signing (D-SLC-15, G2). The liar is the scripted witness of REQ-DRL-01, which in every mode answers `AUTH_ASSERT` and `VOUCH_REQ` as REQ-WIT-05 says unless its mode says otherwise. Its authentication modes are `vouch-invent` (every `VOUCH_REQ` answered `ASSERTED`, echoing the session asked), `vouch-deny` (every `VOUCH_REQ` answered `NO_ASSERTION`; `AUTH_ASSERT` answered `RECORDED`) and `vouch-stale` (every `VOUCH_REQ` answered `ASSERTED` for the first session it ever stored an assertion for, naming that session). In every scenario bob's session comes from `chitpad auth-open --prover alice` run by bob. "Exit code" is that of the command named. Each witness entry is found by its `id`.

**After D-SLC-19.** In every mode the liar answers `AUTH_OPEN` as an honest witness does, and it copies the request's `n` into every answer that has one. `vouch-stale` names the stale session but carries the current request's `n`, so what it tests is still the session echo. The expected values below do not change.

**Acceptance Criteria:**
```gherkin
Scenario: Liar vouches for a session never asserted
  Given w3 is the liar in mode vouch-invent
  And bob has opened session S, which alice never asserts
  When bob runs "chitpad auth-check --session S"
  Then the output has result "NOT_AUTHENTICATED", vouches 1, session S and an empty suspect_clone list, and the exit code is 1
  And w3's outcome is "ASSERTED" and the outcome of w1, w2, w4 and w5 is "NO_ASSERTION"

Scenario: Liar denies an assertion
  Given w3 is the liar in mode vouch-deny
  And bob has opened session S
  When alice runs "chitpad auth-assert --verifier bob --session S"
  Then the output has recorded 5 and every witness's result is "RECORDED", and the exit code is 0
  When bob runs "chitpad auth-check --session S"
  Then the output has result "AUTHENTICATED" and vouches 4, and the exit code is 0
  And w3's outcome is "NO_ASSERTION"

Scenario: A vouch for another session does not count
  Given w3 is the liar in mode vouch-stale
  And bob has opened session S1, alice has asserted it, and bob's check of S1 gave "AUTHENTICATED"
  And bob has opened session S2, which alice never asserts
  When bob runs "chitpad auth-check --session S2"
  Then the output has result "NOT_AUTHENTICATED" and vouches 0, and the exit code is 1
  And w3's outcome is "UNREACHABLE" with hint "BAD_ECHO", and the outcome of the other four is "NO_ASSERTION"

Scenario: A closed session is not asked about again
  Given the state at the end of "A vouch for another session does not count", in which all five witnesses still hold their record of S1 (in state VOUCHED after D-SLC-19)
  And the send counter of each of bob's links is noted
  When bob runs "chitpad auth-check --session S1" again
  Then the output has result "NOT_AUTHENTICATED", reason "SESSION_NOT_OPEN", vouches 0, an empty witnesses list and an empty suspect_clone list, and the exit code is 1
  And no link of bob's has a higher send counter than noted
```

### REQ-DRL-12: Drill, colluding witnesses in authentication
**Type:** Security
**Priority:** Must

Ledger C-11 says a false authentication needs 3 colluding witnesses. These scenarios show both sides of that line, and the matching limit on liveness. Each scenario starts a fresh set of processes.

**Acceptance Criteria:**
```gherkin
Scenario: Two colluding witnesses cannot authenticate
  Given w2 and w3 are liars in mode vouch-invent
  And bob has opened session S, which alice never asserts
  When bob runs "chitpad auth-check --session S"
  Then the output has result "NOT_AUTHENTICATED" and vouches 2, and the exit code is 1
  And the outcome of w2 and w3 is "ASSERTED"

Scenario: Three colluding witnesses can authenticate
  Given w1, w2 and w3 are liars in mode vouch-invent
  And bob has opened session S, which alice never asserts
  When bob runs "chitpad auth-check --session S"
  Then the output has result "AUTHENTICATED" and vouches 3, and the exit code is 0

Scenario: Three witnesses that deny block authentication
  Given w1, w2 and w3 are liars in mode vouch-deny
  And bob has opened session S
  When alice runs "chitpad auth-assert --verifier bob --session S"
  Then the output has recorded 5 and the exit code is 0
  When bob runs "chitpad auth-check --session S"
  Then the output has result "NOT_AUTHENTICATED" and vouches 2, and the exit code is 1
```

### REQ-DRL-13: Drill, one witness lying and one offline in authentication
**Type:** Security
**Priority:** Must

The session's success criterion, one lying and one offline, applied to authentication (ledger C-12).

**Acceptance Criteria:**
```gherkin
Scenario: Authentication with one witness lying and one offline
  Given w5 is not running and w3 is the liar in mode vouch-deny
  And bob has opened session S
  When alice runs "chitpad auth-assert --verifier bob --session S"
  Then the output has recorded 4, w5's result is "UNREACHABLE", and the exit code is 0
  When bob runs "chitpad auth-check --session S"
  Then the output has result "AUTHENTICATED" and vouches 3, and the exit code is 0
  And w3's outcome is "NO_ASSERTION" and w5's outcome is "UNREACHABLE"
```

### REQ-DRL-14: Drill, the repudiation boundary
**Type:** Security
**Priority:** Must

Ledger C-10 says a counterparty holding `CONFIRMED` with `k` receipts loses the dispute only if `k - 1` of the `k` issuing witnesses are corrupt, and that with fewer the result is `UPHELD` once 2 honest issuers answer, and never `REFUTED`. This drill stages the smallest case, `k = 3` (D-SLC-15, G3). A witness "turns" when its node is stopped and the scripted liar in mode `deny` (every `ATTEST_REQ` answered `NO_RECORD`) is started on that witness's pad manager and port. A witness that never saw the act answers `NO_RECORD` honestly.

**Acceptance Criteria:**
```gherkin
Background:
  Given w4 and w5 are not running
  When alice signs document D for bob
  Then the output has recorded 3 and the exit code is 0
  When w4 and w5 are started again and bob runs verify with --doc D
  Then the result is "CONFIRMED" with receipts 3 and the exit code is 0

Scenario: One corrupt issuer of three
  When w3 turns
  And bob runs verify with --doc D
  Then the result is "PENDING" with receipts 2, w3's outcome is "NO_RECORD", and the exit code is 1
  When bob runs dispute with --doc D
  Then the result is "UPHELD" with match 2 and unreachable 0, and the exit code is 0
  And the outcome of w3, w4 and w5 is "NO_RECORD"

Scenario: One corrupt issuer and one issuer offline
  When w3 turns and w1 is stopped
  And bob runs dispute with --doc D
  Then the result is "INCONCLUSIVE" with match 1 and unreachable 1, and the exit code is 1

Scenario: Two corrupt issuers of three
  When w2 and w3 turn
  And bob runs dispute with --doc D
  Then the result is "REFUTED" with match 1 and unreachable 0, and the exit code is 1
```

### REQ-DRL-15: Drill, an assertion made before the session was opened
**Type:** Security
**Priority:** Must

Added by D-SLC-19 (lane A, CANON-0003). This drill shows that a witness refuses an assertion for a session the verifier has not yet opened with it (REQ-WIT-05 as rewritten), and how much liveness that costs when witnesses refuse to open. In the first scenario every witness is honest. Bob's next session id can be predicted, because it is his `seq.json` `session` value plus one; the drill reads that value before alice asserts. In the scripted liar's mode `open-refuse`, every `AUTH_OPEN` is answered `REJECTED` with reason `SESSION_EXISTS` and nothing is recorded; every other message is answered honestly. Each scenario starts a fresh set of processes.

**Acceptance Criteria:**
```gherkin
Scenario: An assertion made before the session is opened is refused
  Given bob's next session id is S
  When alice runs "chitpad auth-assert --verifier bob --session S"
  Then the output has recorded 0, every witness's result is "REJECTED" with reason "NOT_OPEN", and the exit code is 1
  When bob runs "chitpad auth-open --prover alice"
  Then the output has session S and opened 5, and the exit code is 0
  When bob runs "chitpad auth-check --session S"
  Then the output has result "NOT_AUTHENTICATED" and vouches 0, and the exit code is 1
  When alice runs "chitpad auth-assert --verifier bob --session S"
  Then the output has recorded 5 and the exit code is 0
  When bob runs "chitpad auth-check --session S"
  Then the output has result "AUTHENTICATED" and vouches 5, and the exit code is 0

Scenario: Two witnesses that refuse to open do not stop authentication
  Given w1 and w2 are liars in mode open-refuse
  When bob runs "chitpad auth-open --prover alice"
  Then the output has opened 3, the result of w1 and w2 is "REJECTED" with reason "SESSION_EXISTS", and the exit code is 0
  When alice asserts that session
  Then the output has recorded 3, the result of w1 and w2 is "REJECTED" with reason "NOT_OPEN", and the exit code is 0
  When bob checks it
  Then the output has result "AUTHENTICATED" and vouches 3, and the exit code is 0

Scenario: Three witnesses that refuse to open block authentication
  Given w1, w2 and w3 are liars in mode open-refuse
  When bob runs "chitpad auth-open --prover alice"
  Then the output has opened 2 and the exit code is 1
  When alice asserts that session
  Then the output has recorded 2 and the exit code is 1
  When bob checks it
  Then the output has result "NOT_AUTHENTICATED" and vouches 2, and the exit code is 1
```

### REQ-DRL-16: Drill, answers kept back from an earlier run
**Type:** Security
**Priority:** Must

Added by D-SLC-19 (lane A, CANON-0005). The drill uses the scripted liar's mode `replay-first`. The liar answers honestly and keeps the meta of the first answer it builds for each answer type. Every later request of that type gets that same meta, with its old `n`, in a new frame. That is exactly what a network adversary achieves by keeping back a witness's first answer and delivering it in a later run. The liar keeps its records honestly. Each scenario starts a fresh set of processes.

**Acceptance Criteria:**
```gherkin
Background:
  Given w1, w2, w3 and w4 are liars in mode replay-first
  And alice's next act id is A
  When bob runs "chitpad verify --signer alice --act A" before alice signs
  Then the result is "PENDING" with receipts 0, and every witness's outcome is "NO_RECORD"
  When alice signs document D for bob
  Then the output has act_id A and recorded 5, and the exit code is 0

Scenario: A kept-back answer does not count in a dispute
  When bob runs dispute with --signer alice --act A --doc D
  Then the result is "INCONCLUSIVE" with match 1 and unreachable 4, and the exit code is 1
  And the outcome of w1, w2, w3 and w4 is "UNREACHABLE" with hint "BAD_ECHO", and w5's is "MATCH"

Scenario: A kept-back answer does not count in a verify
  When bob runs verify with --signer alice --act A --doc D
  Then the result is "PENDING" with receipts 1, and the exit code is 1
  And the outcome of w1, w2, w3 and w4 is "UNREACHABLE" with hint "BAD_ECHO", not "NO_RECORD"
```

Four liars are needed for the dispute to show the difference, because `D_UPHOLD` is 2: with two honest matches the result is `UPHELD` either way. The network adversary this mode stands for can keep back answers on every link, so four is not a stronger assumption than one. Without REQ-WIT-12 the dispute would count the four kept-back `NO_RECORD` answers, and its result would be `REFUTED` with match 1 and unreachable 0, although every witness recorded D under A.

## API Contract

### Witness node

Base: `http://127.0.0.1:<port>`.

#### GET /health
**Response (200):**
```json
{ "status": "ok", "witness": "w1" }
```

#### POST /v1/frames
**Request:** one frame, `application/octet-stream`.
**Response (200):** one frame, `application/octet-stream`: the tagged reply; or a `LINK_ALARM` frame when the request exposed a fork; or a `LINK_STALE` frame when the request was stale (REQ-LNK-15).
**Error Responses:** JSON `{"error":"<CODE>","detail":{...}}`. These are not authenticated; a client treats them as hints.

| Status | Code | When |
|---|---|---|
| 400 | `MALFORMED`, `WRONG_DIRECTION`, `OUT_OF_RANGE` | Structural failure |
| 401 | `BAD_TAG` | Tag did not verify |
| 403 | `FORBIDDEN` | Refused at the door: wrong `Host`, an `Origin` header, or `Sec-Fetch-Site` other than `none` (REQ-PAD-08) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | `POST /v1/frames` without `Content-Type: application/octet-stream` |
| 404 | `UNKNOWN_LINK` | Link not enrolled at this witness |
| 404 | `NOT_FOUND` | Any path other than `/health` and `/v1/frames` |
| 405 | `METHOD_NOT_ALLOWED` | A known path with the wrong method |
| 409 | `STALE_COUNTER` | Counter already consumed, and no stale notice could be built. `detail.rx_next` is included. (With a notice, the answer is 200 and the notice frame.) |
| 409 | `STALE_NOTICE`, `NOTICE_REFUSED` | The posted frame was itself a stale notice: consumed without a fork, or refused (REQ-LNK-15) |
| 413 | `BODY_TOO_LARGE` | Over `MAX_AUTH_BYTES + 16` |
| 423 | `LINK_NOT_ACTIVE` | The pad manager answered `LINK_NOT_ACTIVE`, `ERASED_SLICE` or `PEER_ALARM`, or `CLONE_DETECTED` with no alarm frame. The link is `SUSPECT_CLONE` or `LOCKED`. |
| 500 | `INTERNAL` | An unexpected fault in the witness itself |
| 503 | `PADMGR_UNAVAILABLE` | The witness cannot reach its pad manager, or the pad manager answered anything not listed above (`UNKNOWN_LINK`, `INVALID_STATE`, `INTERNAL`) |
| 503 | `WITNESS_LOCKED` | The node's lock no longer names it (REQ-WIT-11) |
| 507 | `PAD_EXHAUSTED` | The witness has no slice left to answer |

### State on disk

| Program | File under `<data-dir>` | Content |
|---|---|---|
| Witness node | `enrollment.json` | Format `chitpad-enrollment/1`: link id to person, and person to current link id. Read on every lookup, so an enrollment takes effect without a restart. |
| Witness node | `records/` | One file per key, each path segment percent-encoded: `act/<act_id>`, `conflicts/<act_id>`, `session/<verifier_link_id>/<session>` (REQ-WIT-05, D-SLC-19: UTF-8 JSON with `state` `OPEN`, `ASSERTED` or `VOUCHED`), `meta/rx_seq`. Records under `auth/<prover>/<session>`, written before D-SLC-19, are never read. An act file is `meta_len` (4 bytes, big-endian), then the record's JSON metadata, then the whole document. |
| Client | `client.json`, `seq.json`, `sessions.json` | As in REQ-WIT-09. A missing `seq.json` means no sequence has been handed out; a damaged one is a configuration error (exit 2), never a guess. `seq.json` has the keys `act`, `session`, `hello` and `req`; a missing `seq.json`, or a file without `hello` as written before D-SLC-15, reads `hello` as 1, so the first value issued is 2 (D-SLC-17); a missing `seq.json`, or a file without `req` as written before D-SLC-19, reads `req` as 0, so the first value issued is 1. |
| All | `witness.lock`, `enroll.lock` (witness node); `client.lock` (client) | Lock files of REQ-WIT-11. |

Every one of these files is written by temporary file, fsync and rename.

### Client configuration

`<data-dir>/client.json`:
```json
{
  "party": "alice",
  "padmgr_dir": "C:/demo/alice/padmgr",
  "witnesses": [
    { "id": "w1", "url": "http://127.0.0.1:7201", "link_id": "alice.w1.1" }
  ]
}
```

### Client commands

| Command | Positive result (exit 0) | Top-level keys | Keys of each `witnesses` entry, besides `id` |
|---|---|---|---|
| `chitpad status` | pad manager answered | `party`, `links` (as returned by `GET /v1/links`); on failure `party`, `error` | |
| `chitpad link add --pad-dir <dir> [--url <url>]` | link registered and recorded | `link_id`, `peer`; on failure `error` | |
| `chitpad enroll-confirm` | all 5 enrolled | `witnesses`, `suspect_clone` | `enrolled` |
| `chitpad auth-open --prover <id>` | at least 3 `OPENED` (D-SLC-19) | `session`, `opened`, `witnesses`, `suspect_clone` | `result`; `reason` when rejected |
| `chitpad auth-assert --verifier <id> --session <s>` | at least 3 `RECORDED` | `session`, `recorded`, `witnesses`, `suspect_clone` | `result`; `reason` when rejected |
| `chitpad auth-check --session <s>` | `AUTHENTICATED` | `result`, `vouches`, `session`, `witnesses`, `suspect_clone`; `reason` when the session is not open | `outcome` |
| `chitpad sign --counterparty <id> --doc <file>` | `recorded >= 3` | `act_id`, `recorded`, `witnesses`, `suspect_clone` | `result`; `reason` when rejected; `rx_seq` when recorded |
| `chitpad verify --signer <id> --act <id> [--doc <file>] [--out <file>]` | `CONFIRMED` | `result`, `receipts`, `conflict_seen`, `act_id`, `witnesses`, `suspect_clone` | `outcome` |
| `chitpad dispute --signer <id> --act <id> --doc <file>` | `UPHELD` | `result`, `match`, `unreachable`, `act_id`, `witnesses`, `suspect_clone` | `outcome` |

Naming rule (D-SLC-04): the top-level decision is always `result`. A witness entry has `result` where it reports the witness's own acknowledgement (`RECORDED`, `DUPLICATE`, `CONFLICT`, `REJECTED`, or `UNREACHABLE`), and `outcome` where the client has classified the witness's answer (REQ-WIT-05, REQ-WIT-07, REQ-WIT-08). There is no `verdict` key.

A witness entry with no usable answer also has `hint`: the unauthenticated error code or a local reason. It is for the operator and is never evidence. It has `link_status` `"SUSPECT_CLONE"` when the pad manager reported a fork on that link. `suspect_clone` is the list of those link ids, empty when there is none. It is present on every command whose row lists it, including `auth-check` on a session that is not open (D-SLC-05).

## Traceability

| REQ | Gherkin scenario | Planned test file or E2E id |
| --- | ---------------- | --------------------------- |
| REQ-WIT-01 | Constants have the specified values | `packages/client/test/decide.test.ts` |
| REQ-WIT-01 | A witness cannot vote twice | `packages/client/test/decide.test.ts` |
| REQ-WIT-02 | Invalid body is rejected with an authenticated answer (10 examples) | `packages/witness/test/core.test.ts` |
| REQ-WIT-02 | Unknown type | `packages/witness/test/core.test.ts` |
| REQ-WIT-02 | Encode and decode round trip for every type | `packages/link/test/messages.test.ts` |
| REQ-WIT-03 | Health | `packages/witness/test/core.test.ts` |
| REQ-WIT-03 | Unauthenticated input costs the witness at most one slice | `@qa — tests/e2e/witness-pad-cost.test.ts` |
| REQ-WIT-03 | An answer that leaves the body unread closes the connection (7 examples) | `packages/witness/test/node.test.ts` |
| REQ-WIT-03 | An answer with nothing unread keeps the connection (3 examples) | `packages/witness/test/node.test.ts` |
| REQ-WIT-03 | Witness refuses a cross-site request | `packages/witness/test/core.test.ts` |
| REQ-WIT-03 | The witness reaches its pad manager through the endpoint file | `packages/witness/test/node.test.ts` |
| REQ-WIT-03 | Pad manager refusals map to witness responses (14 examples) | `@qa — packages/witness/test/core.test.ts` (the 14th row, D-SLC-15) |
| REQ-WIT-03 | Witness logic is portable | `tools/check-core.test.mjs` |
| REQ-WIT-03 | One parse of the request target (4 examples) | `packages/witness/test/node.test.ts` (D-SLC-19, lane G) |
| REQ-WIT-04 | Enrollment round trip | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-04 | Mismatched pad copies fail enrollment | `@qa — tests/e2e/enroll.test.ts` |
| REQ-WIT-04 | An answer withheld from one enrollment check does not answer the next | `@dev-backend — packages/client/test/flows.test.ts` (D-SLC-15) |
| REQ-WIT-04 | The HELLO value is persisted before use and never repeats | `@dev-backend — packages/client/test/sequence.test.ts` (D-SLC-15; first value 2 since D-SLC-17) |
| REQ-WIT-04 | An answer held back before the upgrade does not answer the first run after it | `@dev-backend — packages/client/test/flows.test.ts` (D-SLC-17) |
| REQ-WIT-04 | An earlier epoch does not replace a later one | `packages/witness/test/node.test.ts` |
| REQ-WIT-04 | link add can be repeated after a failure | `packages/client/test/cli.test.ts` |
| REQ-WIT-04 | A malformed witness URL is refused before anything is registered | `packages/client/test/cli.test.ts` |
| REQ-WIT-04 | Unenrolled link is refused | `packages/witness/test/core.test.ts` |
| REQ-WIT-05 | Successful authentication | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-05 | Nobody asserted | `@qa — tests/e2e/auth.test.ts` |
| REQ-WIT-05 | A session cannot be reused | `@qa — tests/e2e/auth.test.ts` |
| REQ-WIT-05 | A closed session's output is complete | `packages/client/test/flows.test.ts` |
| REQ-WIT-05 | An assertion is not a signature | `packages/witness/test/core.test.ts` |
| REQ-WIT-05 | Only the named verifier gets the vouch | `packages/witness/test/core.test.ts` |
| REQ-WIT-05 | Authentication decision (4 examples) | `packages/client/test/decide.test.ts` |
| REQ-WIT-05 | Opening a session | `@qa — tests/e2e/auth.test.ts` (D-SLC-19) |
| REQ-WIT-05 | An assertion before the session is opened is refused | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-05 | Opening twice is answered the same | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-05 | Opening is refused for another verifier's session or an unknown prover | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-05 | A vouch is given for one run only | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-05 | The run's own retry still gets the vouch | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-05 | An assertion does not survive the prover's re-enrollment | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-05 | A re-enrolled verifier does not meet an old session | `packages/witness/test/core.test.ts` (D-SLC-19) |
| REQ-WIT-06 | Signing with all witnesses up | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-06 | Re-sending the same act is idempotent | `packages/witness/test/core.test.ts` |
| REQ-WIT-06 | Same act id with a different document | `packages/witness/test/core.test.ts` |
| REQ-WIT-06 | Assent that the witness must refuse (4 examples) | `packages/witness/test/core.test.ts` |
| REQ-WIT-06 | Act sequence is persisted before use | `packages/client/test/sequence.test.ts` |
| REQ-WIT-07 | Verification after signing | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-07 | A third party learns nothing | `packages/witness/test/core.test.ts` |
| REQ-WIT-07 | Confirmation decision (7 examples) | `packages/client/test/decide.test.ts` |
| REQ-WIT-07 | Documents differing in one byte are different | `packages/client/test/decide.test.ts` |
| REQ-WIT-08 | Counterparty's claim is upheld | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-08 | Signer checks a document she never signed | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-08 | Dispute decision (11 examples) | `packages/client/test/decide.test.ts` |
| REQ-WIT-09 | A relative pad manager directory is refused | `packages/client/test/cli.test.ts` |
| REQ-WIT-09 | A pad manager directory that is not fully qualified is refused on Windows (4 examples) | `packages/client/test/cli.test.ts` |
| REQ-WIT-09 | A URL that is not loopback is refused (5 examples) | `packages/client/test/cli.test.ts` |
| REQ-WIT-09 | An unreadable entropy label is announced | `packages/client/test/cli.test.ts` |
| REQ-WIT-09 | A stale notice that proves a fork is acted on at once | `packages/client/test/flows.test.ts` |
| REQ-WIT-09 | A harmless stale notice allows the one retry | `packages/client/test/flows.test.ts` |
| REQ-WIT-09 | One retry after a lost reply | `@qa — tests/e2e/retry.test.ts` |
| REQ-WIT-09 | No retry after an authentication failure | `@qa — tests/e2e/retry.test.ts` |
| REQ-WIT-09 | One witness down does not block the rest | `@qa — tests/drills/witness-offline.test.ts` |
| REQ-WIT-10 | Record store holds full documents | `@qa — tests/e2e/slice.test.ts` |
| REQ-WIT-11 | A second witness node on the same data directory refuses to start | `packages/witness/test/node.test.ts` |
| REQ-WIT-11 | Enrollment works while the node runs, one at a time | `packages/witness/test/node.test.ts` |
| REQ-WIT-11 | Two client commands at once | `packages/client/test/cli.test.ts` |
| REQ-WIT-11 | Of several client commands started together, sequences never repeat | `packages/client/test/cli.test.ts` |
| REQ-WIT-11 | A stale client lock does not block | `packages/client/test/cli.test.ts` |
| REQ-WIT-11 | A witness node whose lock was replaced stops recording | `packages/witness/test/node.test.ts` |
| REQ-WIT-12 | An answer with another run's n is not counted (4 examples) | `packages/client/test/flows.test.ts` (D-SLC-19) |
| REQ-WIT-12 | One value per run, reused by the retry, durable first | `packages/client/test/sequence.test.ts` and `flows.test.ts` (D-SLC-19) |
| REQ-WIT-12 | A missing req reads as 0 | `packages/client/test/sequence.test.ts` (D-SLC-19) |
| REQ-WIT-12 | A closed session takes no request value | `packages/client/test/flows.test.ts` (D-SLC-19) |
| REQ-WIT-12 | A redirect is not followed | `packages/client/test/flows.test.ts` (D-SLC-19) |
| REQ-DRL-01 | Liar alters the document in its receipt | `@qa — tests/drills/witness-lies.test.ts` |
| REQ-DRL-01 | Liar denies in a dispute | `@qa — tests/drills/witness-lies.test.ts` |
| REQ-DRL-01 | Liar invents an act | `@qa — tests/drills/witness-lies.test.ts` |
| REQ-DRL-01 | Liar stays silent | `@qa — tests/drills/witness-lies.test.ts` |
| REQ-DRL-02 | One witness offline throughout | `@qa — tests/drills/witness-offline.test.ts` |
| REQ-DRL-03 | Signing, verification and dispute all succeed | `@qa — tests/drills/lying-and-offline.test.ts` |
| REQ-DRL-04 | Clone is flagged at the genuine holder's next exchange | `@qa — tests/drills/clone.test.ts` |
| REQ-DRL-04 | A clone with a stale counter is refused without an alarm | `@qa — tests/drills/clone.test.ts` |
| REQ-DRL-05 | Replay of a request to a witness | `@qa — tests/drills/replay.test.ts` |
| REQ-DRL-05 | Replay of a witness's answer to a person | `@qa — tests/drills/replay.test.ts` |
| REQ-DRL-06 | Frame created, sender dies before transmitting | `@qa — tests/drills/crash-mid-send.test.ts` |
| REQ-DRL-07 | Two colluding witnesses | `@qa — tests/drills/threshold-boundary.test.ts` |
| REQ-DRL-08 | A clone at the last slice is detected by the genuine holder | `@qa — tests/drills/clone-jump.test.ts` |
| REQ-DRL-08 | A clone that jumps part of the way stops both sides | `@qa — tests/drills/clone-jump.test.ts` |
| REQ-DRL-09 | A local process that cannot read the endpoint file gets nothing | `@qa — tests/drills/capability.test.ts` |
| REQ-DRL-09 | A process on the pad manager's port cannot feed a witness | `@qa — tests/drills/capability.test.ts` |
| REQ-DRL-09 | A web page cannot reach it either | `@qa — tests/drills/capability.test.ts` |
| REQ-DRL-10 | Second witness node, second pad manager, second client command | `@qa — tests/drills/one-process.test.ts` |
| REQ-DRL-11 | Liar vouches for a session never asserted | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-11 | Liar denies an assertion | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-11 | A vouch for another session does not count | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-11 | A closed session is not asked about again | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-12 | Two colluding witnesses cannot authenticate | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-12 | Three colluding witnesses can authenticate | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-12 | Three witnesses that deny block authentication | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-13 | Authentication with one witness lying and one offline | `@qa — tests/drills/auth-faults.test.ts` |
| REQ-DRL-14 | One corrupt issuer of three | `@qa — tests/drills/repudiation-boundary.test.ts` |
| REQ-DRL-14 | One corrupt issuer and one issuer offline | `@qa — tests/drills/repudiation-boundary.test.ts` |
| REQ-DRL-14 | Two corrupt issuers of three | `@qa — tests/drills/repudiation-boundary.test.ts` |
| REQ-DRL-15 | An assertion made before the session is opened is refused | `@qa — tests/drills/auth-freshness.test.ts` (D-SLC-19) |
| REQ-DRL-15 | Two witnesses that refuse to open do not stop authentication | `@qa — tests/drills/auth-freshness.test.ts` (D-SLC-19) |
| REQ-DRL-15 | Three witnesses that refuse to open block authentication | `@qa — tests/drills/auth-freshness.test.ts` (D-SLC-19) |
| REQ-DRL-16 | A kept-back answer does not count in a dispute | `@qa — tests/drills/stale-answers.test.ts` (D-SLC-19) |
| REQ-DRL-16 | A kept-back answer does not count in a verify | `@qa — tests/drills/stale-answers.test.ts` (D-SLC-19) |

## Verified facts

| Fact the spec relies on | Source |
| ----------------------- | ------ |
| The `client.json` example is valid JSON. | Extracted from this file and parsed with `JSON.parse`, Node 26.13.1, 2026-12-05. |
| For `n = 5`, `f = 1`, `c = 1`, the inequalities 1 to 4 of D-WIT-01 have the single integer solution `q = 3`, `d = 2`; and each row of the two decision tables follows from the stated rule. | Enumerated by a scratch script, 2026-12-05. |

## Security Requirements

- Thresholds are constants in one place and decisions are pure functions over authenticated outcomes (REQ-WIT-01).
- A witness acts only on frames that passed tag verification, and identifies the sender by the link, never by a field in the body (REQ-WIT-03, REQ-WIT-06).
- A witness stores before it acknowledges (REQ-WIT-03).
- A witness spends no pad on unauthenticated input beyond the bounded stale notice (REQ-WIT-03, REQ-LNK-15).
- Unauthenticated error responses are hints and never count as evidence (REQ-WIT-07).
- Documents are compared byte for byte; no digest exists in core (REQ-WIT-10).
- Signing and authentication cannot be confused across protocols (REQ-WIT-02, REQ-WIT-05).
- Both servers bind 127.0.0.1 only, the client and the witness are configured with loopback addresses only, and the client's witness transport refuses redirects (D-SLC-19). Where a call ends up is not fixed by the configured address alone: if Node's environment proxy support is switched on (`NODE_USE_ENV_PROXY=1` or `--use-env-proxy`, which read `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`), every `fetch` in these programs, including the loopback calls that carry call tokens, goes to the proxy. Run them with it off, or with `NO_PROXY=127.0.0.1`.

## Pipeline Contract

See `slice-plan.md`. No deployment is in scope.

## Technical Constraints

- `packages/witness/src/core/` uses Web-standard APIs only (`Request`, `Response`, `Uint8Array`, `TextEncoder`, `TextDecoder`, `JSON`), with all I/O behind injected ports.
- No validation library: zero runtime dependencies (REQ-LED-03) rules out Zod. Message validation is hand-written and covered by the probe table in REQ-WIT-02.
- A document of up to 16,000,000 bytes is held in memory by client, witness and pad manager, and is sent to and returned by each of five witnesses.

## Open Questions / Assumptions

None open. Recorded with the user's decisions (2026-12-05) in `slice-plan.md`. Those that touch this document, all decided as recommended: OQ-SLC-01 (dispute threshold), OQ-SLC-02 (sealed or unsealed flows), OQ-SLC-05 (who may ask in a dispute), OQ-SLC-06 (acts on a cloned link), OQ-SLC-07 (authentication scope). Raised by the B5 audit and decided by the user, all three built (D-SLC-06): OQ-SLC-11 (caller capability), OQ-SLC-12 (stale notice), OQ-SLC-13 (one process per data directory).
