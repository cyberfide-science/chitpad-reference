# Feature: Pad Files, Pad Manager and Provisioning Tool
**ID:** FEAT-PAD-01
**Status:** Spec Ready (amended through D-SLC-19; see `slice-plan.md` for open questions)
**Created:** 2026-12-05

## Overview

A pad is the shared random material behind one link. This document fixes how a pad is laid out on disk, the one process allowed to touch it (the pad manager, `@chitpad/padmgr`), and the tool that creates it (`@chitpad/provision`).

The pad manager implements the storage port of the link engine (`link-layer.md`, REQ-LNK-13) with files and exposes a small local API. Witness nodes and clients ask it for frames and bodies. They never open a pad file and never receive a link-pad byte; what they hold of the capability pad is the two start tokens (R-16).

The provisioning tool creates a pad by XOR-ing independent entropy sources and writes two copies for hand delivery. In v1 the only built-in source that needs no hardware is a placeholder that reads the operating system's generator. That source is a stretched seed, not a pad, and is labelled as such everywhere it shows up.

## Requirements

### REQ-PAD-01: Pad directory format
**Type:** Functional
**Priority:** Must

One copy of a pad is one directory. In the slice a directory stands in for a removable stick. The pad is used in place; it is never copied into another location (ledger A-02).

| File | Content | Written by |
|---|---|---|
| `pad.json` | Immutable metadata. | Provisioning tool, once. |
| `a2b.pad` | `slices_per_half * 32` raw bytes. Half used for frames sent by party `a`. | Provisioning tool; then zeroed slice by slice by the pad manager. |
| `b2a.pad` | Same size. Half used for frames sent by party `b`. | Same. |
| `state.json` | Mutable link state (REQ-PAD-02). | Provisioning tool writes the initial state; then only the pad manager. |
| `lock` | Process id of the pad manager using this directory. | Pad manager. |

Slice `i` of a half is the 32 bytes at file offset `i * 32`.

`pad.json`:

```json
{
  "format": "chitpad-pad/1",
  "link_id": "alice.w1.1",
  "a": "alice",
  "b": "w1",
  "owner": "a",
  "slice_bytes": 32,
  "slices_per_half": 32768,
  "created_at": "2026-12-05T20:00:00Z",
  "entropy": {
    "class": "PLACEHOLDER_COMPUTATIONAL",
    "sources": [
      { "kind": "placeholder-os", "class": "PLACEHOLDER_COMPUTATIONAL" }
    ]
  }
}
```

- A party id matches `^[a-z][a-z0-9-]{0,19}$`.
- `link_id` is `<a>.<b>.<epoch>`, where `epoch` is a decimal integer from 1 to 9999. A re-enrollment between the same two parties uses the next epoch.
- `owner` says which party holds this copy (`"a"` or `"b"`). The two copies differ only in `owner`.
- `created_at` is informational and untrusted.

**Acceptance Criteria:**
```gherkin
Scenario: Provisioned directory has the specified files and sizes
  Given a pad provisioned with --slices 1024
  When each output directory is listed
  Then it contains pad.json, a2b.pad, b2a.pad and state.json
  And a2b.pad and b2a.pad are each 32,768 bytes
  And pad.json validates against the fields above with owner "a" in one directory and "b" in the other

Scenario Outline: Invalid pad directory is refused at registration
  Given a pad directory with <defect>
  When it is registered with the pad manager
  Then the response is 400 INVALID_PAD and no link is created

  Examples:
    | defect                                         |
    | a2b.pad one byte short                         |
    | pad.json missing the entropy field             |
    | owner that does not match the manager's party  |
    | link_id that is not a.b.epoch of its own a and b |
    | no state.json                                  |
```

### REQ-PAD-02: State file. Atomic, durable, fail closed
**Type:** Security
**Priority:** Must

`state.json` holds the link state defined in `link-layer.md`:

```json
{
  "format": "chitpad-state/1",
  "status": "ACTIVE",
  "status_reason": null,
  "tx": { "next": 0, "erased_to": 0, "last": null },
  "rx": { "next": 0, "erased_to": 0, "last": null, "rejects": 0, "notice": null, "after_notice": false }
}
```

`last` is `null` or `{ "counter": <integer>, "tag": "<32 hex characters>" }`. `notice` is `null` or `{ "rx_next": <integer>, "frame": "<the whole notice frame in hex>" }`, and `after_notice` is a boolean (REQ-LNK-15). A state file without these two fields is `INVALID_STATE`. The format name stays `chitpad-state/1`, since no pad exists outside test fixtures (D-SLC-06).

`writeState` does, in order: write the full new content to `state.json.tmp-<pid>` in the same directory, where `<pid>` is the pad manager's process id (`writeFileDurable`, D-SLC-19 lane E); `fsync` that file; rename it over `state.json`; `fsync` the directory where the platform allows it. On Windows a directory cannot be fsynced (the call fails with `EPERM`); the step is skipped there. `writeState` returns only after all of this.

`readState` parses and validates every field. If the file is missing, is not valid JSON, has a wrong `format`, or holds a counter that is negative, not an integer, above `slices_per_half`, or with `erased_to > next`, it throws `INVALID_STATE`. **The pad manager never creates a state file and never substitutes defaults.** A link with invalid state is unusable until a new pad is provisioned. It is still loaded and listed, so the fault is visible: `GET /v1/links` shows it with status `INVALID_STATE` (REQ-PAD-06), and `send` and `receive` on it answer 500 `INVALID_STATE` (D-SLC-04). A leftover temporary file, `state.json.tmp` or `state.json.tmp-<digits>` for any process id, is deleted at startup and never read (D-SLC-19 E-am3).

**Acceptance Criteria:**
```gherkin
Scenario: State survives a kill between operations
  Given a pad manager that has completed 5 sends on a link
  When the process is killed without warning and a new pad manager starts
  Then the link reports tx_next = 5

Scenario Outline: Unusable state fails closed
  Given a registered link whose state.json is <defect>
  When the pad manager starts and a send is requested on that link
  Then the response is 500 INVALID_STATE
  And the pad files are byte-identical to before the request

  Examples:
    | defect                           |
    | deleted                          |
    | truncated to half its length     |
    | valid JSON with tx.next = -1     |
    | valid JSON with tx.erased_to greater than tx.next |

Scenario: Leftover temporary file is ignored
  Given a state.json with tx.next = 5 and a state.json.tmp with tx.next = 99
  When the pad manager starts
  Then the link reports tx_next = 5 and state.json.tmp no longer exists

Scenario: Leftover temporary file of another process is ignored
  Given a state.json with tx.next = 5 and a state.json.tmp-4242 with tx.next = 99
  When the pad manager starts
  Then the link reports tx_next = 5 and state.json.tmp-4242 no longer exists
```

### REQ-PAD-03: Erasure, and what it does not promise
**Type:** Security
**Priority:** Must

`zeroSlices` overwrites the byte range in place with zeros and fsyncs the pad file before returning. The pad files never change size. When the pad manager starts it runs the engine's recovery for every registered link (REQ-LNK-12), so that every slice below a persisted counter is zero before any request is served.

**Caveat, to appear in the operator documentation and in the `--help` text of both binaries:** on flash media (USB sticks, SD cards, SSDs) and on copy-on-write or journaled file systems, an in-place overwrite does not reliably destroy the old bytes. On such media a used slice counts as erased only when the medium is physically destroyed (ledger A-05). No output of any chitpad program describes a slice or a pad as "securely erased".

**Acceptance Criteria:**
```gherkin
Scenario: Used slices are zero on disk
  Given a link on which a sealed 100-byte frame was sent at counter 0
  When a2b.pad (for owner a) is read directly from disk
  Then bytes 0 to 159 are zero and the file size is unchanged

Scenario: Recovery zeroes slices left by a crash
  Given a state.json with rx.next = 10 and rx.erased_to = 6 and non-zero bytes in slices 6 to 9 of the receive half
  When the pad manager starts
  Then slices 6 to 9 are zero on disk and the state has rx.erased_to = 10

Scenario: Help text carries the flash caveat
  When "chitpad-padmgr --help" and "chitpad-provision --help" are run
  Then each output contains the words "flash" and "physically destroyed"
  And neither output contains "securely erased"
```

### REQ-PAD-04: One process owns the pads
**Type:** Security
**Priority:** Must

`chitpad-padmgr --party <id> --data-dir <dir> --port <n>` is the only program that opens `*.pad` and `state.json` after provisioning.

- **One manager per data directory.** At start it takes the lock `<data-dir>/padmgr.lock` by the procedure below. If it cannot, it exits with code 3.
- **One manager per pad directory.** It takes `<pad-dir>/lock` the same way for every registered link. If it cannot, registration fails with `PAD_LOCKED`, and at startup that link is unavailable.
- **The lock is checked before every operation.** Before each `send` and `receive` the manager reads the pad directory's `lock` and confirms it still names its own process id. If it does not, the manager answers 423 `PAD_LOCKED`, touches no pad or state file, and stops serving that link.
- **Loopback only.** It listens on `127.0.0.1`. There is no option to bind another address.
- **Serialized.** Requests for one link are processed one at a time, in arrival order.
- When ready it prints one JSON line to stdout: `{"listening":{"host":"127.0.0.1","port":<n>},"party":"<id>"}`. `--port 0` picks a free port.
- **A port that `fetch` refuses is never used** (D-SLC-08). Every caller reaches the manager with Node's `fetch`, which will not connect to the ports the Fetch standard blocks; a manager on one of them would be unreachable and nothing would say why. `--port` with such a number is exit code 2, before anything is bound. With `--port 0` the manager binds again, up to 50 times, while the port it is handed is one of them. The list is kept once, as `FETCH_BLOCKED_PORTS` in `@chitpad/local`: 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080. The same rule holds for `chitpad-witness serve` (REQ-WIT-03) and for witness URLs in the client's configuration (REQ-WIT-09). A test checks the list in both directions as far as a test can. Every listed port is refused, and no other port from 1 to 65535 is, both asked of the reserved host `chitpad-probe.invalid`, which can never resolve, so that the check connects to nothing. A sample of unlisted ports, each with a server the test started on `127.0.0.1`, is connected to and answers (D-SLC-10). It cannot show the list is complete for a later Node. If a later Node blocks a port that is not on it, a manager that lands there with `--port 0` is unreachable until it is restarted (D-SLC-09).

