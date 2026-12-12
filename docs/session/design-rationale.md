# Chitpad design rationale

**What this is.** Chitpad's design came out of one working session on 2026-12-05 between the person who directed the project and an AI assistant. This document records what that session asked, what it concluded and why. It replaces the session transcript, which is not part of this evaluation edition (decision D-SLC-18, OQ-SLC-23). Quotations below are the session's own wording for statements the specs and the README cite.

**Status: background, not specification.** No requirement depends on this document. The specs in [`docs/specs/`](../specs/00_SPEC_INDEX.md) checked the session's statements rather than adopting them; where this document and a spec differ, the spec governs. The differences are listed in `slice-plan.md`, "Departures from the design session", and summarised in the README.

The two explainer pages made during the session are kept as self-contained files: [`one-time-pad-lifecycle.html`](../artifacts/one-time-pad-lifecycle.html) and [`pads-at-scale.html`](../artifacts/pads-at-scale.html). Each now carries a banner saying it is background, not the specification.

## 1. The question

Suppose all mathematics became simple and fast, as if P = NP. Encryption with short reusable keys, public-key signatures, hash functions and zero-knowledge proofs as deployed would all fall, because each rests on a problem being hard. People would still need to prove who they are online, sign for something in a way the law can rely on, and show that they own an asset so that a transaction can be trusted. What mechanism is left that does not rely on hardness?

## 2. The answer in outline

That world is Impagliazzo's "Algorithmica". The cryptography that survives it is **information-theoretic** (unconditional): schemes proven secure against an attacker with unlimited computing power, which is a stronger adversary than P = NP and includes any quantum computer.

Two facts bound the design space:

- Over a public channel, two parties with no prior shared secret cannot create one against an unbounded eavesdropper (Shannon; Maurer).
- Anything a verifier can check using only public information, an unbounded attacker can forge by searching for whatever passes the check. So there are no classical public keys.

The asymmetry that hard mathematics provided has to come from elsewhere. The session named four sources: **entropy** (random bits the attacker was never correlated with), **physical law**, **physical limits**, and **independent people** (corrupting many unrelated parties at once is hard, and it is not a mathematical problem). A secret stops being a number that is hard to find and becomes something not determined by anything the attacker has seen.

The mechanism proposed has three layers:

- **Links.** Every relationship holds a reservoir of shared true-random bits, created once in person or by courier. Each message spends some pad for secrecy (a one-time pad) and a one-time authentication tag (Wegman–Carter) for integrity. Pad pages are single-use, so a cloned pad that is used collides with the real one: active impersonation becomes detectable, passive reading does not.
- **Quorums.** A set of independent witnesses does jointly what mathematics did alone: with pairwise links and fewer than a third corrupt, they can reach agreement without signatures or hashes, hold commitments (verifiable secret sharing) and compute on data none of them sees (honest-majority multi-party computation).
- **Anchors.** Physics-based tools (quantum key distribution, quantum tokens, light-speed timing) cover what a quorum cannot. See section 3 for why the design later took them out of the load-bearing path.

Applied to the three needs:

- **Identity.** "To someone you hold a link with, you answer a fresh challenge with a one-time tag." To a stranger, several of your witnesses vouch for you over their own links. The root is an in-person enrollment; recovery is re-enrollment.
- **Signing.** A signature becomes a **witnessed act**: the signer sends "I assent to document D" to each of n witnesses over its links, each witness records it and "issues a receipt to the counterparty". Forging needs t colluding witnesses; repudiating needs the signer to corrupt n − t + 1. This is what notaries were for: law needs attributable evidence of intent, not hardness.
- **Ownership.** An entry in a registry run by a quorum of named operators (the land-title model, not the bearer-key model), with transfers authenticated over links and ordered by agreement that needs no signatures.

Zero-knowledge proofs as deployed do not survive (their soundness rests on pairings or collision-resistant hashes, and Fiat–Shamir fails when the hash can be searched), but the idea does: multi-prover zero knowledge, the unconditionally sound cores of proof systems, and evaluating the same arithmetic circuit as multi-party computation in a quorum.

**What is given up:** trust between strangers with nobody in the middle, keypair identities, proof of work, self-custody, and proofs anyone can check offline. Entropy becomes a consumable that is topped up.

## 3. Taking physics out of the load-bearing path

The session then asked what happens if physics, too, were "solved" the way mathematics was assumed to be. The answer changed what the design leans on, not its core:

- **Solving computation**, including simulating quantum systems on ordinary hardware, breaks nothing: the design already assumes unlimited computation.
- **Solving engineering** (fabrication, sensing, storage) breaks unclonable objects and bounded-storage schemes. Remove both, and split pads across devices and couriers.
- **Overturning the laws** (cloning, faster-than-light signalling) breaks quantum key distribution, quantum tokens and light-speed location proofs. Demote them to optional hedges, never the only protection.

