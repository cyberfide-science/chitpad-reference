# Feature: Link Layer (frame format, one-time pad, one-time authentication, counters)
**ID:** FEAT-LNK-01
**Status:** Spec Ready (amended through D-SLC-19; no question open, see `slice-plan.md`)
**Created:** 2026-12-05

## Overview

A link is the relationship between two parties who share one pad. The link library (`@chitpad/link`) turns a message body into a frame that the other side can authenticate, and optionally hides the body. It owns the rules that one-time-pad systems have historically failed on: no slice is ever used twice, counters survive crashes, replays are refused, and a cloned pad that is actively used gets flagged.

The library is pure: it has no file, network or process access. It reaches the pad through a storage port that the pad manager implements with files (`pad-manager.md`) and tests implement in memory with fault injection.

## Terms and constants

| Term | Meaning |
|---|---|
| Slice | 32 consecutive pad bytes. The unit of consumption. The session's "page" is this spec's slice. |
| Half | One direction's pad. A link between parties `a` and `b` has half `a2b` (used only for frames `a` sends) and half `b2a` (used only for frames `b` sends). Both copies of the pad hold both halves. |
| Counter | Index of a slice within a half, starting at 0. One counter per half per side. The session's "page counter". |
| Frame | One message on the wire: header, body, tag. |

| Constant | Value | Why |
|---|---|---|
| `SLICE_BYTES` | 32 | One Poly1305 key. From the session. |
| `TAG_BYTES` | 16 | Poly1305 tag. |
| `MAX_AUTH_BYTES` | 16,777,216 (2^24) | Header plus body. Fixes the forgery bound at 2^-83 (ledger C-02). |
| `MAX_LINK_ID_BYTES` | 64 | Header is at most 100 bytes. |
| `MAX_BODY_BYTES` | 16,777,116 | `MAX_AUTH_BYTES` minus the largest header. |
| `REJECT_LIMIT` | 1,048,576 (2^20) | Fixes the lifetime forgery bound at 2^-63 (ledger C-03). |
| Counter width | 32 bits | A half holds at most 2^32 - 1 slices (about 137 GB). |

**Link state.** Each side keeps this mutable state per link. Its file form is in `pad-manager.md` (REQ-PAD-02).

| Field | Meaning |
|---|---|
| `status` | `ACTIVE`, `SUSPECT_CLONE` or `LOCKED`. The last two are terminal. |
| `tx.next` | Counter the next sent frame will use. Every slice below it on the send half is spent. |
| `tx.last` | Counter and tag of the last frame sent, or none. |
| `tx.erased_to` | Every slice below this counter on the send half is known to be zeroed. |
| `rx.next` | Lowest counter still acceptable on the receive half. |
| `rx.last` | Counter and tag of the last frame accepted, or none. |
| `rx.erased_to` | As `tx.erased_to`, for the receive half. |
| `rx.rejects` | Number of frames that failed tag verification. |
| `rx.notice` | The stale notice last built for this half, with the `rx.next` it was built for; or none (REQ-LNK-15). |
| `rx.after_notice` | True when the last frame accepted on this half was a `LINK_STALE`. |

## Decision D-LNK-01: one-time Poly1305, implemented in TypeScript, without libsodium in the core

The session said: "The authentication primitive already ships: libsodium's one-time Poly1305 is a Wegman-Carter authenticator, keyed here with a fresh 32 bytes of pad per message." This was checked rather than accepted. The result is: **the primitive is right, the bound needs stating per length, and the library does not belong in the core.**

**1. No computational assumption in this usage. Confirmed.** Poly1305 evaluates a polynomial in the message blocks at a secret point `r` modulo the prime 2^130 - 5, then adds a secret mask `s` modulo 2^128. With `(r, s)` drawn fresh and uniformly for every message, the forgery bound is a statement about counting roots of a polynomial. No hardness is involved. The computational versions people usually meet (Poly1305-AES, ChaCha20-Poly1305) derive `(r, s)` from a cipher; chitpad does not. It takes them straight from the pad. libsodium's own documentation agrees: "When a cipher generates that key, security also depends on the cipher."

**2. The bound depends on message length. The session did not say so.** For a message of `L` bytes, one forgery attempt succeeds with probability at most `8 * ceil(L/16) / 2^106`. That is 2^-97 for a 1 KB message and 2^-83 for 16 MiB. It is never 2^-128. libsodium's documentation gives no number at all ("a negligible chance"). RFC 8439 gives the slightly looser `n / 2^102` for `16n` bytes. Consequences in this spec: a hard cap on authenticated length (`MAX_AUTH_BYTES`), and the bound written into the ledger as a function of `L`.

**3. The bound is per verification attempt.** An attacker who may try again against the same slice gets the bound once per try. So failed verifications are counted and capped (REQ-LNK-10), which yields a lifetime bound.

**4. One-time means exactly once.** Two different messages under one slice let anyone solve for `r`. The counter rule (REQ-LNK-06) is what the proof depends on. A special case was verified: with an all-zero key, the tag of every message is 16 zero bytes. An erased slice must therefore never be used as a key (REQ-LNK-11).

**5. A slice gives 234 bits of key, not 256.** Poly1305 clears 22 bits of `r`. The bound above already accounts for it. The slice stays 32 bytes. The tag is 128 bits, not "a couple of hundred" as the session's first answer suggested.

**6. libsodium is not used in the core path.** Checked on 2026-12-05 on `libsodium-wrappers-sumo` 0.8.4 (libsodium 1.0.22); the facts below describe that version:

- `crypto_onetimeauth` is exported only by the "sumo" build. The standard `libsodium-wrappers` build does not export it.
- The sumo build is a 1.2 MB bundle that also contains BLAKE2b, SHA-2, ChaCha20, X25519 and Ed25519, compiled to WebAssembly. The core-path rule cannot see inside it.
- Loading it calls the operating system's random generator 73 times before any function is used. The one-time authentication call itself draws none.

So loading the library calls the operating system's generator, and every banned primitive is one function call away. Neither affects the tag computation, but both defeat the purpose of a rule that says the core path contains none of them. **Decision: the core implements Poly1305 itself in TypeScript with zero dependencies. libsodium is a development dependency used only by tests, as an independent oracle that the implementation must match byte for byte.**

**7. Feasibility was checked.** A throwaway implementation using ten 13-bit limbs in plain numbers, with no `BigInt`, matched libsodium on 5,526 inputs: every length from 0 to 130, lengths around 256, 1,024, 4,096, 65,536 and 1,048,576, with random, all-ones and mixed keys and messages. A `BigInt` reference matched on the same set. `BigInt` is kept out of the core because its arithmetic is variable-time.