`<data-dir>/links.json` lists the registered pad directories. At startup a directory whose `pad.json` or pad file sizes are invalid, or whose lock is held by another live process or could not be read or created through all 12 attempts of the lock procedure (D-SLC-13), is logged as unavailable and skipped; the manager starts without it. A skipped directory stays in `links.json`, so a later start can load it (D-SLC-04). Other packages never construct a path to a pad file; they pass a pad directory path only to the registration endpoint. Only `packages/padmgr/src/` and `packages/provision/src/` contain the file names `a2b.pad`, `b2a.pad` and `state.json`.

**Lock procedure** (D-SLC-05). It is implemented once, in the package `@chitpad/local`, and is also used by the witness node and the client (REQ-WIT-11). It uses only exclusive creation, rename and deletion, so it also works on FAT and exFAT media, which have no hard links.

1. Create `lock` with open flag `wx` and write the process id into it. If that succeeds, the lock is held.
2. If `lock` already exists, read it. If it is empty, or does not hold a process id, or names a live process, the lock is **held by someone else**: fail. An empty lock is one being written at this moment, or one left by a crash in that instant; it is never treated as stale. An operator removes it by hand after checking that no manager is running.
3. If it names a process that is gone, create `lock.takeover` with `wx`. If that fails, another process is taking the lock over, or one crashed while doing so: fail, with a message that names `lock.takeover` and says it must be removed by hand once no chitpad process is using the directory (D-SLC-07, ledger R-15).
4. Holding `lock.takeover`, read `lock` again. If it no longer names the same dead process, delete `lock.takeover` and fail. Otherwise log the takeover, write the process id to a temporary file, rename that file over `lock`, and delete `lock.takeover`. The lock is held.

`lock` is never deleted during a takeover, only replaced, so there is no moment at which a third process can create it. On release a manager deletes `lock` only if it still names that manager. What the procedure cannot do is in ledger R-15.

**No fairness is promised** (D-SLC-16). The procedure guarantees at most one holder at a time. It does not order waiters or bound how long one process may wait, and a process that keeps retrying can lose every race. Nothing in chitpad waits for a lock. A second process that finds a lock held fails (exit code 3, `PAD_LOCKED` or `CLIENT_BUSY`).

**Sharing errors** (D-SLC-13). On Windows a file that another process is deleting, or has open without sharing, cannot be opened, read, renamed over or deleted for a moment: the call fails with `EPERM`, `EACCES` or `EBUSY`. When one process releases a lock while another is reading it, a third that opens it in that moment gets `EPERM`. These three codes are the **sharing errors**. They are treated the same on every platform; on POSIX they are not expected from this procedure, and if one persists the result is the same as below.

- **Where they are caught.** A sharing error from any file operation of steps 1 to 4, on `lock`, `lock.takeover` or the temporary file, ends the current **attempt**, with one exception below. If this attempt created `lock.takeover`, it is deleted first. Then the procedure pauses and starts again at step 1. The new attempt judges `lock` from scratch: a lock that now names a live process is held, whatever an earlier attempt read.
- **The exception: deleting `lock.takeover`.** That delete never ends an attempt, because after a successful rename the process already holds the lock. A sharing error on it is retried with the same pauses, up to 12 times. If it still fails, the attempt's outcome stands (after a successful rename, the lock is held) and `lock.takeover` is left behind, which a later takeover reports as step 3 says.
- **What is not a sharing error.** Every other error code is a real failure and is thrown at once, unchanged, with no pause: `EIO`, `ENOSPC`, `ENOTDIR`, `EROFS`, and `ENOENT` from creating `lock` (the directory is missing) or from the rename (the temporary file is gone). `ENOENT` from reading `lock` in step 2 keeps its meaning: the lock vanished, and the next attempt starts at once, with no pause. `EEXIST` keeps its meaning in steps 1 and 3.
- **The bound.** At most **12 attempts**. Between an attempt that ended in a sharing error and the next one the process pauses, in turn, **1, 2, 4, 8, 16, 32, 64, 128, 200, 200 and 200 ms** (855 ms requested in all). The pause is synchronous (`Atomics.wait` on a private `Int32Array`), because the procedure is synchronous and is called on the request path of the pad manager. Windows rounds a short wait up to its timer tick, so in practice the pauses total about 1 s; measured, D-SLC-13. Every attempt counts toward the 12, including one that ended because `lock` vanished.
- **When the bound is reached.** If the last attempt ended in a sharing error, the procedure throws `LockedError` with `pid` 0, `takeoverFile` null and `osCode` set to that error's code, and the message `lock <path> could not be read or created: <code> on each of 12 attempts (another process has it open or is removing it)`. It never throws the operating system's error for a sharing error. A caller treats this `LockedError` as it treats every other: the lock is not taken, and the caller fails closed with its held outcome (exit code 3, `PAD_LOCKED` or `CLIENT_BUSY`). If the last attempt ended because `lock` vanished, the `LockedError` has `osCode` null, as before.
- **Reading one's own lock** (`holds`, used before every operation and on release). A sharing error on the read is retried with the same pauses, up to 12 reads. If every read fails, `holds` returns **false**: a lock that cannot be read is not shown to name this process, and the caller fails closed (the manager answers 423 `PAD_LOCKED` and stops serving the link; the witness node answers 503 `WITNESS_LOCKED`).
- **Release.** If `holds` is false, the file is left alone. If it is true, `lock` is deleted, and a sharing error on the delete is retried with the same pauses, up to 12 times. If every delete fails, release leaves `lock` in place and throws nothing: the file names this process, so it stays held while the process lives and is stale, and taken over, once it has ended.
- **What the retry may never do.** It never takes over a lock that names a live process, never deletes `lock` outside release, never treats a sharing error as success, and never lets two processes hold one lock. Only two things make a process the holder, as before: its own exclusive creation of `lock` succeeds (step 1), or its rename succeeds while it holds `lock.takeover` after reading, twice, the same dead process id (step 4).
- **Interface.** `acquireLock(path, pid, onStale, fs, pause)` gains a fifth parameter `pause: (ms: number) => void`, defaulting to the synchronous wait above, so that tests fix the order of events without waiting. `LockedError` gains `readonly osCode: string | null`. Callers that already map `LockedError` need no new branch. The pad manager adds the code where it reports a lock it could not take: the 423 `PAD_LOCKED` detail of a registration carries `"os_code": "<code>"` when `osCode` is set (and only then); the startup line reads `link unavailable at startup (PAD_LOCKED, <code>): <dir>`, and stays `(PAD_LOCKED)` when there is no code; the message for its own data-directory lock names the code. `PadManagerOptions` gains a test seam `lockFs?: LockFs`, passed to every `acquireLock` the manager makes and absent in every real run, like `portForBind`. The witness node's message `<name> is held` becomes `<name> is busy (<code>)` when there is a code. The client's output is unchanged (`{"error":"CLIENT_BUSY"}`, exit code 3).

**The API serves its owner only.** The API never returns link-pad bytes, so a caller cannot copy a pad through it. But a caller can spend slices, obtain valid frames on any registered link, and register a pad directory. It is therefore closed to every caller that does not hold the capability of REQ-PAD-10, and web pages are refused by REQ-PAD-08 as well. What remains: a process running as the owner holds the capability, and can read the pad files directly too (ledger A-03, R-13).