Physics cannot be solved the way a mathematical question can, because a secret is a fact about the state of the world, not a consequence of the laws. The floor is two conditions: there are events the attacker did not observe, and an object can be kept out of the attacker's reach and handed to someone. If those fail, no mechanism gives privacy.

The version with no physics bets: XOR several independent randomness sources (the result is as unpredictable as the best one); distribute in person or by courier only, with the pad secret-shared across couriers; split custody across devices; keep the quorums; and combine any physical tool with the others, never substitute it. **Every single thing one would have to trust becomes one share of a threshold.** The cost: no remote top-ups, no bearer assets, no proof of location, and narrower offline signing.

The slice uses no physics-based tool.

## 4. What to build first: the vertical slice

The session's action item was to build one working vertical slice: two people and five witnesses enroll, authenticate, sign a document, verify it and resolve a dispute, with "no computational assumption anywhere in the path". Its parts:

1. **An assumptions ledger and threat model**, tagging every component with what it rests on (a theorem, a threshold of people, or physical custody), and a CI rule that bans hashes, pseudo-random generators and public-key calls from the core path.
2. **A link library**: pad format, a separate pad half per direction, counters, one-time-pad encryption, one-time authentication, clone and replay detection. The session said libsodium's one-time Poly1305 "already ships" as a Wegman–Carter authenticator with a tag of "a couple of hundred bits"; the specs kept the primitive but implemented it in TypeScript, with a stated bound (D-LNK-01).
3. **A provisioning tool** that XORs independent entropy sources and writes two copies for hand delivery. Operating-system generators are a short seed stretched by computation, so real pads need a hardware noise source; the first version uses a pluggable source with a clearly labelled placeholder.
4. **A witness node and flows**: "five witnesses, three to confirm". Witnesses see the document in this version, as an e-signature provider does today.

How the session said it would know the slice works: signing, verification and dispute all succeed "with one witness lying and one offline"; "a cloned pad is flagged" on first use; the CI rule passes with zero computational primitives in the core; and every security claim in the ledger has a stated numeric bound.