## Requirements

### REQ-LNK-01: One-time Poly1305
**Type:** Security
**Priority:** Must

`poly1305(key, message)` returns the 16-byte tag defined by RFC 8439 section 2.5: `key` is 32 bytes, `r` is bytes 0 to 15 with the RFC's clamp applied, `s` is bytes 16 to 31, arithmetic is modulo 2^130 - 5, the result plus `s` is reduced modulo 2^128 and written little-endian. Output equals libsodium's `crypto_onetimeauth` for every input.

Implementation constraints:

- No dependency. No `BigInt` (enforced by REQ-LED-05).
- Fixed-width limb arithmetic in JavaScript numbers; every intermediate value stays below 2^53.
- No branch and no array index in the source depends on key bytes, message bytes or intermediate values; loop counts depend only on message length. The compiled code is not constant-time (R-08).
- Works on `Uint8Array`. No Node-only API.

**Acceptance Criteria:**
```gherkin
Scenario: RFC 8439 section 2.5.2 vector
  Given key 85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b
  And the ASCII message "Cryptographic Forum Research Group"
  When poly1305 is computed
  Then the tag is a8061dc1305136c6c22b8baf0c0127a9

Scenario: RFC 8439 appendix A.3 vectors
  Given each of the 11 Poly1305 test vectors in RFC 8439 appendix A.3
  When poly1305 is computed
  Then every tag equals the vector's tag

Scenario: Differential test against libsodium
  Given at least 10,000 (key, message) pairs covering every length from 0 to 1,025 bytes and lengths 65,535, 65,536, 65,537 and 1,048,576
  And among them keys and messages that are all 0x00, all 0xff, and random
  When poly1305 and libsodium crypto_onetimeauth are computed for each pair
  Then all tags are equal

Scenario: Differential test against a BigInt reference
  Given the same pairs
  When poly1305 and a BigInt reference written in the test file are computed
  Then all tags are equal
```

### REQ-LNK-02: Constant-time tag comparison
**Type:** Security
**Priority:** Must

`tagsEqual(a, b)` compares two 16-byte tags by OR-ing the XOR of all 16 byte pairs and testing the result once at the end. It never returns early. It is the only way core code compares a computed tag with a received tag. `===` on strings, `Buffer.equals`, `Buffer.compare`, array `every` and `node:crypto.timingSafeEqual` are not used for this.

**Acceptance Criteria:**
```gherkin
Scenario: Equal tags
  Given two identical 16-byte tags
  When tagsEqual is called
  Then it returns true

Scenario Outline: A single differing bit at any position is detected
  Given two 16-byte tags that differ only in bit <bit> of byte <byte>
  When tagsEqual is called
  Then it returns false

  Examples:
    | byte | bit |
    | 0    | 0   |
    | 7    | 3   |
    | 15   | 7   |

Scenario: All 128 single-bit differences are detected
  Given a tag and each of its 128 single-bit variants
  When tagsEqual is called on each pair
  Then it returns false every time
```

### REQ-LNK-03: Frame format and strict parsing
**Type:** Functional
**Priority:** Must

A frame is `header || body || tag`. All integers are big-endian.

| Offset | Bytes | Field | Rule |
|---|---|---|---|
| 0 | 4 | `magic` | `0x43 0x48 0x50 0x31` ("CHP1"). Carries the format version. |
| 4 | 1 | `flags` | bit 0 `SEALED`, bit 1 `HAS_PREV`. Bits 2 to 7 are zero. |
| 5 | 1 | `type` | `0x00` to `0x0f` reserved for the link layer (`0x01` = `LINK_ALARM`, `0x02` = `LINK_STALE`). `0x10` to `0xff` application. |
| 6 | 1 | `dir` | `0x00` = sent by `a` (half `a2b`). `0x01` = sent by `b` (half `b2a`). |
| 7 | 1 | `link_id_len` | `n`, 1 to 64. |
| 8 | n | `link_id` | ASCII, characters `a-z 0-9 . -`. |
| 8+n | 4 | `counter` | Index of the slice that keys the tag. |
| 12+n | 4 | `prev_counter` | Counter of the sender's previous frame on this half. Zero when `HAS_PREV` is clear. |
| 16+n | 16 | `prev_tag` | Tag of that previous frame. Zeros when `HAS_PREV` is clear. |
| 32+n | 4 | `body_len` | 0 to `MAX_BODY_BYTES`. |
| 36+n | body_len | `body` | Plaintext, or ciphertext when `SEALED`. |
| 36+n+body_len | 16 | `tag` | `poly1305(slice[counter], header || body)`. |

The tag covers every header byte and the body exactly as sent.

`peekHeader(frame)` parses the header without touching any pad byte. A frame is `MALFORMED` when: the magic differs; a reserved flag bit is set; `HAS_PREV` is clear and `prev_counter` or `prev_tag` is non-zero; `HAS_PREV` is set and `prev_counter >= counter`; `link_id_len` is 0 or over 64; `link_id` has a character outside the set; `body_len` exceeds `MAX_BODY_BYTES`; or the total length is not exactly `36 + n + body_len + 16`.

The parser does not judge the value of `dir`, nor whether the link id is the receiver's own. It has no role and no pad to judge them against. The engine does both in R1 (REQ-LNK-05, REQ-LNK-07; D-SLC-03).

**Acceptance Criteria:**
```gherkin
Scenario: Encode then parse round trip
  Given a header with every field set and a 100-byte body
  When the frame is encoded and then parsed
  Then every parsed field equals the original

Scenario Outline: Malformed frame is rejected before any pad access
  Given a valid frame modified by <mutation>
  When receive is called with a storage port that fails the test on any slice read
  Then the result is MALFORMED and no slice was read and the state is unchanged

  Examples:
    | mutation                                     |
    | first magic byte changed                     |
    | flag bit 2 set                               |
    | link_id_len set to 0                         |
    | link_id_len set to 65                        |
    | link_id containing an uppercase letter       |
    | body_len one more than the bytes present     |
    | one extra byte appended after the tag        |
    | truncated to 20 bytes                        |
    | HAS_PREV clear with non-zero prev_tag        |
    | HAS_PREV set with prev_counter equal to counter |
```

### REQ-LNK-04: Slice accounting and one-time-pad sealing
**Type:** Security
**Priority:** Must

A frame at counter `c` consumes `k` consecutive slices of the sender's half, `c` to `c + k - 1`:

- Not sealed: `k = 1`. Slice `c` keys the tag. The body travels in clear.
- Sealed: `k = 1 + ceil(body_len / 32)`. Slice `c` keys the tag. The bytes of slices `c + 1` onward, in order, are XOR-ed with the body. Unused trailing bytes of the last slice are discarded and never used.

