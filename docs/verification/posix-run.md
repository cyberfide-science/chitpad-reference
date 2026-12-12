# POSIX run of the local gate (D-SLC-17, Pipeline Contract item 2)

Owner: `@qa`. Run in a Docker container (the user permitted Docker), not in WSL. The complete raw log is `docs/verification/posix-run.log`; every line number below is a line of that file, and each was computed from it and checked by a script before this record was committed (see "Checked before commit"). This record stands only for the commit named below; the final tip differs from it only under `docs/verification/` and `docs/specs/`, and in `README.md` (D-SLC-17). It replaces the record for `184a4c0` (D-SLC-16), which stays in git history.

| Item | Value |
|---|---|
| Run date | 2026-12-07 02:45:37 UTC (container clock, log line 92; the host clock is line 1, 2026-12-07T02:45:36Z) |
| Commit under test | `1b53ab821ed8571638391d6f628c69004c8c0165`, the last commit of lane `fix/gate-skip-reader` (PR #2) at the time of the run that changes a file outside `docs/verification/`, `docs/specs/` and `README.md`: "test: the lock contention test stops at a count, not a clock (D-SLC-17)", on top of `d414b48` (`@dev-backend`, F1 and Issue 2); checked out in the container (log lines 87 and 89) |
| Image | `node:26`, `node@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a`, linux/amd64 (log line 2); Docker 29.7.2 (line 3) |
| `docker run` command | log lines 4 and 5: `MSYS_NO_PATHCONV=1 docker run --rm --name chitpad-posix-qa17 -u node -e SHA=1b53ab821ed8571638391d6f628c69004c8c0165 -v <scratchpad>/d17-qa/posix:/in:ro node:26 bash -c '...'`. `/in` is read-only and holds a `git bundle` of the branch and the scripts. The `bash -c` text first prints every script, then runs them. In this public edition the host directory in log line 5 is replaced by `<input directory on the host>`; nothing else in the log is changed. |
| Scripts printed in the log before they run | `run.sh` lines 6 to 32; `mutants.sh` lines 33 to 67; `mutate.mjs` lines 68 to 81 (marker lines `=== SCRIPT <name> BEGIN` and `END`). The scripts are the ones of the `ddcf291` record, unchanged. |
| Node / npm | `v26.14.0` (line 94) / `11.21.3` (line 96). The Windows runs used 26.13.1. |
| User | `uid=1000(node) gid=1000(node)` (line 98), umask `0022` (line 99): not root |
| Work directory | `/home/node/work`, a `git clone` of the bundle made inside the container (line 83), checked out detached at the SHA above (line 87); `git status --short` (line 90) printed nothing |
| File system of the work directory | `stat -f`: `Type: overlayfs` (line 105); `df -T`: `overlay` on `/` (line 111). Kernel `6.6.87.2-microsoft-standard-WSL2` (line 113; Docker Desktop's VM). |
| Network | The default bridge was left connected. No test of the suite uses anything but loopback and, for the port scan, the reserved name `chitpad-probe.invalid`, which never resolves. |
| Clone warning | `git clone` printed `warning: remote HEAD refers to nonexistent ref, unable to checkout` (line 85): the bundle holds one branch, no HEAD. The commit is checked out by SHA on the next command (line 87). |

## Exit codes (log lines 128, 160, 166, 178, 883)

| Command | Exit code |
|---|---|
| `npm ci` | 0 |
| `npm run build` | 0 |
| `npm run typecheck` | 0 |
| `npm run lint` | 0 (includes `lint:core`) |
| `npm run test` | 0 |

## Test tally (`npm test`, log lines 875 to 881)

tests 661, suites 14, pass 661, fail 0, cancelled 0, skipped 0, todo 0. The nested gate is part of it, including "No unexplained skips" (line 623).

## Skipped tests

None: `skipped 0` (line 880), and the log holds no `﹣` and no `# SKIP` (`grep -c`: 0 matches in the whole log).
For comparison, three Windows full runs at `1b53ab8`, each alone and not overlapping: all three exit 0 with 661 tests, 649 passed, 12 skipped, 0 failed. The 12 skips are the 12 POSIX-only tests below; all ran and passed here.

## The changed test of D-SLC-17 on POSIX

The contention test (8 processes, stops when the counter reaches 500 or at the 60 s backstop; assertions in the order exit 0, no foreign error, `holds`, counter equals holds, counter at least 500) passed at line 374. The tests of D-SLC-15 and of `@dev-backend`'s F1 passed again: REQ-DRL-11 at 561, REQ-DRL-14 at 598, the 14-row refusal mapping at 529, "An answer withheld from one enrollment check does not answer the next" at 212, "The HELLO value is persisted before use and never repeats" at 235.

## Every POSIX-only test, and the raw-log line at which it ran and passed

The 12 that Windows skips:

| Log line | Test | Windows reason |
|---|---|---|
| 199 | REQ-PAD-09 a data directory that group or others can write is refused with exit 2 (POSIX) | file modes |
| 340 | REQ-PAD-10 an endpoint file with a group or other permission bit is no endpoint (POSIX) | file modes |
| 341 | REQ-PAD-10 an endpoint file in a directory that group or others can write is no endpoint (POSIX) | file modes |
| 343 | isDirectoryPrivate: true unless group or others can write (POSIX) | file modes |
| 376 | REQ-PAD-09 a lock file has mode 0600 (POSIX) | file modes |
| 442 | REQ-PAD-08 the data directory and the registry are private | file modes |
| 443 | REQ-PAD-09 a pad file with group or other permission bits is refused (POSIX) | file modes |
| 447 | REQ-PAD-09 a capability file or a data directory that group or others can reach is refused with exit 4 (POSIX) | file modes |
| 501 | REQ-PAD-09 provisioned files are private (POSIX) | file modes |
| 544 | REQ-PAD-09 witness records and the enrollment table are private (POSIX) | file modes |
| 548 | REQ-PAD-09 serve and enroll exit 2 on a data directory that group or others can write (POSIX) | file modes |
| 847 | REQ-LED-02: a symbolic link under src is rejected | the platform refused a symbolic link |

Three more run on both systems but assert modes only on POSIX: line 196 `REQ-PAD-09 client state is private`, line 342 `isDirectoryPrivate: a directory that is there is private; one that is missing is not private on POSIX`, line 448 `REQ-PAD-09 a private data directory with private capability files starts (POSIX positive control)`.

## POSIX-only mutants

Made as in the previous record: a scratch copy inside the container (`cp -a /home/node/work /home/node/mut-<name>`), the condition `C` replaced by `true ? false : C` (for `isDirectoryPrivate`, the returned value with `true`) by `mutate.mjs`, which refuses anything but exactly one match; run with `node --test --test-timeout=40000`.

| Mutant (file) | Log lines (commands, then result) | Test files run | Failing test(s), log line |
|---|---|---|---|
| Endpoint file mode check (`packages/local/src/endpoint.ts`) | 884 to 890, result 891 to 893 | `packages/local/test/endpoint.test.ts` | REQ-PAD-10 an endpoint file with a group or other permission bit is no endpoint (POSIX) (892) |
| Endpoint directory check (`packages/local/src/endpoint.ts`) | 894 to 900, result 901 to 903 | `packages/local/test/endpoint.test.ts` | REQ-PAD-10 an endpoint file in a directory that group or others can write is no endpoint (POSIX) (902) |
| `isDirectoryPrivate` itself always true (`packages/local/src/endpoint.ts`) | 904 to 910, result 911 to 913 | `packages/local/test/endpoint.test.ts`, `packages/padmgr/test/capability.test.ts`, `packages/witness/test/node.test.ts`, `packages/client/test/cli.test.ts` | 6 tests, lines 912 to 917 |
| Capability file modes (`packages/padmgr/src/capability.ts`) | 919 to 925, result 926 to 928 | `packages/padmgr/test/capability.test.ts` | REQ-PAD-09 a capability file or a data directory that group or others can reach is refused with exit 4 (POSIX) (927) |
| Data-directory check of the pad manager (`packages/padmgr/src/capability.ts`) | 929 to 935, result 936 to 938 | `packages/padmgr/test/capability.test.ts` | REQ-PAD-09 a capability file or a data directory that group or others can reach is refused with exit 4 (POSIX) (937) |
| Data-directory check of the witness (`packages/witness/src/node/cli.ts`) | 939 to 945, result 946 to 948 | `packages/witness/test/node.test.ts` | REQ-PAD-09 serve and enroll exit 2 on a data directory that group or others can write (POSIX) (947) |
| Data-directory check of the client (`packages/client/src/cli.ts`) | 949 to 955, result 956 to 958 | `packages/client/test/cli.test.ts` | REQ-PAD-09 a data directory that group or others can write is refused with exit 2 (POSIX) (957) |
| Pad file modes (`packages/padmgr/src/fs-storage.ts`) | 959 to 965, result 966 to 968 | `packages/padmgr/test/capability.test.ts` | REQ-PAD-09 a pad file with group or other permission bits is refused (POSIX) (967) |

All 8 mutants are killed (every `exit=` line is 1: lines 891, 901, 911, 926, 936, 946, 956, 966; each `matches=1`: lines 887, 897, 907, 922, 932, 942, 952, 962). The log ends at line 969 (`=== end of mutants`).

## Checked before commit

A script (`gen.mjs`, scratch) computed every cited line from the log and refused to write the record unless each cited test line starts with `✔`, each `EXIT[...]=0`, the tally lines, the 8 `=== MUTANT` blocks with `matches=1` and `exit=1`, and the commit, date and layout lines hold; the log holds no `﹣` and no `# SKIP`; and 661 = 661 + 0 + 0.

## Not claimed

The run shows the checks fire on this container's overlayfs as uid 1000 with umask 0022. It does not show them on other file systems, nor as root. The mutants of the lock test (M1, M2, M3 five times, M10) were run on Windows, not here.