**Acceptance Criteria:**
```gherkin
Scenario: Second manager on the same data directory refuses to start
  Given a running pad manager on data directory D
  When a second pad manager is started on D
  Then the second exits with code 3 and the first keeps serving

Scenario: Stale lock is taken over
  Given a padmgr.lock naming a process id that is not running
  When a pad manager is started on that data directory
  Then it starts and padmgr.lock names its own process id

Scenario: A pad directory cannot be registered with two managers
  Given pad directory P registered with a running manager M1
  When P is registered with a second running manager M2
  Then M2 responds 423 PAD_LOCKED

Scenario: An empty lock is held, not stale
  Given a padmgr.lock of zero bytes in data directory D
  When a pad manager is started on D
  Then it exits with code 3 and padmgr.lock is still zero bytes

Scenario Outline: Of several managers started together, exactly one wins
  Given data directory D with <lock state>
  When eight pad managers are started on D at the same moment
  Then exactly one prints a ready line and the other seven exit with code 3
  And padmgr.lock names the one that is running

  Examples:
    | lock state                                       |
    | no padmgr.lock                                   |
    | a padmgr.lock naming a process that is not running |

Scenario Outline: A sharing error ends the attempt, and the next attempt judges the lock afresh
  Given the lock procedure with injected file operations and an injected pause that records each requested pause
  And <setup>
  And <operation> fails with <code> the first <n> times it is called
  When the lock is taken
  Then <outcome>
  And the pauses requested were <pauses>
  And lock.takeover does not exist afterwards

  Examples:
    | setup                                         | operation                              | code   | n | outcome                                                                        | pauses        |
    | no lock                                       | the exclusive creation of lock         | EPERM  | 2 | the lock is held and names this process                                        | 1, 2          |
    | a lock naming a live process L                | the read of lock                       | EPERM  | 3 | LockedError naming L; no rename was made and onStale was never told            | 1, 2, 4       |
    | a lock naming a process that is not running   | the read of lock                       | EACCES | 1 | the lock is taken over, names this process, and onStale was told once          | 1             |
    | a lock naming a process that is not running   | the read of lock                       | EBUSY  | 1 | the lock is taken over, names this process, and onStale was told once          | 1             |
    | a lock naming a process that is not running   | the exclusive creation of lock.takeover | EPERM  | 1 | the lock is taken over and names this process                                  | 1             |
    | a lock naming a process that is not running, replaced by the id of a live process L during the first attempt | the second read of lock, holding lock.takeover | EPERM | 1 | LockedError naming L; no rename was made | 1 |
    | a lock naming a process that is not running   | the rename over lock                   | EBUSY  | 2 | the lock is taken over and names this process; no temporary file is left      | 1, 2          |

Scenario Outline: A sharing error that does not end is reported as held, never as the operating system's error
  Given the lock procedure with injected file operations and an injected pause that records each requested pause
  And <setup>
  And every call of <operation> fails with <code>
  When the lock is taken
  Then a LockedError is thrown with pid 0, takeoverFile null and osCode "<code>", and its message names <code> and 12 attempts
  And <operation> was called exactly 12 times
  And the pauses requested were 1, 2, 4, 8, 16, 32, 64, 128, 200, 200, 200
  And lock.takeover does not exist afterwards

  Examples:
    | setup                                       | operation                          | code   |
    | a lock that exists                          | the exclusive creation of lock     | EPERM  |
    | a lock naming a process that is not running | the read of lock                   | EACCES |
    | a lock naming a process that is not running | the rename over lock               | EBUSY  |

Scenario Outline: Any other error is a real failure and is thrown at once
  Given the lock procedure with injected file operations and an injected pause
  And <operation> fails with <code>
  When the lock is taken
  Then that same error, with code <code>, is thrown
  And no pause was requested and lock.takeover does not exist afterwards

  Examples:
    | operation                          | code   |
    | the exclusive creation of lock     | EIO    |
    | the exclusive creation of lock     | ENOENT |
    | the read of lock                   | EIO    |
    | the rename over lock               | ENOSPC |

Scenario: A lock its holder cannot read is not shown as held, and release leaves it
  Given a lock taken by this process
  And from now on every read of lock fails with EPERM
  When holds is asked
  Then it returns false after 12 reads
  When release is called
  Then it throws nothing and lock still names this process

Scenario: A takeover whose lock.takeover cannot be deleted still holds the lock
  Given the lock procedure with injected file operations and an injected pause that records each requested pause
  And a lock naming a process that is not running
  And every delete of lock.takeover fails with EBUSY
  When the lock is taken
  Then the lock is held and names this process, and no error is thrown
  And the delete of lock.takeover was tried 12 times, and lock.takeover still exists

Scenario: A delete that Windows keeps refusing leaves the lock and throws nothing
  Given a lock taken by this process
  And every delete of lock fails with EBUSY
  When release is called
  Then it throws nothing after 12 deletes and lock still names this process

Scenario: Many processes contend for one lock, on the real file system
  Given an empty directory with a counter file holding 0 and no file "done"
  When 8 processes each take and release one lock file in that directory in a loop, each until the file "done" exists or 60 seconds have passed since it started
  And each process, every time it holds the lock, first checks holds, then reads the counter and writes back that number plus one, and creates "done" if the number it wrote is 500 or more, all before it releases the lock
  Then every process exits 0
  And no process saw any error other than LockedError, from taking the lock, from holds, from release or from the counter
  And holds returned true every time it was checked by a holder
  And the counter equals the total number of times the lock was taken, so no two processes held it at once
  And, checked after the four above, the counter is at least 500
  And the test ends within 120 seconds

Scenario: The pad manager names the code of a pad lock it could not take at startup
  Given links.json lists pad directory P
  And the pad manager is started through PadManager.start with a lockFs whose every read of P's lock fails with EPERM, and which passes every other call to node:fs
  When the pad manager starts
  Then a line given to its log contains "link unavailable at startup (PAD_LOCKED, EPERM)" and P's path
  And GET /v1/links does not list P's link, and links.json still lists P

Scenario: A manager whose pad lock was replaced stops using the pad
  Given a running pad manager with a registered link whose tx_next is T
  And the pad directory's lock file is overwritten with the id of another live process
  When a send is requested on that link
  Then the response is 423 PAD_LOCKED
  And state.json and both pad files are byte-identical to before the request

Scenario: A directory skipped at startup stays registered
  Given links.json lists pad directories P1 and P2, and P2's lock is held by another live process
  When the pad manager starts and a third directory P3 is then registered
  Then GET /v1/links lists the links of P1 and P3 only
  And links.json lists P1, P2 and P3

Scenario: A port that fetch refuses is not accepted
  When a pad manager is started with --port 6000
  Then it exits with code 2 and binds no port and writes no endpoint.json

Scenario: Port 0 never yields a port that fetch refuses
  Given a pad manager whose first bind is made to land on a free port from FETCH_BLOCKED_PORTS at or above 1024, found by the shared test helper and not fixed in the test
  When it is started with --port 0
  Then its ready line reports a port that is not in FETCH_BLOCKED_PORTS and a fetch to GET /health succeeds

Scenario: The blocked list matches this Node
  Given every port from 1 to 65535
  And a refusing dispatcher, written in the test, that fails every request it is handed at once with its own cause code CHITPAD_PROBE, and makes no lookup and no connection
  When fetch is asked for http://chitpad-probe.invalid:<port>/ with that dispatcher, for every port including the listed ones
  Then for every port in FETCH_BLOCKED_PORTS the request is rejected as a bad port, which shows that fetch refuses before it reaches a dispatcher
  And for every other port the request fails with cause code CHITPAD_PROBE, so it passed the port check and nothing was looked up or connected to, and never as a bad port
  And the whole check ends within its time limit of 40 seconds
  And for every port in FETCH_BLOCKED_PORTS, asked of http://chitpad-probe.invalid:<port>/ without a dispatcher, the request is rejected as a bad port
  And for at least three ports that are not on the list, each with a server the test has started on 127.0.0.1, fetch to http://127.0.0.1:<port>/ connects and is answered


Scenario: Listens on loopback only
  Given a running pad manager
  Then its ready line reports host "127.0.0.1"
  And "chitpad-padmgr --help" lists no option that sets a host or bind address

Scenario: Pad file names stay inside the two owning packages
  Given the repository at HEAD
  When packages/link/src, packages/witness/src and packages/client/src are searched for "a2b.pad", "b2a.pad" and "state.json"
  Then there is no match
```

### REQ-PAD-05: Local API
**Type:** Functional
**Priority:** Must

Plain HTTP on loopback. Message bodies are raw bytes (`application/octet-stream`); everything else is JSON. Full contract in "API Contract" below.

**Acceptance Criteria:**
```gherkin
Scenario: Two parties exchange an authenticated frame and a sealed frame
  Given two pad directories provisioned as the two copies of one pad
  And pad manager A (party a) and pad manager B (party b), each with its copy registered
  When A is asked to send body "hello" with sealed=0 and B is asked to receive the resulting frame
  Then B returns "hello" with X-Chitpad-Sealed "0"
  When B is asked to send a 1,000-byte body with sealed=1 and A is asked to receive the resulting frame
  Then A returns the same 1,000 bytes with X-Chitpad-Sealed "1"
  And the frame's bytes do not contain the body

Scenario Outline: Engine results map to HTTP responses
  Given a registered link in a state that produces <result>
  When the matching send or receive request is made
  Then the response status is <status> and the JSON error is <result>

  Examples:
    | result           | status |
    | MALFORMED        | 400    |
    | WRONG_DIRECTION  | 400    |
    | OUT_OF_RANGE     | 400    |
    | BAD_TAG          | 401    |
    | STALE_COUNTER    | 409    |
    | CLONE_DETECTED   | 409    |
    | PEER_ALARM       | 409    |
    | STALE_NOTICE     | 409    |
    | NOTICE_REFUSED   | 409    |
    | BODY_TOO_LARGE   | 413    |
    | LINK_NOT_ACTIVE  | 423    |
    | ERASED_SLICE     | 423    |
    | PAD_EXHAUSTED    | 507    |

Scenario: Unknown link
  When a send is requested on link id "nobody.none.1"
  Then the response is 404 UNKNOWN_LINK

Scenario: Registering the same directory again returns the same link
  Given pad directory P registered with a running manager, with tx_next = 2
  When P is registered again
  Then the response is 200 with the same link object and tx_next = 2

Scenario: A second directory carrying a registered link id is refused
  Given pad directory P registered with a running manager
  And a different directory Q whose pad.json carries the same link id
  When Q is registered
  Then the response is 409 LINK_EXISTS and the registered link is unchanged

Scenario Outline: Unknown route and wrong method
  When <request> is made
  Then the response is <status> <code>

  Examples:
    | request            | status | code               |
    | GET /v1/nothing    | 404    | NOT_FOUND          |
    | DELETE /v1/links   | 405    | METHOD_NOT_ALLOWED |
    | POST /health       | 405    | METHOD_NOT_ALLOWED |

Scenario: An unexpected storage failure is reported and the link recovers
  Given a registered link whose storage fails once on its next erasure
  When a sealed send is requested
  Then the response is 500 INTERNAL with an empty detail
  When another send is requested on that link
  Then it succeeds and every slice below tx_next is zero on disk
```

### REQ-PAD-06: Gauge and entropy label
**Type:** Functional
**Priority:** Must