The tag is computed over the ciphertext (encrypt, then authenticate). The receiver verifies the tag before it reads any body slice. The next frame on the half starts at `c + k` or later.

**Acceptance Criteria:**
```gherkin
Scenario Outline: Slices consumed
  Given a link whose send counter is 10
  When a frame with a <len>-byte body is sent with sealed = <sealed>
  Then the frame's counter is 10 and the send counter becomes <next>

  Examples:
    | len | sealed | next |
    | 0   | false  | 11   |
    | 500 | false  | 11   |
    | 0   | true   | 11   |
    | 1   | true   | 12   |
    | 32  | true   | 12   |
    | 33  | true   | 13   |

Scenario: Sealed round trip
  Given two engines over two copies of the same pad
  When one sends a sealed 1,000-byte body and the other receives the frame
  Then the received body equals the original
  And the frame's body bytes equal the original XOR-ed with the pad bytes of slices counter+1 onward

Scenario: Sealed body is not read before the tag verifies
  Given a sealed frame with one tag bit flipped
  When receive is called
  Then the result is BAD_TAG and only the slice at the frame's counter was read
```

### REQ-LNK-05: A separate half per direction
**Type:** Security
**Priority:** Must

Party `a` sends only on `a2b` and receives only on `b2a`; party `b` the reverse. On receive, a frame whose `dir` is anything other than the peer's sending direction is rejected as `WRONG_DIRECTION` before any pad access. That covers the receiver's own direction (a reflected frame) and the undefined values `0x02` to `0xff`. Two frames that cross in flight therefore never draw on the same slice.

**Acceptance Criteria:**
```gherkin
Scenario: Simultaneous sends use different halves
  Given parties a and b with fresh copies of one pad
  When both send a frame before either receives
  Then a's frame has dir 0 and b's frame has dir 1 and both are accepted by the other side

Scenario: Reflected frame is rejected
  Given a frame that party a has just sent
  When party a receives that same frame
  Then the result is WRONG_DIRECTION and no slice was read

Scenario: Undefined direction value is rejected
  Given a frame from party a whose dir byte is changed to 0x02
  When party b receives it
  Then the result is WRONG_DIRECTION and no slice was read
```

### REQ-LNK-06: Send procedure. The counter is persisted before a slice is used
**Type:** Security
**Priority:** Must

`send(type, sealed, body)` runs these steps in this order. "Persist" means the storage port has made the new state durable before returning (REQ-PAD-02).

| Step | Action |
|---|---|
| S1 | Check link status is `ACTIVE`, else `LINK_NOT_ACTIVE`. Check `body_len <= MAX_BODY_BYTES`, else `BODY_TOO_LARGE`. Let `c = tx.next`, compute `k`. If `c + k` exceeds the half's slice count, fail `PAD_EXHAUSTED`. No state change in any of these cases. |
| S2 | **Persist `tx.next = c + k`.** From this point slices `c` to `c + k - 1` are spent, whether or not a frame comes out. |
| S3 | Read slices `c` to `c + k - 1`. Apply REQ-LNK-11 to every one of them. |
| S4 | Build the header with `prev` taken from `tx.last`. XOR the body if sealed. Compute the tag. |
| S5 | Overwrite slices `c` to `c + k - 1` with zeros in storage, durably. |
| S6 | Persist `tx.last = (c, tag)` and `tx.erased_to = c + k`. |
| S7 | Return the frame. Zero-fill the in-memory copies of the slices. |

**Types.** `type` passed to `send` must be `0x10` to `0xff`. The range `0x00` to `0x0f` belongs to the link layer, and only the engine's own alarm and stale-notice paths (REQ-LNK-09, REQ-LNK-15) emit it. A reserved value, or one that is not a byte, is a caller error: `send` throws `RangeError` before it reads any state (D-SLC-03).

No byte derived from a slice leaves the engine before S2 has completed. A crash at any point wastes at most the `k` slices of the frame in progress and never reuses one. S6 comes before S7 so that the sender never emits a frame it has no record of (which would later look like a fork to the peer).

**Acceptance Criteria:**
```gherkin
Scenario: Counter is durable before the pad is read
  Given a storage port that records the order of its calls
  When send is called
  Then the call that persists tx.next = c + k precedes the first slice read

Scenario: Reserved type is refused
  Given an ACTIVE link
  When send is called with type 0x01
  Then it throws RangeError and the state is unchanged and no slice was read

Scenario: Exhausted pad
  Given a half with 4 slices and tx.next = 4
  When send is called
  Then the result is PAD_EXHAUSTED and the state is unchanged

Scenario: Sent slices are zeroed
  Given a successful send that consumed slices 5 to 7
  When slices 5 to 7 are read back from storage
  Then all 96 bytes are zero
```

### REQ-LNK-07: Receive procedure
**Type:** Security
**Priority:** Must

`receive(frame)` runs these steps in this order.

| Step | Action |
|---|---|
| R1 | Parse (REQ-LNK-03). A link id that is not this link's is `MALFORMED`. Check `dir` (REQ-LNK-05), and that `counter + k` does not exceed the half's slice count (else `OUT_OF_RANGE`). No pad access, no state change on failure. |
| R2 | Check link status is `ACTIVE`, else `LINK_NOT_ACTIVE`. A `LINK_STALE` frame whose counter is at or above `rx.next` is refused `NOTICE_REFUSED` when `rx.after_notice` is set (REQ-LNK-15). No pad access, no state change. |
| R3 | If `counter < rx.next`, fail `STALE_COUNTER` (REQ-LNK-08), with the stale notice of REQ-LNK-15 when there is one. Apart from that notice: no pad access, no state change. |
| R4 | Read slice `counter`. Apply REQ-LNK-11. Compute the tag and compare with REQ-LNK-02. On mismatch apply REQ-LNK-10 and fail `BAD_TAG`. |
| R5 | Apply the fork check (REQ-LNK-09). On a fork, fail `CLONE_DETECTED`. |
| R6 | If `type` is `LINK_ALARM`: persist `rx.next = counter + 1`, `rx.last`, and status `SUSPECT_CLONE` with reason `PEER_ALARM`, then fail `PEER_ALARM`. |
| R6a | If `type` is `LINK_STALE`: evaluate it against `tx.last` as REQ-LNK-15 says, and fail `STALE_NOTICE`, `CLONE_DETECTED` or `MALFORMED`. |
| R7 | **Persist `rx.next = counter + k`, `rx.last = (counter, tag)` and `rx.erased_to = (old rx.next)`, and clear `rx.after_notice`, in one atomic write.** |
| R8 | If sealed, read the body slices, apply REQ-LNK-11 to each, and XOR. Overwrite every slice from the old `rx.next` to `counter + k - 1` with zeros, durably. |
| R9 | Return the body, `type`, `counter`, `sealed`, and `gap_slices = counter - (old rx.next)`. Zero-fill in-memory slices. |

