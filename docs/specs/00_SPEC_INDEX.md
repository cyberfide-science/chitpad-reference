# Chitpad Spec Index

Chitpad is an information-theoretic security design: one-time pads, one-time authentication and witness quorums, with no reliance on any computation being hard. These specs cover the first vertical slice only.

**This is the public evaluation edition: a research reference, not for production use** (user decision D-SLC-18 in `slice-plan.md`, which supersedes D-SLC-01 for this repository).

**Status of all specs: Spec Ready. The questions D-SLC-18 raised for this public evaluation edition are decided (OQ-SLC-17 to OQ-SLC-28 in `slice-plan.md`); no question is open. D-SLC-01 still governs the private development repository. D-SLC-19 (`slice-plan.md`) designs the plan's fix lanes A to G, H1 and J1: REQ-WIT-05 is rewritten, and REQ-WIT-12, REQ-DRL-15 and REQ-DRL-16 are new. Lanes A to G and J1 are merged (`6f2e03d`, `d3b6ae0`), and the documentation lanes H1 and H2 bring the ledger and the README in line with them (status in D-SLC-19).** The Windows full suite is not reliable under load; the POSIX run is the authoritative verification (D-SLC-19 status). D-SLC-15 (`slice-plan.md`): the user decided on 2026-12-06/07 to close now the gaps the README's claims-to-tests trace found. It is implemented: the `HELLO` fix at `05d9674` (ledger C-16 now claims the bound answer), the drills REQ-DRL-11 to 14 and the 507 row at `489e25b`, and the residuals R-16 and R-17. D-SLC-16 (the lock contention test asserts safety and progress, not fairness) was implemented at `184a4c0`, with its POSIX record at `65cd818`. D-SLC-17, the rulings on the review and security audit of `0507a59`, is implemented: the first `hello` value is 2 (`d414b48`), the lock contention test stops at 500 holds or a 60 s deadline (`1b53ab8`), and the POSIX record for `1b53ab8` is at `26f62b0`. The user decided OQ-SLC-14 on 2026-12-06 (keep investigating the clone drill's unexplained failure, D-SLC-12) and then OQ-SLC-15 the same day: close it on D-SLC-13's lock fix, the most likely cause, not proven, accepted as a residual with the capture kept. In a separate decision, OQ-SLC-16, the user accepted the two other failures seen once (the race loser's 4294967295 exit and run A2's nested failures) as residuals (D-SLC-14; `slice-plan.md`, Pipeline Contract item 3). The three done-conditions D-SLC-14 left are met, as PR #1 records: the port scan's limit is 40 s in its test (`ddcf291`); the container run was made at `ddcf291` (`docs/verification/posix-run.md`); and at `41c084e`, which differs from the run commit only under `docs/verification/` and `docs/specs/`, the final review (the pipeline's AI reviewer role) approved and the final security audit (its AI security role) reported no critical, high or open medium finding; neither is an independent audit. The user decided OQ-SLC-01 to OQ-SLC-09 as recommended, and OQ-SLC-11 to OQ-SLC-13 (raised by the B5 audit) against the recommended default: all three are built (D-SLC-06). The decisions are recorded in `slice-plan.md`.

## Reading order

| # | Spec | ID | Covers | Requirement prefixes |
|---|---|---|---|---|
| 1 | [slice-plan.md](slice-plan.md) | FEAT-SLC-01 | Goal, stack, layout, build order, QA plan, review focus, the local gate, departures from the design session, **the user's decisions** | `REQ-SLC` |
| 2 | [assumptions-ledger.md](assumptions-ledger.md) | FEAT-LED-01 | Threat model, assumptions, claims with numeric bounds, non-claims, component tags, the rule that bans computational primitives from the core path | `REQ-LED` |
| 3 | [link-layer.md](link-layer.md) | FEAT-LNK-01 | Frame format, one-time pad, one-time Poly1305, counters, replay and clone handling, crash safety | `REQ-LNK` |
| 4 | [pad-manager.md](pad-manager.md) | FEAT-PAD-01 | Pad files, the pad manager and its API, the provisioning tool and entropy sources | `REQ-PAD`, `REQ-PRV` |
| 5 | [witness-flows.md](witness-flows.md) | FEAT-WIT-01 | Witness node, client, enroll, authenticate, sign, verify, dispute, thresholds, failure drills | `REQ-WIT`, `REQ-DRL` |

## Identifier families in use

| Family | Meaning | Highest used |
|---|---|---|
| `FEAT-<PREFIX>-NN` | One per spec | `-01` each |
| `REQ-LED-NN` | Ledger and core-path rule | 08 |
| `REQ-LNK-NN` | Link layer | 15 |
| `REQ-PAD-NN` | Pad files and pad manager | 10 |
| `REQ-PRV-NN` | Provisioning | 05 |
| `REQ-WIT-NN` | Witness node, client and flows | 12 |
| `REQ-DRL-NN` | Failure drills | 16 |
| `REQ-SLC-NN` | Slice plan | 04 |
| `D-LNK-NN`, `D-WIT-NN`, `D-SLC-NN` | Decisions (`D-SLC-01` is the user's: the development repository is private permanently (superseded for this edition by `D-SLC-18`); `D-SLC-02` to `D-SLC-04` are the rulings on build steps B0 to B3; `D-SLC-05` is the ruling on the B5 review and security audit; `D-SLC-06` is the design of the three additions the user decided on; `D-SLC-07` is the ruling on the final review and security audit; `D-SLC-08` to `D-SLC-10` are the rulings on the three delta reviews and audits that followed; `D-SLC-11` rules on the full-range port scan, the trap caveats and the clone drill; `D-SLC-12` rules on the trap's replacements, the record of a call, `node:util`, the run commit and the clone drill's investigation; `D-SLC-13` rules on sharing errors in the lock procedure, what closes the clone drill on that cause, and three test findings; `D-SLC-14` records the user's two decisions, closing the clone drill on the lock fix and accepting the other failures seen once as residuals, and sets the port scan's limit to 40 s; `D-SLC-15` records the user's decision to close the gaps the claims-to-tests trace found, rules `HELLO`'s constant value a defect, and specifies the drills, the 507 row and two residuals; `D-SLC-16` rules that the lock contention test asserts safety and progress, not fairness; `D-SLC-17` rules on the review and audit of `0507a59`: `README.md` beside the POSIX record, the lock test's stop condition, the first `hello` value, and `seq.json` rollback; `D-SLC-18` records the user's decision to publish this evaluation edition from a new repository, superseding `D-SLC-01` for this repository only; `D-SLC-19` designs the plan's fix lanes A to G, H1 and J1, among them the opened-session rule for authentication and the request value `n` on every counted answer) | `D-LNK` 01, `D-WIT` 01, `D-SLC` 19 |
| `OQ-SLC-NN` | Questions raised by the specs (in `slice-plan.md`). 01 to 16 are decided (14 to 16 on 2026-12-06); 10 is withdrawn and not reused; of those raised by D-SLC-18, 22 (the owner only), 23 to 26 and 28 were decided on 2026-12-10, 27 on 2026-12-11, and 17 to 21 and the name in 22 on 2026-12-11; none is open. | 28 |
| `AS-SLC-NN` | Assumptions made without asking (in `slice-plan.md`) | 08 |
| `A-NN`, `C-NN`, `R-NN`, `L-NN` | Ledger rows: assumptions, claims, residuals, components | 08, 17, 19, 17 |

## Diagrams

Mermaid sources and rendered SVGs are in `docs/architecture/`:

- `slice-topology.mmd`: the processes, pads and channels of the slice.
- `sign-verify-dispute.mmd`: the message sequence of the three main flows.

## Background (not normative)

- `docs/session/design-rationale.md`: the reasoning of the design session that produced the design (the transcript itself is not part of this edition).
- `docs/artifacts/one-time-pad-lifecycle.html`, `docs/artifacts/pads-at-scale.html`: the two explanatory pages from that session.

These explain the reasoning. They are referenced, not incorporated: no requirement depends on them, and where they differ from a spec the spec governs. The differences are listed in `slice-plan.md`, "Departures from the design session".