`GET /v1/links` returns, per link, the remaining slices in each half, the status, the reject count, the entropy class from `pad.json`, and `low = (tx_remaining * 10 < slices_per_half)`. For a link whose class is `PLACEHOLDER_COMPUTATIONAL`, the `warning` field holds the exact text of REQ-PRV-02 and the manager writes that text to stderr each time it loads such a link: at startup, and when one is registered through the API. It also writes it once at startup when its own capability pad is a placeholder (REQ-PAD-10). For other classes `warning` is `null`.

A link whose `state.json` is missing or invalid is listed with `status` `"INVALID_STATE"`, a `status_reason`, `low` false, and `null` for `tx_next`, `rx_next`, `tx_remaining`, `rx_remaining` and `rejects`. `INVALID_STATE` here is a listing value, not a link state of `link-layer.md`. A caller must accept number or null in those five fields (D-SLC-04).

**Acceptance Criteria:**
```gherkin
Scenario: Gauge reflects use
  Given a fresh link with 1,024 slices per half
  When 3 unsealed frames are sent and 2 are received
  Then the link reports tx_remaining 1021, rx_remaining 1022, low false, status "ACTIVE"

Scenario: Low gauge
  Given a link with 1,024 slices per half and tx.next = 922
  Then the link reports low true

Scenario: Link with unusable state is listed, not hidden
  Given a registered link whose state.json has been truncated
  When the pad manager starts and GET /v1/links is called
  Then the link is listed with status "INVALID_STATE" and tx_next, rx_next, tx_remaining, rx_remaining and rejects null

Scenario: Placeholder link registered at run time is labelled
  Given a running pad manager with no link
  When a placeholder pad directory is registered through the API
  Then the manager's stderr contains PLACEHOLDER_ENTROPY_WARNING

Scenario: Placeholder pad is labelled
  Given a link whose pad.json entropy class is PLACEHOLDER_COMPUTATIONAL
  When GET /v1/links is called
  Then the link's warning equals PLACEHOLDER_ENTROPY_WARNING exactly
  And the manager's stderr at startup contains that text
```

### REQ-PAD-07: Memory and logging hygiene
**Type:** Security
**Priority:** Must

- Pad bytes are read into buffers created with `new Uint8Array(n)` or `Buffer.alloc(n)`. `Buffer.allocUnsafe`, `Buffer.allocUnsafeSlow` and `Buffer.from(string)` are not used for pad bytes, since pooled memory can carry them into unrelated buffers.
- Every buffer that held slice bytes is zero-filled before the function that read it returns. This is best effort (ledger R-09).
- No log line, error message, HTTP response or thrown error contains link-pad bytes, in any encoding. Logs carry link ids, counters, result codes and lengths. The capability-pad bytes that do leave the pad manager are the two start tokens, written to `endpoint.json` and carried in headers (REQ-PAD-10, R-16).

**Acceptance Criteria:**
```gherkin
Scenario: No pad bytes in output
  Given the two original pad files saved before use
  When the exchange of REQ-PAD-05 runs and the stdout and stderr of both managers are captured
  Then no captured output contains the hex or base64 encoding of any 16 consecutive bytes of either pad file

Scenario: Unsafe allocation is not used
  Given the repository at HEAD
  When packages/padmgr/src and packages/provision/src are searched for "allocUnsafe"
  Then there is no match
```

### REQ-PAD-08: Requests are checked at the door
**Type:** Security
**Priority:** Must

The pad manager and the witness node apply these checks to every request, on every route, before routing and before the body is used (D-SLC-05). They exist because a web page open on the same machine can send requests to a loopback port, and through DNS rebinding can read the answers.

| Check | Refusal |
|---|---|
| The `Host` header is not exactly `127.0.0.1:<the port this server is bound to>` | 403 `FORBIDDEN` |
| An `Origin` header is present, with any value | 403 `FORBIDDEN` |
| A `Sec-Fetch-Site` header is present with a value other than `none` | 403 `FORBIDDEN` |
| A `POST` whose `Content-Type`, trimmed and compared without regard to case, is not exactly the route's type: `application/octet-stream` for `send`, `receive` and the witness's `/v1/frames`; `application/json` for `POST /v1/links` | 415 `UNSUPPORTED_MEDIA_TYPE` |

A refused request reads and writes no pad, state or record file. No response of either server ever carries an `Access-Control-*` header, and `OPTIONS` is not a supported method.

The slice's own callers pass these checks as they are: Node's `fetch` sends `Host: 127.0.0.1:<port>`, no `Origin` and no `Sec-Fetch-Site`.

This closes every state-changing and token-gated route to a web page in a browser; `GET /health` answers a navigation the user starts. It does not identify the caller; the capability of REQ-PAD-10 does. On the pad manager the capability check comes after the three header checks above and before the content-type check.

**Acceptance Criteria:**
```gherkin
Scenario Outline: Request refused at the door
  Given a running pad manager on port P with a registered link whose tx_next is T
  When a send request for that link, carrying the right X-Chitpad-Call, is made with <alteration>
  Then the response is <status> <code>
  And the response has no Access-Control header
  And the link still reports tx_next = T

  Examples:
    | alteration                                   | status | code                   |
    | Host: evil.example:P                         | 403    | FORBIDDEN              |
    | Host: localhost:P                            | 403    | FORBIDDEN              |
    | Host: 127.0.0.1 with another port            | 403    | FORBIDDEN              |
    | Origin: http://127.0.0.1:P                   | 403    | FORBIDDEN              |
    | Origin: null                                 | 403    | FORBIDDEN              |
    | Sec-Fetch-Site: cross-site                   | 403    | FORBIDDEN              |
    | Sec-Fetch-Site: same-origin                  | 403    | FORBIDDEN              |
    | Content-Type: text/plain                     | 415    | UNSUPPORTED_MEDIA_TYPE |
    | no Content-Type header                       | 415    | UNSUPPORTED_MEDIA_TYPE |
    | Content-Type: application/json               | 415    | UNSUPPORTED_MEDIA_TYPE |

Scenario: Registration requires JSON
  Given a running pad manager
  When POST /v1/links is made with Content-Type application/x-www-form-urlencoded
  Then the response is 415 UNSUPPORTED_MEDIA_TYPE and no link is registered

Scenario: A preflight is refused
  Given a running pad manager
  When an OPTIONS request with an Origin header is made to a send route
  Then the response is 403 FORBIDDEN with no Access-Control header

Scenario: The slice's own caller is admitted
  Given a running pad manager
  When a send request is made with Node's fetch, the right X-Chitpad-Call, Content-Type application/octet-stream and Sec-Fetch-Site none
  Then the response is 200
```

### REQ-PAD-09: File permissions
**Type:** Security
**Priority:** Must

Every file a chitpad program creates is created with mode 0600 and every directory with mode 0700 (D-SLC-05). This covers the provisioning tool's output (directories, `*.pad`, `pad.json`, `state.json`), the pad manager (`state.json` and its temporary file, both lock files, `links.json`, `capability.json`, `endpoint.json`, the data directory), the capability pad written by the provisioning tool, the witness node (`enrollment.json`, everything under `records/`) and the client (`client.json`, `seq.json`, `sessions.json`, the data directory). A document written by `verify --out` is the user's file and keeps the default mode.

On POSIX the pad manager refuses to load a pad directory whose `a2b.pad` or `b2a.pad` has any permission bit set for group or others: registration answers 400 `INVALID_PAD`, and at startup the directory is skipped (REQ-PAD-04). On a FAT or exFAT stick the bits come from the mount options, so such a stick must be mounted for its owner only.

On POSIX every program also checks what it is given before it uses it (D-SLC-07). The pad manager exits with code 4 when `capability.pad` or `capability.json` has any permission bit for group or others, or when its data directory is writable by group or others. The witness node and the client exit with code 2 when their data directory is writable by group or others. A caller treats `endpoint.json` as absent, and so reports `PADMGR_UNAVAILABLE`, when that file has any permission bit for group or others or its directory is writable by group or others: whoever can write there can point every caller at an impostor.

On Windows these mode bits have no effect and no access list is set: the files are as private as the directory they are in. This requirement makes no claim there; the operator checks the directory's access list by hand (Pipeline Contract in `slice-plan.md`).

Permissions protect the files, and through `endpoint.json` they protect the local API (REQ-PAD-10).

**Acceptance Criteria:**
```gherkin
Scenario: Provisioned files are private
  Given a POSIX system
  When a pad is provisioned into two new directories
  Then both directories have mode 0700 and every file in them has mode 0600

Scenario: State stays private across writes
  Given a POSIX system and a registered link
  When five sends are made
  Then state.json has mode 0600

Scenario: A world-readable pad is refused
  Given a POSIX system and a pad directory whose a2b.pad has mode 0644
  When it is registered
  Then the response is 400 INVALID_PAD and no link is created

Scenario: Witness and client state are private
  Given a POSIX system
  When a witness records an act and a client takes an act sequence
  Then every file under the witness's records directory, its enrollment.json, and the client's seq.json have mode 0600

Scenario Outline: A program refuses a directory or capability file that others can reach
  Given a POSIX system and <condition>
  When <program> is started
  Then it exits with code <code> and serves nothing

  Examples:
    | condition                                          | program               | code |
    | a pad manager data directory with mode 0770        | the pad manager       | 4    |
    | capability.pad with mode 0640                      | the pad manager       | 4    |
    | capability.json with mode 0604                     | the pad manager       | 4    |
    | a witness data directory with mode 0777            | chitpad-witness serve | 2    |
    | a client data directory with mode 0770             | any chitpad command   | 2    |

Scenario: A caller ignores an endpoint file that others could have written
  Given a POSIX system, a running pad manager, and its endpoint.json changed to mode 0644
  When a client command makes a pad request
  Then the client reports PADMGR_UNAVAILABLE and makes no request
```