The body is released to the caller only after R7. A crash after R7 and before R9 loses that one message; the application recovers by sending the request again in a new frame.

A frame with `counter > rx.next` and a valid tag is accepted. The skipped slices are never used; they are zeroed in R8. `gap_slices` is reported so the caller can log that slices were wasted or frames were lost.

`rx.erased_to` lags by one frame, by design. R7 records the old `rx.next`; the erasure in R8 is not followed by another state write; the next receive, or the next recovery, moves the watermark up. This saves one durable write per frame. It is safe because recovery runs after every interrupted operation, including a storage failure that does not kill the process (REQ-LNK-12; D-SLC-03).

**Acceptance Criteria:**
```gherkin
Scenario: In-order frame is accepted
  Given a receiver with rx.next = 3
  When it receives a valid unsealed frame at counter 3
  Then the body is returned and rx.next = 4 and gap_slices = 0

Scenario: Gap is accepted and reported
  Given a receiver with rx.next = 3
  When it receives a valid unsealed frame at counter 6
  Then the body is returned and rx.next = 7 and gap_slices = 3
  And slices 3 to 6 of the receive half are zero in storage

Scenario: State is durable before the body is released
  Given a storage port that records the order of its calls
  When receive returns a body
  Then the atomic write of rx.next and rx.last precedes the return

Scenario Outline: Tampered frame is rejected
  Given a valid frame at the expected counter modified by <mutation>
  When receive is called
  Then the result is BAD_TAG and rx.next is unchanged and rx.rejects increased by 1

  Examples:
    | mutation                       |
    | one body bit flipped           |
    | one tag bit flipped            |
    | type byte changed              |
    | SEALED flag toggled            |
    | prev_tag byte changed          |
    | counter changed to counter + 1 |
```

### REQ-LNK-08: Replay and late frames
**Type:** Security
**Priority:** Must

A frame whose counter is below `rx.next` is refused with `STALE_COUNTER`. The slice it names has been consumed and zeroed, so the frame cannot be verified. It may be a replay, a duplicate, a late frame, or noise; the receiver cannot tell and does not need to. It does not move a receive counter, does not count a reject, **and raises no clone alarm at the receiver**. The receiver's one reaction is the stale notice of REQ-LNK-15: a tagged statement of where its counter stands, built at most once per value of `rx.next`, which lets the sender judge for itself. Raising an alarm on a frame that cannot be authenticated would let anyone on the network force two parties to re-enroll in person by replaying old traffic. A different route to the same end is conceded: frames with wrong tags count toward the reject limit of REQ-LNK-10 (ledger R-18).

**Acceptance Criteria:**
```gherkin
Scenario: Replayed frame
  Given a frame that the receiver has already accepted
  When the same bytes are received again
  Then the result is STALE_COUNTER with a notice
  And the link status is still ACTIVE and rx.next, rx.last and rx.rejects are unchanged
  When the same bytes are received a third time
  Then the result carries the same notice and the state file is byte-identical to before the third time

Scenario: Late frame overtaken by a later one
  Given the receiver accepted the frame at counter 8 before the frame at counter 7 arrived
  When the frame at counter 7 arrives
  Then the result is STALE_COUNTER and the link status is still ACTIVE
```

### REQ-LNK-09: Fork check (clone detection)
**Type:** Security
**Priority:** Must

Each side stores, per half, the counter and tag of the last frame it sent (`tx.last`) or accepted (`rx.last`). Every frame carries its sender's `tx.last` as `prev`. After the tag verifies (R4), the receiver compares the frame's `prev` with its own `rx.last`:

| Receiver's `rx.last` | Frame's `prev` | Result |
|---|---|---|
| none | none | accept |
| none | present | accept (earlier frames were lost) |
| present | none | **FORK** |
| present | `prev_counter > rx.last.counter` | accept (frames in between were lost) |
| present | same counter, same tag | accept |
| present | same counter, different tag | **FORK** |
| present | `prev_counter < rx.last.counter` | **FORK** |

A fork means the receiver has accepted a validly tagged frame that the sender of this validly tagged frame does not know about. Two holders of the same slices exist. On a fork the engine:

1. If its send half has a slice left, builds one `LINK_ALARM` frame (type `0x01`, not sealed, empty body) with the normal send steps, **writing status `SUSPECT_CLONE` and the evidence (both counters, both tags) in the same atomic write as the alarm's counter (S2)**. There is no moment at which the alarm's slice is spent and the link is still `ACTIVE`.
2. If the send half is exhausted, persists status `SUSPECT_CLONE` with the evidence on its own. If the alarm's slice turns out to be all zero (REQ-LNK-11), the status written at S2 stands. In both cases there is no alarm frame.
3. Fails `CLONE_DETECTED`, returning the alarm frame, if there is one, for the caller to deliver. The body of the offending frame is not released.

`SUSPECT_CLONE` is terminal. Every later `send` and `receive` on the link fails `LINK_NOT_ACTIVE`. The only way forward is a new pad from a new in-person enrollment. A peer that accepts a `LINK_ALARM` enters the same state (R6), so both sides stop.

What this does and does not give (ledger C-06, R-02 to R-04): the clone's own frame is accepted when it arrives, because nothing distinguishes it. The alarm fires when the genuine sender's next frame is accepted. If instead a clone has taken the counters the genuine sender would use, so that its frames are stale, the stale notice of REQ-LNK-15 tells the genuine sender what the receiver accepted, and the sender raises the alarm itself (D-SLC-06). Loss, reordering and duplication of frames never cause a fork; only a successful forgery or a state rollback can cause a false one. **This replaces the session's rule "a slice number that comes up twice means a copied stick"**, which cannot work as stated: the receiver has erased the slice and cannot tell a clone from a replay.