**Why this first** (the session's reasons):

- Everything else (quorum protocols, introductions between strangers, registries) runs on authenticated links.
- It is useful now: it protects against record-now-decrypt-later, under the assumptions the ledger states.
- The gap looked real. A brief search in the session found student projects, among them a university course project on one-time-pad chat, and one self-published design from 2025, but no maintained library or pad-management standard. That search was brief and is not a survey of prior work.
- Operations are the hard part. One-time-pad systems have historically failed on pad reuse and synchronisation, not on theory.

**What comes after, in order:** introductions between strangers through several relays; hiding documents from witnesses with verifiable secret sharing; circuits evaluated by a quorum; an ownership registry with signature-free agreement. Not to be built: quantum key distribution integration, quantum tokens, a new multi-party computation framework, or a blockchain.

The session assumed a TypeScript reference implementation, with "a hardened core later"; demo witnesses that are not independent; and openness of the spec. The last was later decided the other way for the development repository (D-SLC-01) and then, for this edition, by D-SLC-18.

## 5. What a physical pad is

A pad is the random bits, not the object that carries them. Something counts as a pad when the bits are truly random (physical noise, not a stretched seed), exist in exactly two copies (each byte used once, then marked consumed), and were never observable in transit.

Signing or logging in costs about 32 bytes per message; secrecy costs one pad byte per message byte. Carriers discussed:

| Carrier | Holds roughly | Suits |
|---|---|---|
| Printed sheet of QR codes in a sealed envelope | About 90 signatures per code, about 1,000 per page | Signing and login only |
| Chip card or key-fob token | Thousands to tens of thousands of signatures | Enrollment at a bank or notary |
| Pair of microSD cards or USB sticks | At 1 TB, decades of messages, documents and voice | Full secrecy |
| Cable between two phones | Tens of gigabytes in minutes | Two people meeting, with no third object |
| Three drives sent by three couriers | As above | Remote parties: the pad is the XOR of all three, so each drive alone is noise |

Historical versions: agents' booklets of random digits, the one-time tape of the Moscow–Washington hotline, banks' paper TAN sheets. Things that look like pads and are not: files from an ordinary random-number function (a stretched seed under the premise), shared books or media (not random), anything backed up to the cloud (a third copy), anything that crossed a network.

At the exchange, both sides contribute randomness and the pad is the XOR of the two, so neither has to trust the other's generator. Erasure depends on the carrier: paper burns and chip cards can erase used pages, while SD cards and SSDs silently keep old data (ledger A-05). The slice starts with the pair of sticks, modelled as directories.

**Why a YubiKey cannot itself be the pad.** It is the right shape and the wrong object: it holds too little general storage (enough for roughly 1,600 signatures) and cannot erase a page as it is used; its built-in functions are public-key signatures and one-time codes stretched from a short secret, which is the mathematics assumed away; and "unopened" vouches for the hardware, not the secret, since anything loaded at the factory is shared with the factory. What it gets right is worth keeping: the secret never leaves the device, every use is a deliberate touch, and the form factor is small and familiar. The target is a token like it with megabytes of pad and a use-once rule, which needs open firmware or a programmable smart card. None of this is needed for the slice.

## 6. How single use is sustainable

Single use applies to each 32-byte **slice** of the pad, not to the stick. A 1 MB stick holds about 31,000 slices; at 20 signatures a day that is about four years before a refill. Each message takes the next slice, computes a tag from the message and the slice, and sends the message, the tag and the slice number, never the slice. The receiver takes the same slice from its copy, recomputes the tag and accepts if it matches; both sides mark the slice used and move their counters on. Signing is nearly free; hiding content is what spends pad (about 10 MB per hour of voice and 450 MB per hour of video, each way). A person holds a handful of pads, with witnesses and relays, not one per contact. The [lifecycle page](../artifacts/one-time-pad-lifecycle.html) shows this with a clickable strip and the cost tables.

## 7. Scale, custody and trust

- **Where pads live.** About ten pads, not one per person. Each pad is divided once into ranges, one per device, so nothing is copied or synchronised; a token holds the main reserve, and a backup token holds its own range, never a copy. (Device ranges and tokens are not built in the slice.)
- **What manages them.** A pad manager: one small program that is the only code touching pad bytes. It picks the next slice, computes the tag, erases and tracks counters; applications ask it for a result and never see the pad. The slice builds exactly this.
- **How it stays safe.** Devices are not made unhackable; the damage is limited and made visible. A compromised device reaches only its own allowance, and anything it spends moves a counter both sides see. Two gaps remain: a silently copied allowance can read what that allowance later decrypts, and malware can ask a plugged-in token to sign.
- **Collusion against a stranger.** Vouching counts only from witnesses the relying party chose; ownership is asked of the asset's registry directly, through the buyer's own relays; the registry confirms with the recorded owner and performs the swap itself. The limit is the threshold: if enough of the witnesses the buyer trusts are corrupted, the buyer loses. Each side trusts only its own chosen set, so a trade needs overlap, and early on some trades are not possible. Scale comes from hubs: a few dozen widely trusted witness and relay operators, as with federated agreement models.
- **Who the witnesses are.** Institutions for anything a stranger must rely on (they must be online, keep records for decades and carry liability), and friends for private links and recovery. Exchanging pads physically with institutions resembles what banks and carriers already do when they post cards and PINs or hand out SIM cards.
- **Registries.** A registry is a set of named operators who each keep the full ledger for one kind of asset. An account is defined by the pads its holder shares with each operator; owning something means being able to answer correctly on those pads. A change needs four of five operators, because with three a single dishonest operator could tell two halves of the group different stories ("a registry needs 4 of 5"). The limit is collusion: three of five can allow a double sale, four can rewrite ownership.

The [scale page](../artifacts/pads-at-scale.html) has the diagrams. None of section 7 is built except the pad manager; the README's "What it does not claim" and the ledger say what the slice leaves out.

## 8. From the session to the specs

The session ended with the build steps: a spec and assumptions ledger reviewed before any code; the link library, with the rule that the counter is saved before a slice is used, so a crash can waste a slice but never reuse one; the pad manager and provisioning tool; the witness node, five copies run locally; failure drills (a witness lies, a witness is offline, a cloned pad is used, a message is replayed, a crash mid-send); review and security audit; and a final publishing step. The stack was TypeScript on Node, with the witness core written so that it could move to another runtime; entropy was a labelled placeholder at first; and the five demo witnesses were local processes, which is not independence (ledger A-06).

Where the specs depart from what the session said, the departure is recorded with its reason in `slice-plan.md`, "Departures from the design session": among them the two witness thresholds (3 to confirm, 2 to uphold) in place of one, replay refusal and clone detection in place of "a slice number that comes up twice", receipts fetched by the counterparty, Poly1305 implemented in the core instead of taken from libsodium, and no reserve of last slices.

## Sources the session cited

- Dodis, Quach, Wichs. Authentication in the Bounded Storage Model. IACR ePrint 2022/690. <https://eprint.iacr.org/2022/690>
- Alikhani et al. Experimental relativistic zero-knowledge proofs. arXiv:2012.10452. <https://arxiv.org/abs/2012.10452>
- Kent et al. Practical quantum tokens without quantum memories. npj Quantum Information, 2022. <https://doi.org/10.1038/s41534-022-00524-4>
- Jiang, Kent, Pitalúa-García et al. Experimental quantum S-tokens. arXiv:2408.13063. <https://arxiv.org/abs/2408.13063>
- Kiktenko et al. Quantum-secured blockchain. arXiv:1705.09258. <https://arxiv.org/abs/1705.09258>
- Chaum, Roijakkers. Unconditionally secure digital signatures. CRYPTO 1990.
- Gottesman, Chuang. Quantum digital signatures. 2001.
- Ben-Or, Goldwasser, Kilian, Wigderson. Multi-prover interactive proofs: how to remove intractability assumptions. STOC 1988.
- libsodium documentation, one-time authentication. <https://doc.libsodium.org/advanced/poly1305>
