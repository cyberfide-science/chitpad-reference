# POSIX run of the local gate (D-SLC-17, Pipeline Contract item 2) at this edition's first commit

Run in a Docker container (not in WSL). The complete raw log is `docs/verification/posix-run.log`; every line number below is a line of that file, and each was checked against it by a script before this record was committed (see "Checked before commit"). This record stands for the first commit of this repository, named below, and for no other. It replaces the record for `1b53ab8` of the development repository, which this edition's first commit carried (decision D-SLC-18, assumption AS-SLC-08: a record cannot live in the commit it names, so it is this repository's second commit).

| Item | Value |
|---|---|
| Run date | 2026-12-12 15:40:23 UTC (container clock, log line 119); the whole `docker run` took 3 min 53 s (15:40:22Z to 15:44:15Z, host clock) |
| Commit under test | `fff43d68052c0d1481af144a59a2ffec1811d422`, this repository's first commit (tree `3d3d6114f0ffcb4f3369d3a1e071a25c2f27c988`); checked out detached in the container (log lines 114 and 116); `git status --short` (line 117) printed nothing |
| Image | `node:26`, `node@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a` (the digest of the earlier records), linux/amd64; Docker 29.7.2 |
| Command | `docker run --rm -u node -v <input directory on the host>:/in:ro node@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a bash -c '<print the three scripts, then /in/run.sh fff43d68052c0d1481af144a59a2ffec1811d422 /in; /in/mutants.sh /in>'`. `/in` is read-only and holds a `git bundle` made with `git bundle create chitpad.bundle HEAD` and the three scripts. The log is the combined output of that command and starts with the scripts' text (the host command line is not part of the log, so there is no host path in it). |
| Scripts printed in the log before they run | `run.sh` lines 1 to 37; `mutants.sh` lines 38 to 74; `mutate.mjs` lines 75 to 92 (marker lines `=== SCRIPT <name> BEGIN` and `END`). They are the files `tools/posix/run.sh`, `mutants.sh` and `mutate.mjs` of this commit. |
| Node / npm | `v26.14.0` (line 121) / `11.21.3` (line 123). The Windows gate of the same commit used 26.13.1. |
| User | `uid=1000(node) gid=1000(node)` (line 125), umask `0022` (line 126): not root |
| Work directory | `/home/node/work`, a `git clone` of the bundle made inside the container (line 94) |
| File system of the work directory | `stat -f`: `Type: overlayfs` (line 132); `df -T`: `overlay` on `/` (line 138). Kernel `6.6.87.2-microsoft-standard-WSL2` (line 140; Docker Desktop's VM). |
| Network | Default bridge left connected; the suite uses only loopback and the reserved name `chitpad-probe.invalid`, which never resolves. |

## Exit codes (log lines 155, 185, 191, 203, 1021)

| Command | Exit code |
|---|---|
| `npm ci` | 0 |
| `npm run build` | 0 |
| `npm run typecheck` | 0 |
| `npm run lint` | 0 (includes `lint:core`) |
| `npm run test` | 0 |

## Test tally (`npm test`, log lines 1013 to 1020)

tests 768, suites 17, pass 768, fail 0, cancelled 0, skipped 0, todo 0; `duration_ms` 181267.86 (about 3 min 1 s). The nested gate is part of it, including "No unexplained skips" (line 714).

## Skipped tests

None: `skipped 0` (line 1018), and the log holds no `﹣` and no `# SKIP` (`grep -c`: 0 matches in the whole log).
For comparison, the Windows gate of the same commit (Node 26.13.1, `npm ci --ignore-scripts`, build, typecheck, lint, test all exit 0): 768 tests, 756 passed, 12 skipped, 0 failed. The 12 skips are the 12 POSIX-only tests below; all ran and passed here.

## Every POSIX-only test, and the raw-log line at which it ran and passed

The 12 that Windows skips:

| Log line | Test | Windows reason |
|---|---|---|
| 224 | REQ-PAD-09 a data directory that group or others can write is refused with exit 2 (POSIX) | file modes |
| 409 | REQ-PAD-10 an endpoint file with a group or other permission bit is no endpoint (POSIX) | file modes |
| 410 | REQ-PAD-10 an endpoint file in a directory that group or others can write is no endpoint (POSIX) | file modes |
| 412 | isDirectoryPrivate: true unless group or others can write (POSIX) | file modes |
| 446 | REQ-PAD-09 a lock file has mode 0600 (POSIX) | file modes |
| 512 | REQ-PAD-08 the data directory and the registry are private | file modes |
| 513 | REQ-PAD-09 a pad file with group or other permission bits is refused (POSIX) | file modes |
| 517 | REQ-PAD-09 a capability file or a data directory that group or others can reach is refused with exit 4 (POSIX) | file modes |
| 572 | REQ-PAD-09 provisioned files are private (POSIX) | file modes |
| 629 | REQ-PAD-09 witness records and the enrollment table are private (POSIX) | file modes |
| 633 | REQ-PAD-09 serve and enroll exit 2 on a data directory that group or others can write (POSIX) | file modes |
| 962 | REQ-LED-02: a symbolic link under src is rejected | the platform refused a symbolic link |

Three more run on both systems but assert modes only on POSIX: line 221 `REQ-PAD-09 client state is private`, line 411 `isDirectoryPrivate: a directory that is there is private; one that is missing is not private on POSIX`, line 518 `REQ-PAD-09 a private data directory with private capability files starts (POSIX positive control)`.

## POSIX-only mutants

Made in a scratch copy inside the container (`cp -a /home/node/work /home/node/mut-<name>`), the condition replaced by `true ? false : C` (for `isDirectoryPrivate`, the returned value with `true`) by `mutate.mjs`, which refuses anything but exactly one match; run with `node --test --test-timeout=40000`.

| Mutant (file) | Log lines (block, then `exit=`) | Seconds | Failing test(s), log line |
|---|---|---|---|
| Endpoint file mode check (`packages/local/src/endpoint.ts`) | 1022 to 1031, exit 1029 | 0 | REQ-PAD-10 an endpoint file with a group or other permission bit is no endpoint (POSIX) (1030) |
| Endpoint directory check (`packages/local/src/endpoint.ts`) | 1032 to 1041, exit 1039 | 0 | REQ-PAD-10 an endpoint file in a directory that group or others can write is no endpoint (POSIX) (1040) |
| `isDirectoryPrivate` itself always true (`packages/local/src/endpoint.ts`) | 1042 to 1056, exit 1049 | 16 | 6 tests, lines 1050 to 1055 |
| Capability file modes (`packages/padmgr/src/capability.ts`) | 1057 to 1066, exit 1064 | 0 | REQ-PAD-09 a capability file or a data directory that group or others can reach is refused with exit 4 (POSIX) (1065) |
| Data-directory check of the pad manager (`packages/padmgr/src/capability.ts`) | 1067 to 1076, exit 1074 | 1 | the same test (1075) |
| Data-directory check of the witness (`packages/witness/src/node/cli.ts`) | 1077 to 1086, exit 1084 | 16 | REQ-PAD-09 serve and enroll exit 2 on a data directory that group or others can write (POSIX) (1085) |
| Data-directory check of the client (`packages/client/src/cli.ts`) | 1087 to 1096, exit 1094 | 1 | REQ-PAD-09 a data directory that group or others can write is refused with exit 2 (POSIX) (1095) |
| Pad file modes (`packages/padmgr/src/fs-storage.ts`) | 1097 to 1106, exit 1104 | 2 | REQ-PAD-09 a pad file with group or other permission bits is refused (POSIX) (1105) |

All 8 mutants are killed (every `exit=` line is 1: lines 1029, 1039, 1049, 1064, 1074, 1084, 1094, 1104; each `matches=1`: lines 1025, 1035, 1045, 1060, 1070, 1080, 1090, 1100). The log ends at line 1107 (`=== end of mutants`).

## Checked before commit

A scratch script read the log and confirmed, for every line cited above, that it holds what this record says it holds (each cited test line starts with `✔`; each `EXIT[...]=0`; the tally lines; the 8 `=== MUTANT` blocks with `matches=1` and `exit=1`; the commit, date, Node and user lines), that the log holds no `﹣` and no `# SKIP`, and that 768 = 768 + 0 + 0. A search of the log for Windows user-profile paths, application-data directories, hosted-chat or session links, commit-trailer text, account names and machine names found nothing, and no redaction was needed.

## Not claimed

The run shows the checks fire on this container's overlayfs as uid 1000 with umask 0022. It does not show them on other file systems, nor as root. The lock-procedure, trap, port-scan and clone-drill mutants were not run here.