**Acceptance Criteria:**
```gherkin
Scenario: Clone sends first, genuine sender is detected on its next accepted frame
  Given parties a and b on one link, and a byte-for-byte copy of a's pad directory called the clone
  And the clone sends frame X at counter 5 and b accepts it
  When a sends frame Y at counter 5
  Then b answers STALE_COUNTER
  When a sends frame Z at counter 6
  Then b's result is CLONE_DETECTED with an alarm frame
  And b's link status is SUSPECT_CLONE
  When a receives the alarm frame
  Then a's result is PEER_ALARM and a's link status is SUSPECT_CLONE

Scenario: Genuine sender first, clone is detected on its second frame
  Given the clone was copied when a's tx.next was 5
  And a has since sent a frame at counter 5 that b accepted
  When the clone sends a frame at counter 5
  Then b answers STALE_COUNTER and b's link status is ACTIVE
  When the clone sends another frame at counter 6
  Then b's result is CLONE_DETECTED

Scenario: Lost frames do not raise an alarm
  Given a sent frames at counters 5, 6 and 7 and only the frame at counter 7 reached b
  When b receives the frame at counter 7
  Then it is accepted with gap_slices = 2 and the link status is ACTIVE

Scenario: Suspect link refuses all traffic
  Given a link in status SUSPECT_CLONE
  When send or receive is called
  Then the result is LINK_NOT_ACTIVE and no slice is read

Scenario: First frame on a half after the peer already accepted one
  Given b has rx.last present
  When b receives a validly tagged frame with HAS_PREV clear
  Then b's result is CLONE_DETECTED
```

### REQ-LNK-10: Reject limit
**Type:** Security
**Priority:** Must

Every `BAD_TAG` increments `rx.rejects` and persists it before the result is returned. When `rx.rejects` reaches `REJECT_LIMIT` the engine persists status `LOCKED`. `LOCKED` is terminal in v1, like `SUSPECT_CLONE`. This caps the number of forgery attempts against a direction at 2^20 and gives the lifetime bound in ledger C-03.

**Acceptance Criteria:**
```gherkin
Scenario: Rejects are counted durably
  Given rx.rejects = 0
  When three frames with bad tags are received
  Then rx.rejects = 3 in the persisted state

Scenario: Limit locks the link
  Given a test build of the state with rx.rejects = REJECT_LIMIT - 1
  When one more frame with a bad tag is received
  Then the link status is LOCKED and a following valid frame fails LINK_NOT_ACTIVE
```

### REQ-LNK-11: An all-zero slice is never used as a key
**Type:** Security
**Priority:** Must

No all-zero slice is used as key material, whether to key a tag or to hide a body. The check applies to every slice the engine reads for use (D-SLC-03):

- on send, each of the `k` slices read in S3, before S4;
- on receive, the authentication slice in R4 before the tag is computed, and each body slice of a sealed frame in R8 before the XOR.

If any of them is 32 zero bytes, the engine persists status `LOCKED` with reason `ERASED_SLICE` and fails `ERASED_SLICE`. No frame and no body is returned. In R8 the frame has already been consumed by R7; it is lost and the link is locked.

A genuine slice is all zero with probability 2^-256 (ledger C-07). An all-zero slice in practice means the counter points into erased territory, because the state file was rolled back, or the pad is damaged. An all-zero authentication slice would produce a tag of 16 zero bytes for every message. An all-zero body slice would send 32 bytes of the body in clear, or on receive would hand back ciphertext as if it were the body.

Zeroed slices always form a prefix of a half (everything below the counter), so a rollback is caught at the authentication slice. The body-slice check covers a pad damaged in the middle.

**Acceptance Criteria:**
```gherkin
Scenario: Rolled-back send counter is caught
  Given a link that has sent 5 frames, whose state is then replaced by a copy saved after 2 frames
  When send is called
  Then the result is ERASED_SLICE and the link status is LOCKED and no frame is returned

Scenario: Zeroed receive slice is caught
  Given the receive half's slice at rx.next has been overwritten with zeros
  When a frame at that counter is received
  Then the result is ERASED_SLICE and the link status is LOCKED

Scenario: Zeroed body slice on send is caught
  Given the send half's slice at tx.next + 2 has been overwritten with zeros
  When a sealed 100-byte body is sent
  Then the result is ERASED_SLICE and the link status is LOCKED and no frame is returned

Scenario: Zeroed body slice on receive is caught
  Given a valid sealed frame with a 100-byte body at counter C from the peer
  And the receiver's slice C + 2 of the receive half has been overwritten with zeros
  When the frame is received
  Then the result is ERASED_SLICE and the link status is LOCKED and no body is returned
```

### REQ-LNK-12: Crash safety at every step boundary
**Type:** Security
**Priority:** Must

**Recovery.** When an engine is created over existing storage, before any `send` or `receive`, it zeroes every slice from `erased_to` to `next - 1` on each half and then persists `erased_to = next` for both. This closes the window left by a crash between a counter write and the erasure that follows it.

**A storage failure is a crash.** If a storage-port call throws during `send`, `receive` or recovery, the exception propagates to the caller, and the engine runs recovery again before its next `send` or `receive`. The engine never carries on past a failed storage call as if it had succeeded. Without this, a failed erasure would be followed by a watermark that says it happened (D-SLC-03).

A crash before S2 leaves no trace: no slice was read and no counter moved. The retry then starts at the same counter, and that is not reuse.

For a simulated crash (the storage port throws and the engine is discarded) at each boundary listed below, followed by a fresh engine over the same storage:

- Send: before S2, after S2, after S3, after S5, after S6.
- Receive: after R4, after R7, after R8.

these hold:

1. No slice index is covered by two frames ever returned by `send` on that half (ledger C-04).
2. The next `send` uses a counter at or above the crashed frame's `c + k` whenever S2 had completed.
3. A frame the crashed receive had persisted (R7 done) is `STALE_COUNTER` if delivered again.
4. After the fresh engine's recovery, every slice below `tx.next` on the send half and below `rx.next` on the receive half is zero in storage.
5. The peer accepts the next frame after a send-side crash, with `gap_slices` equal to the wasted slices, and no fork is raised.

**Acceptance Criteria:**
```gherkin
Scenario Outline: Crash during send never reuses a slice
  Given a storage port that fails at boundary <boundary> of the next send
  When send is called and fails, a fresh engine is created over the same storage, and send is called again
  Then the second frame covers no slice that the failed attempt read
  And for every boundary except "before S2" the second frame's counter is at or above the failed attempt's c + k
  And the peer accepts the second frame with link status ACTIVE

  Examples:
    | boundary  |
    | before S2 |
    | after S2  |
    | after S3  |
    | after S5  |
    | after S6  |

Scenario Outline: Crash during receive never re-accepts a frame
  Given a storage port that fails at boundary <boundary> of the next receive
  When receive is called and fails, a fresh engine is created, and the same frame is received again
  Then the frame is accepted at most once across both attempts

  Examples:
    | boundary |
    | after R4 |
    | after R7 |
    | after R8 |

Scenario Outline: Storage failure without a restart is recovered before the next operation
  Given a storage port whose next zeroSlices call fails once
  When <operation> is called and throws, and the same engine then completes another <operation>
  Then every slice below tx.next on the send half and below rx.next on the receive half is zero in storage

  Examples:
    | operation                |
    | send of a sealed frame   |
    | receive of a sealed frame |

Scenario: Random operation sequences with random crashes
  Given 1,000 generated sequences of sends, receives, drops, duplicates and crashes at random boundaries on a 64-slice pad, in which every stale notice produced is either delivered to the other side or dropped
  When each sequence is run
  Then in every sequence no slice index is covered by two returned frames
  And no frame is accepted twice
  And no link reaches SUSPECT_CLONE
  And no half has built more than 2 * n + 2 stale notices, n being the non-notice frames it accepted
```