### REQ-PAD-10: Caller capability
**Type:** Security
**Priority:** Must

Only the owner of a pad manager's data directory can use its API, and a caller can tell the real pad manager from a process that has taken its port (D-SLC-06). Both follow from two secret values that change at every start of the pad manager and are readable only through an owner-only file.

**Why tokens, and not a socket.** Considered: a Unix-domain socket on POSIX and a named pipe on Windows. A socket inside a 0700 directory would do both jobs on POSIX. On Windows, Node offers only named pipes. A pipe's default access list keeps other users from writing to it, but pipe names live in one namespace that any user can list and create names in, and Node gives a client no way to check who serves a pipe; so a caller cannot tell the real pad manager from an impostor that created the name first. Two transports would also double the test matrix on a slice whose development and demonstration machine is Windows. Tokens over the existing loopback HTTP work the same on both.

**Where the tokens come from.** The core path may not generate randomness. The tokens are drawn from a capability pad: `capability.pad` in the pad manager's data directory, written once by the provisioning tool from the same entropy sources as any pad (REQ-PRV-05). No exception is added to the core-path rule.

| File in `<data-dir>` | Content | Written by |
|---|---|---|
| `capability.pad` | `starts_total * 32` raw bytes. Start slice `i` is the 32 bytes at offset `32 * i`: bytes 0 to 15 are the call token, bytes 16 to 31 the reply token. | Provisioning tool; then zeroed slice by slice by the pad manager |
| `capability.json` | `{"format":"chitpad-capability/1","starts_total":n,"next":i,"entropy":{...}}` | Provisioning tool; `next` by the pad manager |
| `endpoint.json` | `{"format":"chitpad-endpoint/1","party":"<id>","host":"127.0.0.1","port":n,"call":"<32 hex>","reply":"<32 hex>"}` | Pad manager, at each start |

**At start**, as soon as it holds the data directory lock, the pad manager deletes any `endpoint.json` left by an earlier run (D-SLC-07). Then, before listening for requests, it:

1. reads `capability.json`; if it or `capability.pad` is missing or invalid, or `next` equals `starts_total`, or REQ-PAD-09 refuses the files or the directory, it exits with code 4;
2. **persists `next + 1`** (temporary file, fsync, rename);
3. reads start slice `next`; if the 32 bytes are all zero it exits with code 4 (the state was rolled back or the file is damaged);
4. overwrites that slice with zeros in `capability.pad`, durably;
5. binds its port, then writes `endpoint.json` atomically with mode 0600, then prints the ready line.

A crash in between wastes one start slice and never reuses one. On a clean stop the pad manager deletes `endpoint.json`. The tokens appear in no log line, in no response body and not in the ready line.

**On every request** except `GET /health`, after the checks of REQ-PAD-08 on `Host`, `Origin` and `Sec-Fetch-Site` and before anything else: the header `X-Chitpad-Call` must be 32 hexadecimal characters equal to the call token, compared without an early exit (as `tagsEqual` does; R-08). If it is absent, malformed or different, the answer is 403 `FORBIDDEN` and carries no `X-Chitpad-Reply` header. Every answer to a request that passed this check, success or error, carries `X-Chitpad-Reply: <reply token>`. `GET /health` needs no token, returns only what the API contract lists, and never carries the reply header. The exemption is for the exact path `/health`: `/health/`, `/health/x` and `//health` are ordinary paths and need the token (D-SLC-07).

**Every caller** (the client, the witness node, the enrollment commands) is given the pad manager's data directory, not a URL. A directory named in a stored setting, which today means `padmgr_dir` in `client.json`, must be a fully qualified path. On Windows that is a drive letter, a colon and a separator (`C:\...` or `C:/...`), or a UNC path (`\\server\share\...`); a path that begins with a single separator is refused, because Windows resolves it against whichever drive is current. On POSIX it begins with `/` (D-SLC-08). A directory given on a command line, which today means `--padmgr-dir` of the witness commands, may be relative: the command resolves it once, when it starts, against the directory it was started in, and uses the resolved path from then on (REQ-WIT-03, D-SLC-09). The difference is deliberate. A stored setting is read by many later commands, started from anywhere; a command-line argument belongs to one start. For each request it reads `endpoint.json` afresh, calls `http://127.0.0.1:<port>` with the call token, and uses the answer only if its `X-Chitpad-Reply` equals the reply token, compared in constant time. **Before a request that carries a body, the caller first makes an authenticated `GET /v1/links` to the same port and checks the reply token; the body is sent only after that** (D-SLC-07). A process that has taken a dead pad manager's port therefore receives a bodiless request and the dead run's call token, and nothing else. The proof and the request are two separate HTTP requests. Nothing ties the second to the connection the first used, and callers do not try to. What remains is therefore exactly this: a process that takes the port after the proof has been checked and before the request is sent receives that one request, body included. It still cannot answer in a way the caller accepts (D-SLC-08). An answer without the right reply token is treated as no answer (`PADMGR_UNAVAILABLE`), and its body is discarded unread. A missing or invalid `endpoint.json` is `PADMGR_UNAVAILABLE` too.

What this gives (ledger C-14): a process that cannot read `endpoint.json` gets a request accepted with probability 2^-128 per try, and gets a forged answer accepted by a caller with probability 2^-128 per try. A process that takes the port while the pad manager is down learns the call token of the run that ended, which no pad manager will accept again; it cannot produce the reply token.

What it does not give: any process running as the owner can read the file. On Windows the file is as private as the access list of its directory, which no chitpad program sets or checks (REQ-PAD-09); the operator keeps data directories under their own profile. With a placeholder capability pad the tokens are the output of the operating system generator.

**Acceptance Criteria:**
```gherkin
Scenario Outline: A request without the capability is refused
  Given a running pad manager with a registered link whose tx_next is T
  When a send request is made with <call header>
  Then the response is 403 FORBIDDEN and has no X-Chitpad-Reply header
  And the link still reports tx_next = T

  Examples:
    | call header                                        |
    | no X-Chitpad-Call header                           |
    | X-Chitpad-Call of 32 zero characters               |
    | the right token with its last character changed    |
    | the reply token in place of the call token         |
    | the call token of the pad manager's previous start |

Scenario: An authenticated answer carries the reply token
  Given a running pad manager
  When a request with the right call token gets a 200 and another gets a 404 UNKNOWN_LINK
  Then both responses carry X-Chitpad-Reply equal to the reply token in endpoint.json

Scenario: Health needs no token and reveals none
  When GET /health is called without X-Chitpad-Call
  Then the response is 200 without an X-Chitpad-Reply header and its body has only status, party and api

Scenario: Tokens change at every start and come from the capability pad
  Given a capability pad whose first two start slices are known
  When the pad manager is started, stopped and started again
  Then the first endpoint.json held the first slice's two tokens and the second holds the second slice's
  And both slices are zero in capability.pad and capability.json has next = 2

Scenario Outline: No usable capability, no start
  Given a data directory with <defect>
  When the pad manager is started
  Then it exits with code 4, writes no endpoint.json and binds no port

  Examples:
    | defect                                              |
    | no capability.pad                                   |
    | capability.json with next equal to starts_total     |
    | capability.json rolled back so that next names a zeroed slice |
    | capability.pad shorter than starts_total * 32 bytes |

Scenario: A caller rejects an impostor on the pad manager's port
  Given a pad manager that was stopped without deleting endpoint.json
  And another process listening on the same port that answers every request with 200 and no X-Chitpad-Reply header
  When a client command or a witness node makes a pad request
  Then the caller reports PADMGR_UNAVAILABLE and uses nothing from the answer

Scenario: Only the exact health path is exempt
  When GET /health/ is called without X-Chitpad-Call
  Then the response is 403 FORBIDDEN

Scenario: A body is not sent to an unproven endpoint
  Given a pad manager that was killed without warning, leaving endpoint.json
  And another process listening on its port that records every request it receives
  When a client command that would send a document makes its pad request
  Then the other process received one GET without a body and nothing else
  And the client reports PADMGR_UNAVAILABLE

Scenario: A left-over endpoint file is removed at start
  Given a data directory holding an endpoint.json from a pad manager that was killed
  When a pad manager is started on it with a port that is already taken
  Then it exits non-zero and the data directory holds no endpoint.json

Scenario: Tokens are not disclosed
  Given a running pad manager
  Then its stdout and stderr contain neither token, in hex or base64
  And endpoint.json has mode 0600 on POSIX
```

### REQ-PRV-01: Provisioning by XOR of entropy sources
**Type:** Security
**Priority:** Must

```
chitpad-provision --a <id> --b <id> --epoch <n> --slices <n>
                  --out-a <dir> --out-b <dir>
                  --source <spec> [--source <spec> ...]
```

The tool needs `T = 2 * slices * 32` bytes from each source. It processes the output in chunks of at most 1,048,576 bytes. For each chunk it reads that many bytes from every source, XORs them together byte by byte, and writes the result to the same offset in both output directories. The first `T / 2` bytes form `a2b.pad`, the rest `b2a.pad`. It then writes `pad.json` (with `owner` `"a"` in `--out-a` and `"b"` in `--out-b`) and the initial `state.json` of REQ-PAD-02 to each directory, and fsyncs every file.

With one source the XOR is the source itself. With several, the pad is uniform if any one of them is uniform and independent of the rest (ledger C-13). The tool cannot check either property.

`--slices` is an integer from 1 to 4,294,967,295. The demo uses 32,768 (1 MiB per half).

