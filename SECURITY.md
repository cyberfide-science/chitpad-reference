# Security policy

## Status

Chitpad is an experimental research reference, published so that the method can be evaluated and attacked. It has **not been independently reviewed or audited**. There are no supported versions, no releases and nothing deployed: the only thing to report against is the code and the specs in this repository. Do not use it to protect anything real.

## What counts as a finding

The ledger, [`docs/specs/assumptions-ledger.md`](docs/specs/assumptions-ledger.md), states what the project claims and what it concedes. README section 7, ["How to attack this"](README.md#7-how-to-attack-this), lists where to push.

**A finding is:**

- anything that breaks the bound of a claim row (C-01 to C-17) under that row's stated assumptions; or
- a way past a control (the core-path checker, the run-time trap, a refusal, a lock, a capability check) that the ledger does not already concede.

**Not a finding:**

- anything a residual row (R-01 to R-19) already concedes;
- anything in the out-of-scope list of README section 7 or the ledger's threat model (for example compromise of an honest party's host, denial of service, traffic analysis);
- predicting a placeholder pad: the demo pads come from the operating system's generator, and no claim holds for them (A-01, R-01).

If you are not sure which side of the line something falls on, report it privately.

## How to report

- **A finding that is not conceded** (it breaks a claim or gets past a control in a way the ledger does not concede): report it privately through GitHub's private vulnerability reporting form, at [Security > Report a vulnerability](https://github.com/cyberfide-science/chitpad-reference/security/advisories/new). This form is the one private channel; there is no security mailbox. The form opens when the repository becomes public.
- **Conceded items, questions about a claim or a bound, and wording problems**: open a public issue.

Please include the commit you tested, the claim or control concerned, and the smallest steps or test that show it. A failing test in the style of the repository's own tests is the most useful form.

## What to expect

- The maintainers handle reports on a best-effort basis. There is no response-time commitment and no bounty.
- A confirmed finding is normally fixed in the code or written into the ledger as a stated limit.
- Reporters are credited by the name or handle they give, in the advisory and the change, unless they ask not to be.

## Good faith

Research on this code that stays within this repository's own code and your own machines, and that is reported as above, is welcome; no legal action is intended against anyone who does it in good faith.