### REQ-LNK-13: Storage port and serialization
**Type:** Functional
**Priority:** Must

The engine reaches storage only through a port with these synchronous operations:

| Operation | Contract |
|---|---|
| `readMeta()` | Returns the immutable pad metadata (link id, parties, owner role, slices per half). |
| `readState()` | Returns the mutable state. Throws `INVALID_STATE` if it is missing or unreadable. Never returns defaults. |
| `writeState(state)` | Replaces the state atomically and durably before returning. |
| `readSlices(half, from, count)` | Returns a fresh buffer of `count * 32` bytes. |
| `zeroSlices(half, from, count)` | Overwrites with zeros, durably before returning. |

The in-memory implementation with fault injection that the tests use is test support, not core. It lives in `packages/link/test/memory-storage.ts`, is not exported by `@chitpad/link`, and has no manifest entry. Tests in other packages import it by relative path. A storage that does not persist counters must not be reachable from production code (D-SLC-03).

The engine is synchronous: one `send` or `receive` runs to completion before the next starts. Nothing may interleave between S1 and S7 or between R1 and R9 on one link.

**Acceptance Criteria:**
```gherkin
Scenario: Missing state fails closed
  Given a storage port whose readState throws INVALID_STATE
  When send or receive is called
  Then the result is INVALID_STATE and no slice is read
```

### REQ-LNK-14: Portability
**Type:** Non-Functional
**Priority:** Must

`packages/link/src/**` uses only ECMAScript and Web-standard globals (`Uint8Array`, `DataView`, `TextEncoder`, `TextDecoder`). No `node:` import, no `Buffer`, no `process`. Enforced by REQ-LED-04 and REQ-LED-05.

**Acceptance Criteria:**
```gherkin
Scenario: Link package passes the portable-directory rules
  Given the repository at HEAD
  When "npm run lint:core" runs
  Then it reports no CORE-IMPORT or CORE-GLOBAL finding under packages/link/src/
```

### REQ-LNK-15: Authenticated stale notice
**Type:** Security
**Priority:** Must

A frame whose counter is below `rx.next` cannot be verified, so the receiver cannot raise an alarm on it (REQ-LNK-08). But a genuine holder whose fresh frames are all stale has been overtaken by a clone, and must be told in a way it can trust. The receiver therefore answers a stale frame with a tagged statement of where its receive counter stands, and the holder compares that statement with what it has itself sent (D-SLC-06). This is the fork check of REQ-LNK-09 run from the sender's side.

**The frame.** Type `0x02`, `LINK_STALE`, not sealed. The body is exactly 24 bytes: `rx_next` (4 bytes, big-endian), `last_counter` (4 bytes, big-endian), `last_tag` (16 bytes). They are the issuer's `rx.next` and `rx.last` for the half the stale frame came in on. (`rx.last` always exists when `rx.next` is above zero.)

**Issuing.** When a frame fails R3 the engine attaches a notice to the `STALE_COUNTER` result:

1. If a notice is stored (`rx.notice`) and its `rx_next` equals the current `rx.next`, that stored frame is returned again, byte for byte. Nothing is spent and nothing is written.
2. Otherwise the engine builds a new notice with the normal send steps S1 to S7, and in S6 also stores it as `rx.notice`. One slice of the send half is spent.
3. If the send half has no slice left, no notice is attached. A stored notice that is older than the current `rx.next` is never returned.

**Accepting.** A `LINK_STALE` frame whose counter is at or above `rx.next`:

1. is refused with `NOTICE_REFUSED`, with no pad access and no state change, when `rx.after_notice` is set, that is, when the last frame accepted on this half was itself a `LINK_STALE`;
2. otherwise passes R4 (tag) and R5 (chain check) like any frame, and is then evaluated against the receiver's own `tx.last`. **It is a fork when `tx.last` is none, or when the notice's `rx_next` is above `tx.last.counter` and the notice's `last_counter` and `last_tag` are not exactly `tx.last`.**
3. Not a fork: persist `rx.next = counter + 1`, `rx.last` and `rx.after_notice = true` (R7), zero the slices (R8), and fail `STALE_NOTICE` carrying the notice's `rx_next`. The link stays `ACTIVE`.
4. A fork: build one `LINK_ALARM` whose counter is the larger of `tx.next` and the notice's `rx_next`, if that counter exists in the half. The slices skipped to get there are spent and zeroed. Status `SUSPECT_CLONE` and the evidence are written in the alarm's S2 write, as in REQ-LNK-09. Fail `CLONE_DETECTED` with the alarm, or with none. The jump is safe because the counter it jumps to comes from a verified frame.
5. A body that is not 24 bytes: consume the frame as in 3 and fail `MALFORMED`.

Accepting any frame that is not a `LINK_STALE` clears `rx.after_notice`.

**Why it does not raise false alarms.** In every honest history the peer's `rx.next` never exceeds the counter of a frame the sender has sent without the peer's `rx.last` being that very frame. Lost frames leave the peer behind (`rx_next` at or below `tx.last.counter`). A duplicate or late frame leaves `rx.last` equal to `tx.last`, or behind it. A sender that crashed has, at worst, spent counters without sending. A notice that arrives late describes an older state, which is behind too.

**Why it catches the clone.** A fresh genuine frame is stale only if the peer accepted something the sender did not send. The notice is rebuilt whenever `rx.next` has changed, so the one the sender receives states the current `rx.next`, which is above the frame it just sent, with a `last` that is not that frame.

**What unauthenticated input can cost.** A stale frame is not authenticated, and it can make the receiver spend a slice. The spend is bounded: one notice per value of `rx.next`, and `rx.next` changes at most twice per non-notice frame accepted (once for that frame, once for the single notice that may be accepted before the next non-notice frame). So a party builds at most `2 * (non-notice frames it has accepted) + 2` notices in the life of a half, whatever is replayed at it. Without rule 1 of "Accepting", an attacker with no key could bounce notices between two honest parties and drain both pads.