**Acceptance Criteria:**
```gherkin
Scenario: Pad is the XOR of its sources
  Given two files F1 and F2 of 65,536 known bytes each
  When chitpad-provision runs with --slices 1024 --source file:F1 --source file:F2 (on copies of the files)
  Then a2b.pad equals F1[0..32767] XOR F2[0..32767]
  And b2a.pad equals F1[32768..65535] XOR F2[32768..65535]

Scenario: Initial state is written
  Given a successful provisioning run
  Then each output directory's state.json has status "ACTIVE", all counters 0, both last fields null and rejects 0
```

### REQ-PRV-02: Entropy sources are pluggable, never defaulted, and the placeholder is labelled
**Type:** Security
**Priority:** Must

A source is an object with a `kind`, an entropy `class`, a `read(n)` that returns exactly `n` bytes or throws, and a `close()`. v1 ships two:

| Spec | Kind | Class | Behaviour |
|---|---|---|---|
| `placeholder-os` | `placeholder-os` | `PLACEHOLDER_COMPUTATIONAL` | Reads the operating system generator through `node:crypto`. Lives in `packages/provision/src/sources/placeholder-os.ts`, the single exception of REQ-LED-06. May be given at most once. |
| `file:<path>` | `file` | `OPERATOR_ASSERTED_PHYSICAL` | Reads bytes from a file the operator supplies, such as a dump of a hardware generator's output. The file must be writable, because consumed bytes are zeroed. See REQ-PRV-03. |

- `--source` is required. **There is no default source.** A run without `--source` exits with code 2.
- The pad's class is `OPERATOR_ASSERTED_PHYSICAL` if at least one source has that class, otherwise `PLACEHOLDER_COMPUTATIONAL`. `pad.json` records the pad's class and every source's kind and class.
- For a `file` source the tool prints that it cannot verify the file holds physical randomness and that the label is the operator's assertion.

**Placeholder warning. Exact text.** The constant `PLACEHOLDER_ENTROPY_WARNING`, defined once in `packages/link/src/constants.ts`, is these four sentences joined by single spaces, with no trailing newline:

```
PLACEHOLDER ENTROPY: this pad was generated by the operating system random generator, a short seed stretched by computation.
It is not a one-time pad.
No bound in the assumptions ledger holds for it.
Demo use only.
```

Every emitter imports the constant; none retypes it. Emitters:

| File | When | Where |
|---|---|---|
| `packages/provision/src/cli.ts` | Before generating and again after the summary, when the pad's class is `PLACEHOLDER_COMPUTATIONAL` | stderr |
| `packages/padmgr/src/server.ts` | Each time a placeholder link is loaded (at startup, and when registered through the API); once at startup when the capability pad is a placeholder; and as the `warning` field of each placeholder link | stderr; `GET /v1/links` |
| `packages/client/src/cli.ts` | Once per command invocation when any link the command uses is a placeholder | stderr |

**When the label cannot be read. Exact text** (D-SLC-05). The constant `ENTROPY_CLASS_UNKNOWN_WARNING`, defined once in `packages/link/src/constants.ts`, is these two sentences joined by a single space, with no trailing newline:

```
ENTROPY CLASS UNKNOWN: the pad manager did not report whether the pads used by this command are placeholder pads.
Treat them as placeholder pads: no bound in the assumptions ledger is established for them.
```

Its one emitter is `packages/client/src/cli.ts`, which imports the constant and writes it to stderr once per command invocation when it could not read the entropy class of every link the command uses (the pad manager did not answer `GET /v1/links`, or a link is missing from the answer).

**Acceptance Criteria:**
```gherkin
Scenario: No default source
  When chitpad-provision runs with all required options except --source
  Then it exits with code 2 and creates no file

Scenario: Placeholder pad is labelled at creation
  When chitpad-provision runs with --source placeholder-os
  Then both pad.json files have entropy.class "PLACEHOLDER_COMPUTATIONAL"
  And stderr contains PLACEHOLDER_ENTROPY_WARNING exactly, twice

Scenario: Placeholder mixed with a file source takes the better class
  When chitpad-provision runs with --source placeholder-os --source file:F
  Then both pad.json files have entropy.class "OPERATOR_ASSERTED_PHYSICAL" and list both sources with their own classes
  And stderr does not contain PLACEHOLDER_ENTROPY_WARNING
  And stderr states that the file source's quality is asserted by the operator and not verified

Scenario: Placeholder given twice is refused
  When chitpad-provision runs with --source placeholder-os --source placeholder-os
  Then it exits with code 2

Scenario: The warning constant has the specified text
  Given the constant PLACEHOLDER_ENTROPY_WARNING
  Then it equals the four sentences above joined by single spaces

Scenario: The unknown-class constant has the specified text
  Given the constant ENTROPY_CLASS_UNKNOWN_WARNING
  Then it equals the two sentences above joined by a single space
```

### REQ-PRV-03: Entropy is never stretched and never reused
**Type:** Security
**Priority:** Must

- A source that cannot deliver all `T` bytes makes the run fail with exit code 3. The tool never repeats, wraps or expands source bytes.
- A `file` source is opened for reading and writing when its first byte is needed. A file that is missing, unreadable or not writable makes the run fail with exit code 3 (D-SLC-04).
- Two `file:` sources that are the same file make the run fail with exit code 2 before anything is written. "The same file" means the same resolved real path, or the same device and inode where the platform reports them. XOR-ing a file with itself gives zeros (D-SLC-05).
- If two sources return identical bytes for a chunk, the run fails with exit code 3. This catches a copy of a source under another name, which cancels itself and would leave the pad resting on the remaining sources while carrying the better label.
- If any 32-byte block of the XOR output is all zero, the run fails with exit code 3. A genuine block is all zero with probability 2^-256, and the link engine would refuse such a slice anyway (REQ-LNK-11).
- A `file` source is read from offset 0. If any 32-byte block it yields is all zero, the run fails with exit code 3: that region has been consumed before.
- When a `file` source is closed, every byte that was read from it is overwritten with zeros in the file and fsynced, whether the run succeeded or failed. (The flash caveat of REQ-PAD-03 applies to this overwrite too.) **Superseded by D-SLC-19 (lane D, CANON-0002), the next two items:**
- A `file` source takes the shared lock of `@chitpad/local` on `<real path>.chitpad.lock`, beside the source's resolved real path, before its first read, and holds it until it is closed. A second run on the same file, whether by another process or another source in the same run, fails with exit code 3 and the message `file source <path> is in use by another run`. So does a source whose directory cannot hold the lock file. A lock left by a process that is no longer running is taken over, under the lock's own rule.
- Each read overwrites the region it read with zeros in the file, and fsyncs it, before it returns the bytes. If that write fails, the bytes are zeroed in memory and the run fails with exit code 3. Closing the source then only releases the lock. A run that is killed after any read has already zeroed what it read, so the next run meets an all-zero block and is refused. Two runs on one file can therefore never yield the same bytes, whether they overlap or one was killed.

  **What lane D built, and its limits (lane H2, 2026-12-11, read at `d3b6ae0`).** From `packages/provision/src/sources/file.ts` and `packages/local/src/lock.ts`:
  - On every read, including a read that then fails the short-source or all-zero check, the region read is overwritten with zeros and fsynced before any check runs and before any caller sees a byte (`file.ts:72-100`). If that write or fsync fails, the bytes are zeroed in memory and the run fails with exit code 3; the region may then be partly zeroed.
  - The lock is per name. Its file is `<real path>.chitpad.lock`, where the real path is the resolved path string. Two names for one file that resolve to different real paths (a hard link, or a second mount) take different locks. Two runs started at the same time under such names can both read a region before either has zeroed it, and then yield identical bytes. Zeroing on read prevents reuse by a later run on any name, and by a concurrent run on the same name (the lock). It does not prevent it for concurrent runs under different names. Give each source file one name, and run one provisioning at a time. Within one run, two `file:` sources that are the same file by device and inode are still refused with exit code 2.
  - A lock left by a process that is no longer running is taken over. A lock whose process id now belongs to a live process looks held, and the run is refused with exit code 3: the lock fails closed (R-15). A leftover `.takeover` file also refuses the run.
  - The source is not checked to be a regular file. The tool opens whatever path it is given for reading and writing, so a device or other special file that opens that way is read, and then written with zeros, like a file. Use a regular file.
  - Zeroing is an overwrite, not a guarantee of erasure. A-05 applies: flash media, copy-on-write and journaled file systems, and any backup or copy made before the run.
- On any failure the tool deletes the output files it created and exits non-zero. Output directories it created are left in place, empty; an empty directory is a valid output location for the next run.

**Acceptance Criteria:**
```gherkin
Scenario: Short source aborts
  Given a file source of 1,000 bytes
  When chitpad-provision runs with --slices 1024 --source file:<it>
  Then it exits with code 3 and neither output directory contains a .pad file

Scenario: The same file given twice is refused
  Given a file F of 100,000 random bytes
  When chitpad-provision runs with --source file:F --source file:F
  Then it exits with code 2, writes nothing, and F is unchanged

Scenario: A copy of a source is refused
  Given a file F of 100,000 random bytes, a byte-for-byte copy G of it, and --source placeholder-os
  When chitpad-provision runs with --source placeholder-os --source file:F --source file:G
  Then it exits with code 3 and neither output directory contains any file

Scenario: An all-zero output block is refused
  Given files F and G of 100,000 random bytes that are identical only in bytes 64 to 95
  When chitpad-provision runs with --source file:F --source file:G
  Then it exits with code 3 and neither output directory contains any file

Scenario: Missing source file
  Given a file source path that does not exist
  When chitpad-provision runs with --source file:<it>
  Then it exits with code 3 and neither output directory contains any file

Scenario: File source is zeroed after use
  Given a file source F of 100,000 random bytes
  When chitpad-provision runs with --slices 1024 --source file:F
  Then bytes 0 to 65,535 of F are zero and bytes 65,536 onward are unchanged

Scenario: Consumed file source is refused
  Given the file F from the previous scenario
  When chitpad-provision runs again with --slices 1024 --source file:F
  Then it exits with code 3 and creates no pad

Scenario: A file source in use by another run is refused
  Given a FileSource on F that has read one slice and is not closed
  When a second FileSource on F reads
  Then it fails with exit code 3 and the message "file source <F> is in use by another run"

Scenario: A killed run leaves what it read zeroed
  Given a child process that has read one slice from file source F and is then killed
  When chitpad-provision runs with --source file:F
  Then it exits with code 3 and creates no pad
  And the first 32 bytes of F are zero on disk
```

### REQ-PRV-04: Exactly two copies, verified
**Type:** Security
**Priority:** Must

- `--out-a` and `--out-b` must resolve to different paths, each either absent or an empty directory. Otherwise exit code 5 and nothing is written.
- After writing, the tool re-reads both copies of `a2b.pad` and `b2a.pad` from disk and compares them byte for byte. A difference is exit code 4, and the outputs are deleted.
- The tool writes nowhere else. It prints a summary: link id, slices per half, bytes per copy, each source with its class, the pad's class. It prints no pad bytes.

**Acceptance Criteria:**
```gherkin
Scenario: The two copies are identical
  Given a successful provisioning run
  Then a2b.pad is byte-identical in both directories and b2a.pad is byte-identical in both directories

Scenario Outline: Unsafe output locations are refused
  Given <condition>
  When chitpad-provision runs
  Then it exits with code 5 and writes nothing

  Examples:
    | condition                                  |
    | --out-a and --out-b name the same directory |
    | --out-a contains a file                    |

Scenario: A write that does not verify is rejected
  Given a test file-system hook that corrupts one byte of the second copy after it is written
  When chitpad-provision runs
  Then it exits with code 4 and neither output directory contains a .pad file
```

### REQ-PRV-05: Provisioning a capability pad
**Type:** Security
**Priority:** Must

```
chitpad-provision --capability --party <id> --starts <n> --out <pad manager data dir>
                  --source <spec> [--source <spec> ...]
```

Writes `capability.pad` (`n * 32` bytes, the XOR of the sources) and `capability.json` (`next` 0, the entropy class and sources) into `--out`, with mode 0600, in a directory of mode 0700 that it creates if absent. There is **one copy**: the pad never leaves the machine it is for. `--starts` is an integer from 1 to 65,536. If `--out` already holds either file the tool exits with code 5 and changes nothing.

Everything in REQ-PRV-02 and REQ-PRV-03 applies unchanged: no default source, the placeholder warning, sources never stretched or reused, the three refusals, read-back comparison against what was computed, deletion of what was written on failure. `--capability` cannot be combined with `--a`, `--b`, `--epoch`, `--slices`, `--out-a` or `--out-b` (exit code 2).

**Acceptance Criteria:**
```gherkin
Scenario: Capability pad is written once, private, and labelled
  When chitpad-provision runs with --capability --party alice --starts 64 --out D --source placeholder-os
  Then D holds capability.pad of 2,048 bytes and capability.json with starts_total 64, next 0 and entropy class "PLACEHOLDER_COMPUTATIONAL"
  And stderr contains PLACEHOLDER_ENTROPY_WARNING
  And on POSIX both files have mode 0600

Scenario: An existing capability pad is not overwritten
  Given directory D already holds capability.pad
  When chitpad-provision runs with --capability --out D
  Then it exits with code 5 and both files are unchanged

Scenario: Capability pad is the XOR of its sources
  Given two files F1 and F2 of 2,048 known bytes each
  When chitpad-provision runs with --capability --starts 64 --source file:F1 --source file:F2 (on copies of the files)
  Then capability.pad equals F1 XOR F2

Scenario: Link options are refused with --capability
  When chitpad-provision runs with --capability and --slices 1024
  Then it exits with code 2 and writes nothing
```

## API Contract

Base: `http://127.0.0.1:<port>`, the port and the two tokens being read from `<data-dir>/endpoint.json` (REQ-PAD-10). Every request except `GET /health` carries `X-Chitpad-Call`; every answer to an admitted request carries `X-Chitpad-Reply`. Errors are `{"error":"<CODE>","detail":{...}}` with the status codes of REQ-PAD-05. `detail` never contains pad bytes.

Any path not listed here answers 404 `NOT_FOUND`; a listed path with another method answers 405 `METHOD_NOT_ALLOWED`. An unexpected fault, including a storage I/O failure, answers 500 `INTERNAL` with an empty `detail`; the engine then runs recovery on that link before its next operation (REQ-LNK-12). These three apply to every route and are not repeated below (D-SLC-04). So do the refusals at the door, 403 `FORBIDDEN` and 415 `UNSUPPORTED_MEDIA_TYPE` (REQ-PAD-08). A request with a body must carry `Content-Type: application/octet-stream` (`send`, `receive`) or `application/json` (`POST /v1/links`), and every request must carry `Host: 127.0.0.1:<port>`.

### GET /health
**Response (200):**
```json
{ "status": "ok", "party": "alice", "api": 1 }
```

### GET /v1/links
**Response (200):**
```json
{
  "links": [
    {
      "link_id": "alice.w1.1",
      "peer": "w1",
      "owner": "a",
      "status": "ACTIVE",
      "status_reason": null,
      "slices_per_half": 32768,
      "tx_next": 3,
      "rx_next": 2,
      "tx_remaining": 32765,
      "rx_remaining": 32766,
      "rejects": 0,
      "low": false,
      "entropy_class": "PLACEHOLDER_COMPUTATIONAL",
      "warning": "PLACEHOLDER ENTROPY: ..."
    }
  ]
}
```

### POST /v1/links
Registers a pad directory in place.
**Request:**
```json
{ "pad_dir": "C:/demo/alice/pads/alice.w1.1" }
```
**Response (201):** one link object as above.
**Response (200):** the directory is already registered with this manager: the existing link object, and nothing changes. This makes enrollment safe to repeat.
**Error Responses:** 400 `INVALID_PAD`, 409 `LINK_EXISTS` (a different directory carries a link id that is already registered; detail `{"link_id": "..."}`), 423 `PAD_LOCKED` (detail `{"link_id": "..."}`, plus `"os_code": "<code>"` when the lock could not be read or created because of a sharing error on all 12 attempts; D-SLC-13).