**What it does not give** (ledger R-03): nothing if the stale frame never reaches the peer or the notice never reaches the holder; nothing if the peer's send half is exhausted; and when the clone has used the last slice, the holder's alarm cannot be delivered, so only the holder stops.

**Acceptance Criteria:**
```gherkin
Scenario: A clone that jumps to the last slice is detected by the genuine holder
  Given parties a and b on one link and a byte-for-byte copy of a's pad directory called the clone
  And the clone sends a frame at the last slice of the half and b accepts it
  When a sends a fresh frame
  Then b answers STALE_COUNTER with a notice
  When a receives the notice
  Then a's result is CLONE_DETECTED and a's link status is SUSPECT_CLONE

Scenario: A clone that jumps part of the way stops both sides
  Given the clone sends a frame 50 slices above a's next counter and b accepts it
  When a sends a fresh frame and receives the notice b answers with
  Then a's result is CLONE_DETECTED with an alarm frame whose counter equals the notice's rx_next
  When b receives that alarm frame
  Then b's link status is SUSPECT_CLONE

Scenario Outline: A stale frame from an honest history raises no alarm
  Given <history>
  When the stale frame is delivered to b and a receives the notice b answers with
  Then a's result is STALE_NOTICE and both links are ACTIVE

  Examples:
    | history                                                              |
    | b accepted a's latest frame and the same frame is delivered again    |
    | a sent frames at counters 7 and 8, b accepted 8, then 7 arrives      |
    | a sent three frames, b accepted only the first, and the first is replayed |
    | a crashed after S2 of a frame that was never sent, and an old frame is replayed |

Scenario: One notice per receive counter
  Given b has accepted a frame from a and b's tx.next is T
  When 1,000 stale frames are delivered to b, replays and fabricated frames with any counter below rx.next
  Then every result is STALE_COUNTER carrying the same notice bytes
  And b's tx.next is T + 1 and after the first of them b's state file does not change

Scenario: Two notices in a row are refused
  Given a has accepted a LINK_STALE frame from b
  When a receives another validly tagged LINK_STALE frame from b at a higher counter
  Then the result is NOTICE_REFUSED, no slice was read and a's state is unchanged

Scenario: Notices cannot be bounced between honest parties
  Given honest parties a and b that each accepted one application frame
  When for 1,000 rounds an old frame is replayed to each side and every notice produced is delivered to the other side
  Then neither side has built more than 4 notices
  And both links are ACTIVE

Scenario: No slice left for a notice
  Given b's send half is exhausted
  When a stale frame is delivered to b
  Then the result is STALE_COUNTER with no notice and b's state is unchanged

Scenario: A stale notice with a wrong body length is consumed and rejected
  Given a validly tagged LINK_STALE frame whose body is 23 bytes
  When it is received
  Then the result is MALFORMED and rx.next has advanced past it and the link is ACTIVE
```

## Traceability

| REQ | Gherkin scenario | Planned test file or E2E id |
| --- | ---------------- | --------------------------- |
| REQ-LNK-01 | RFC 8439 section 2.5.2 vector | `packages/link/test/poly1305.test.ts` |
| REQ-LNK-01 | RFC 8439 appendix A.3 vectors | `packages/link/test/poly1305.test.ts` |
| REQ-LNK-01 | Differential test against libsodium | `packages/link/test/poly1305.test.ts` |
| REQ-LNK-01 | Differential test against a BigInt reference | `packages/link/test/poly1305.test.ts` |
| REQ-LNK-02 | Equal tags | `packages/link/test/tags-equal.test.ts` |
| REQ-LNK-02 | A single differing bit at any position is detected | `packages/link/test/tags-equal.test.ts` |
| REQ-LNK-02 | All 128 single-bit differences are detected | `packages/link/test/tags-equal.test.ts` |
| REQ-LNK-03 | Encode then parse round trip | `packages/link/test/frame.test.ts` |
| REQ-LNK-03 | Malformed frame is rejected before any pad access (10 examples) | `packages/link/test/frame.test.ts` |
| REQ-LNK-04 | Slices consumed (6 examples) | `packages/link/test/engine.test.ts` |
| REQ-LNK-04 | Sealed round trip | `packages/link/test/engine.test.ts` |
| REQ-LNK-04 | Sealed body is not read before the tag verifies | `packages/link/test/engine.test.ts` |
| REQ-LNK-05 | Simultaneous sends use different halves | `packages/link/test/engine.test.ts` |
| REQ-LNK-05 | Reflected frame is rejected | `packages/link/test/engine.test.ts` |
| REQ-LNK-05 | Undefined direction value is rejected | `packages/link/test/engine.test.ts` |
| REQ-LNK-06 | Counter is durable before the pad is read | `packages/link/test/engine.test.ts` |
| REQ-LNK-06 | Reserved type is refused | `packages/link/test/engine.test.ts` |
| REQ-LNK-06 | Exhausted pad | `packages/link/test/engine.test.ts` |
| REQ-LNK-06 | Sent slices are zeroed | `packages/link/test/engine.test.ts` |
| REQ-LNK-07 | In-order frame is accepted | `packages/link/test/engine.test.ts` |
| REQ-LNK-07 | Gap is accepted and reported | `packages/link/test/engine.test.ts` |
| REQ-LNK-07 | State is durable before the body is released | `packages/link/test/engine.test.ts` |
| REQ-LNK-07 | Tampered frame is rejected (6 examples) | `packages/link/test/engine.test.ts` |
| REQ-LNK-08 | Replayed frame | `packages/link/test/engine.test.ts` |
| REQ-LNK-08 | Late frame overtaken by a later one | `packages/link/test/engine.test.ts` |
| REQ-LNK-09 | Clone sends first, genuine sender is detected on its next accepted frame | `packages/link/test/fork.test.ts` |
| REQ-LNK-09 | Genuine sender first, clone is detected on its second frame | `packages/link/test/fork.test.ts` |
| REQ-LNK-09 | Lost frames do not raise an alarm | `packages/link/test/fork.test.ts` |
| REQ-LNK-09 | Suspect link refuses all traffic | `packages/link/test/fork.test.ts` |
| REQ-LNK-09 | First frame on a half after the peer already accepted one | `packages/link/test/fork.test.ts` |
| REQ-LNK-10 | Rejects are counted durably | `packages/link/test/engine.test.ts` |
| REQ-LNK-10 | Limit locks the link | `packages/link/test/engine.test.ts` |
| REQ-LNK-11 | Rolled-back send counter is caught | `packages/link/test/engine.test.ts` |
| REQ-LNK-11 | Zeroed receive slice is caught | `packages/link/test/engine.test.ts` |
| REQ-LNK-11 | Zeroed body slice on send is caught | `packages/link/test/engine.test.ts` |
| REQ-LNK-11 | Zeroed body slice on receive is caught | `packages/link/test/engine.test.ts` |
| REQ-LNK-12 | Crash during send never reuses a slice (5 examples) | `packages/link/test/crash.test.ts` |
| REQ-LNK-12 | Crash during receive never re-accepts a frame (3 examples) | `packages/link/test/crash.test.ts` |
| REQ-LNK-12 | Storage failure without a restart is recovered before the next operation (2 examples) | `packages/link/test/crash.test.ts` |
| REQ-LNK-12 | Random operation sequences with random crashes | `packages/link/test/crash.test.ts` |
| REQ-LNK-13 | Missing state fails closed | `packages/link/test/engine.test.ts` |
| REQ-LNK-14 | Link package passes the portable-directory rules | `tools/check-core.test.mjs` |
| REQ-LNK-15 | A clone that jumps to the last slice is detected by the genuine holder | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | A clone that jumps part of the way stops both sides | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | A stale frame from an honest history raises no alarm (4 examples) | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | One notice per receive counter | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | Two notices in a row are refused | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | Notices cannot be bounced between honest parties | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | No slice left for a notice | `packages/link/test/notice.test.ts` |
| REQ-LNK-15 | A stale notice with a wrong body length is consumed and rejected | `packages/link/test/notice.test.ts` |