### POST /v1/links/{link_id}/send?type={0..255}&sealed={0|1}
**Request:** body bytes, `application/octet-stream`, 0 to `MAX_BODY_BYTES`. `type` values below 16 are refused with 400 `MALFORMED` (reserved for the link layer).
**Response (200):** the frame, `application/octet-stream`. Headers: `X-Chitpad-Counter`, `X-Chitpad-Slices`.
**Error Responses:** 400 `MALFORMED`, 404 `UNKNOWN_LINK`, 413 `BODY_TOO_LARGE`, 423 `LINK_NOT_ACTIVE`, 423 `ERASED_SLICE`, 423 `PAD_LOCKED` (the pad's lock no longer names this manager), 500 `INVALID_STATE`, 507 `PAD_EXHAUSTED`.

### POST /v1/links/{link_id}/receive
**Request:** the frame, `application/octet-stream`. The frame's own link id must equal `{link_id}`, else 400 `MALFORMED`. (The comparison needs a frame that parses; one that does not is `MALFORMED` anyway.)
**Response (200):** the body, `application/octet-stream`. Headers: `X-Chitpad-Type`, `X-Chitpad-Counter`, `X-Chitpad-Sealed` (`0` or `1`), `X-Chitpad-Gap` (skipped slices).
**Error Responses:** 400 `MALFORMED` / `WRONG_DIRECTION` / `OUT_OF_RANGE`, 401 `BAD_TAG`, 404 `UNKNOWN_LINK`, 409 `STALE_COUNTER` (detail `{"rx_next": n, "notice_frame": "<base64>"}`, with `notice_frame` `null` when there is no notice), 409 `STALE_NOTICE` (the frame was a valid stale notice from the peer and has been consumed; detail `{"rx_next": n}`), 409 `NOTICE_REFUSED`, 409 `CLONE_DETECTED` (detail `{"alarm_frame": "<base64>"}` or `null` when the send half is exhausted), 409 `PEER_ALARM`, 423 `LINK_NOT_ACTIVE` (detail `{"status": "..."}`), 423 `ERASED_SLICE`, 423 `PAD_LOCKED`, 500 `INVALID_STATE`.

## Traceability

| REQ | Gherkin scenario | Planned test file or E2E id |
| --- | ---------------- | --------------------------- |
| REQ-PAD-01 | Provisioned directory has the specified files and sizes | `packages/provision/test/provision.test.ts` |
| REQ-PAD-01 | Invalid pad directory is refused at registration (5 examples) | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-02 | State survives a kill between operations | `@qa — tests/e2e/padmgr-restart.test.ts` |
| REQ-PAD-02 | Unusable state fails closed (4 examples) | `packages/padmgr/test/storage.test.ts` |
| REQ-PAD-02 | Leftover temporary file is ignored | `packages/padmgr/test/storage.test.ts` |
| REQ-PAD-03 | Used slices are zero on disk | `packages/padmgr/test/storage.test.ts` |
| REQ-PAD-03 | Recovery zeroes slices left by a crash | `packages/padmgr/test/storage.test.ts` |
| REQ-PAD-03 | Help text carries the flash caveat | `packages/padmgr/test/cli.test.ts` |
| REQ-PAD-04 | Second manager on the same data directory refuses to start | `@qa — tests/e2e/padmgr-lock.test.ts` |
| REQ-PAD-04 | Stale lock is taken over | `packages/padmgr/test/lock.test.ts` |
| REQ-PAD-04 | A pad directory cannot be registered with two managers | `@qa — tests/e2e/padmgr-lock.test.ts` |
| REQ-PAD-04 | Listens on loopback only | `packages/padmgr/test/cli.test.ts` |
| REQ-PAD-04 | A port that fetch refuses is not accepted | `packages/padmgr/test/cli.test.ts` |
| REQ-PAD-04 | Port 0 never yields a port that fetch refuses | `packages/padmgr/test/cli.test.ts` |
| REQ-PAD-04 | The blocked list matches this Node | `packages/local/test/ports.test.ts` |
| REQ-PAD-04 | An empty lock is held, not stale | `packages/padmgr/test/lock.test.ts` |
| REQ-PAD-04 | Of several managers started together, exactly one wins (2 examples) | `@qa — tests/e2e/padmgr-lock.test.ts` |
| REQ-PAD-04 | A sharing error ends the attempt, and the next attempt judges the lock afresh (7 examples) | `@qa — packages/local/test/lock-order.test.ts` |
| REQ-PAD-04 | A sharing error that does not end is reported as held, never as the operating system's error (3 examples) | `@qa — packages/local/test/lock-order.test.ts` |
| REQ-PAD-04 | Any other error is a real failure and is thrown at once (4 examples) | `@qa — packages/local/test/lock-order.test.ts` |
| REQ-PAD-04 | A lock its holder cannot read is not shown as held, and release leaves it | `@qa — packages/local/test/lock-order.test.ts` |
| REQ-PAD-04 | A takeover whose lock.takeover cannot be deleted still holds the lock | `@qa — packages/local/test/lock-order.test.ts` |
| REQ-PAD-04 | A delete that Windows keeps refusing leaves the lock and throws nothing | `@qa — packages/local/test/lock-order.test.ts` |
| REQ-PAD-04 | Many processes contend for one lock, on the real file system | `@qa — packages/local/test/lock-race.test.ts` |
| REQ-PAD-04 | The pad manager names the code of a pad lock it could not take at startup | `@qa — packages/padmgr/test/api.test.ts` |
| REQ-PAD-04 | A manager whose pad lock was replaced stops using the pad | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-04 | A directory skipped at startup stays registered | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-04 | Pad file names stay inside the two owning packages | `tools/pad-boundary.test.mjs` |
| REQ-PAD-05 | Two parties exchange an authenticated frame and a sealed frame | `@qa — tests/e2e/exchange.test.ts` |
| REQ-PAD-05 | Engine results map to HTTP responses (13 examples) | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-05 | Unknown link | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-05 | Registering the same directory again returns the same link | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-05 | A second directory carrying a registered link id is refused | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-05 | Unknown route and wrong method (3 examples) | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-05 | An unexpected storage failure is reported and the link recovers | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-06 | Gauge reflects use | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-06 | Low gauge | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-06 | Link with unusable state is listed, not hidden | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-06 | Placeholder link registered at run time is labelled | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-06 | Placeholder pad is labelled | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-07 | No pad bytes in output | `@qa — tests/e2e/exchange.test.ts` |
| REQ-PAD-07 | Unsafe allocation is not used | `tools/pad-boundary.test.mjs` |
| REQ-PAD-08 | Request refused at the door (10 examples) | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-08 | Registration requires JSON | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-08 | A preflight is refused | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-08 | The slice's own caller is admitted | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-09 | Provisioned files are private | `packages/provision/test/provision.test.ts` |
| REQ-PAD-09 | State stays private across writes | `packages/padmgr/test/storage.test.ts` |
| REQ-PAD-09 | A world-readable pad is refused | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-09 | Witness and client state are private | `packages/witness/test/node.test.ts` |
| REQ-PAD-09 | A program refuses a directory or capability file that others can reach (5 examples) | `packages/padmgr/test/capability.test.ts` |
| REQ-PAD-09 | A caller ignores an endpoint file that others could have written | `packages/local/test/endpoint.test.ts` |
| REQ-PAD-10 | A request without the capability is refused (5 examples) | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-10 | An authenticated answer carries the reply token | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-10 | Health needs no token and reveals none | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-10 | Tokens change at every start and come from the capability pad | `packages/padmgr/test/cli.test.ts` |
| REQ-PAD-10 | No usable capability, no start (4 examples) | `packages/padmgr/test/cli.test.ts` |
| REQ-PAD-10 | A caller rejects an impostor on the pad manager's port | `packages/witness/test/node.test.ts` |
| REQ-PAD-10 | Only the exact health path is exempt | `packages/padmgr/test/api.test.ts` |
| REQ-PAD-10 | A body is not sent to an unproven endpoint | `packages/witness/test/node.test.ts` |
| REQ-PAD-10 | A left-over endpoint file is removed at start | `packages/padmgr/test/capability.test.ts` |
| REQ-PAD-10 | Tokens are not disclosed | `packages/padmgr/test/cli.test.ts` |
| REQ-PRV-01 | Pad is the XOR of its sources | `packages/provision/test/provision.test.ts` |
| REQ-PRV-01 | Initial state is written | `packages/provision/test/provision.test.ts` |
| REQ-PRV-02 | No default source | `packages/provision/test/provision.test.ts` |
| REQ-PRV-02 | Placeholder pad is labelled at creation | `packages/provision/test/provision.test.ts` |
| REQ-PRV-02 | Placeholder mixed with a file source takes the better class | `packages/provision/test/provision.test.ts` |
| REQ-PRV-02 | Placeholder given twice is refused | `packages/provision/test/provision.test.ts` |
| REQ-PRV-02 | The warning constant has the specified text | `packages/link/test/frame.test.ts` |
| REQ-PRV-02 | The unknown-class constant has the specified text | `packages/link/test/frame.test.ts` |
| REQ-PRV-03 | Short source aborts | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | The same file given twice is refused | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | A copy of a source is refused | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | An all-zero output block is refused | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | Missing source file | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | File source is zeroed after use | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | Consumed file source is refused | `packages/provision/test/provision.test.ts` |
| REQ-PRV-03 | A file source in use by another run is refused | `packages/provision/test/provision.test.ts` (D-SLC-19, lane D) |
| REQ-PRV-03 | A killed run leaves what it read zeroed | `packages/provision/test/provision.test.ts` (D-SLC-19, lane D) |
| REQ-PRV-04 | The two copies are identical | `packages/provision/test/provision.test.ts` |
| REQ-PRV-04 | Unsafe output locations are refused (2 examples) | `packages/provision/test/provision.test.ts` |
| REQ-PRV-04 | A write that does not verify is rejected | `packages/provision/test/provision.test.ts` |
| REQ-PRV-05 | Capability pad is written once, private, and labelled | `packages/provision/test/provision.test.ts` |
| REQ-PRV-05 | An existing capability pad is not overwritten | `packages/provision/test/provision.test.ts` |
| REQ-PRV-05 | Capability pad is the XOR of its sources | `packages/provision/test/provision.test.ts` |
| REQ-PRV-05 | Link options are refused with --capability | `packages/provision/test/provision.test.ts` |

## Verified facts

All runs: 2026-12-05, Node 26.13.1 on Windows 11, scratch directory outside the repository.

| Fact the spec relies on | Source |
| ----------------------- | ------ |
| The `pad.json` and `state.json` examples above are valid JSON. | Extracted from this file and parsed with `JSON.parse`. |
| `fs.renameSync` replaces an existing file on Windows. | Scratch script `fsprobe.mjs`: "rename-over-existing ok: true platform win32". |
| `fs.fsyncSync` on a directory handle fails with `EPERM` on Windows. | `fsprobe.mjs`: "dir fsync: FAILS EPERM". |
| Opening an existing file with flag `wx` fails with `EEXIST`. | `fsprobe.mjs`. |
| `process.kill(pid, 0)` throws `ESRCH` for a process id that is not running. | `fsprobe.mjs`. |
| Writing 32 zero bytes at offset 32 of a 96-byte file zeroes exactly that range and keeps the size. | `fsprobe.mjs`. |

## Security Requirements

- Counter and state durability: REQ-PAD-02. Missing or damaged state never falls back to defaults.
- Erasure is in-place zeroing with a stated limit: REQ-PAD-03.
- One process per pad: REQ-PAD-04.
- No link-pad bytes leave the pad manager in any response, log or error: REQ-PAD-07. The two start tokens of the capability pad are the exception (REQ-PAD-10, R-16).
- No default entropy source and a fixed warning on every surface that shows a placeholder pad: REQ-PRV-02.
- Entropy is never stretched or reused: REQ-PRV-03.
- Pad directories, `*.pad` files and entropy files are never committed. The `.gitignore` excludes `*.pad`, `demo-data/`, `test-data/` and `.chitpad-data/`. Keep any other data root outside the checkout.

## Pipeline Contract

See `slice-plan.md`. No deployment is in scope.

## Technical Constraints

- Synchronous file I/O in the pad manager, so that the step order of REQ-LNK-06 and REQ-LNK-07 cannot interleave.
- The pad manager is Node-only. It is not a candidate for Cloudflare Workers in its current form; a Workers version would be a Durable Object with its own storage port.
- A request body of up to 16 MiB is buffered in memory.

## Open Questions / Assumptions

None open. Recorded with the user's decisions (2026-12-05) in `slice-plan.md`. The one that touches this document, decided as recommended: OQ-SLC-04 (the demo is built and tested with the placeholder source). Raised by the B5 audit and decided by the user: OQ-SLC-11, the caller capability, is built (REQ-PAD-10, REQ-PRV-05, D-SLC-06).