## Verified facts

All runs: 2026-12-05, Node 26.13.1 on Windows, in a scratch directory outside the repository (the repository has no commit yet). `libsodium-wrappers-sumo` 0.8.4 reporting libsodium 1.0.22.

| Fact the spec relies on | Source |
| ----------------------- | ------ |
| libsodium `crypto_onetimeauth` returns the RFC 8439 section 2.5.2 tag for that key and message. | Scratch script `verify.cjs`; printed `true` (measured once; the script was not kept). |
| The standard `libsodium-wrappers` 0.8.4 build exports no `onetimeauth` function; the sumo build does. | `Object.keys(sodium).filter(k => /onetimeauth/i.test(k))` printed `[]` for the standard build. |
| The sumo bundle is 1,197,602 bytes and contains `crypto_generichash`, `crypto_hash_sha256`, `crypto_sign`, `crypto_box`, `crypto_scalarmult`, `crypto_stream_chacha20`, `WebAssembly`. | Substring search of `libsodium-sumo.js` in the same script. |
| Loading the sumo build calls `node:crypto.randomBytes(4)` 73 times; `crypto_onetimeauth` and `crypto_onetimeauth_verify` call no random function. | Scratch script `rngtrace.cjs`, which wraps `randomBytes`, `randomFillSync`, `getRandomValues` and `Math.random` before loading (measured once; the script was not kept). |
| A Poly1305 using ten 13-bit limbs and no `BigInt` equals libsodium on 5,526 inputs; so does a `BigInt` reference. | `verify.cjs`: "5526 cases; bigint-ref mismatches=0; limb-proto mismatches=0" (measured once; the script was not kept). |
| With a 32-byte all-zero key, libsodium returns a 16-byte all-zero tag for two different messages. | `verify.cjs` (measured once; the script was not kept). |
| `8 * ceil(L/16) / 2^106` is 2^-97 at `L = 1024`, 2^-87 at 2^20, 2^-83 at 2^24; times 2^20 attempts is 2^-63. | `verify.cjs` arithmetic (measured once; the script was not kept). |
| libsodium's documentation states no numeric forgery bound and says a cipher-generated key makes security depend on the cipher. | `https://doc.libsodium.org/advanced/poly1305`, fetched 2026-12-05. |
| RFC 8439 section 4 states rejection "with a probability of 1-(n/(2^102)) for a 16n-byte message". | `https://www.rfc-editor.org/rfc/rfc8439.txt`, fetched 2026-12-05. |
| The bound `8 * ceil(L/16) / 2^106` for a one-time authenticator, attributed to Bernstein 2005 Theorem 3.3. | Wikipedia "Poly1305", fetched 2026-12-05. Secondary source; the primary PDF was not text-extractable in the session. |
| The stale-notice rules of REQ-LNK-15, modelled on counters and tags alone: in 20,000 random honest histories under an adversary that drops, duplicates, reorders, replays, fabricates frames and carries notices to either side, no link was flagged and no half built more than `2n + 2` notices; in 20,000 random clone strategies (application and notice-typed frames, jumps, notices triggered and discarded in advance) the genuine holder's next command raised an alarm every time; one clone frame at the last slice was detected by the holder. | Scratch script `notice-model.mjs`, Node 26.13.1, 2026-12-05 (measured once; the script was not kept). |
| The same model with one rule removed fails: without the notice, 13,476 of 20,000 clone strategies go undetected; without the refusal of a second notice in a row, the `2n + 2` bound is broken in 41 honest histories; without rebuilding the notice when `rx.next` changes, 4,473 clone strategies go undetected. | Same script, three mutants (measured once; the script was not kept). |

## Security Requirements

- No slice keys two frames (REQ-LNK-06, REQ-LNK-12). This is the property everything else depends on.
- State is persisted before use on send and before release on receive (REQ-LNK-06, REQ-LNK-07).
- Tags are compared only with `tagsEqual` (REQ-LNK-02).
- No pad access happens for a frame that fails structural checks (REQ-LNK-03). A stale counter leads to no pad access on the receive half, and to at most the one notice of REQ-LNK-15 on the send half (REQ-LNK-08).
- No alarm or state change is ever triggered by a frame that has not passed tag verification, except the reject counter and the lock it sets at the reject limit (REQ-LNK-10, R-18), and the lock of REQ-LNK-11 when the receiver finds its own authentication slice zeroed, and the stale notice of REQ-LNK-15, whose cost is bounded (ledger C-15).
- The engine never logs or returns slice bytes. Errors carry codes and counters only.

## Pipeline Contract

See `slice-plan.md`. No deployment is in scope.

## Technical Constraints

- The engine is synchronous over a synchronous storage port. A future Cloudflare Durable Object port would need an asynchronous storage port with the same step order; that is not designed here.
- Counters are 32-bit. A sealed 16 MiB body consumes 524,288 slices; the demo pad (32,768 slices per half) cannot carry one.

## Open Questions / Assumptions

None open. Recorded with the user's decisions (2026-12-05) in `slice-plan.md`. Those that touch this document, both decided as recommended: OQ-SLC-03 (16 MiB cap), OQ-SLC-08 (libsodium as a test-only oracle). Raised by the B5 audit and decided by the user: OQ-SLC-12, the authenticated stale notice, is built (REQ-LNK-15, D-SLC-06).
