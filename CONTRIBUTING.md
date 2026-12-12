# Contributing

Chitpad is a research reference published for evaluation (see the status box in the [README](README.md)). The most useful contributions are attacks on its claims, tests that show a claim does not hold, and corrections to the specs. **A security finding goes through [`SECURITY.md`](SECURITY.md), not a public issue or pull request.**

## What you need

- Node.js 24 or later (the project was developed on Node 26), npm and git.
- Network access to the npm registry: `npm test` includes a gate test that clones the repository into a temporary directory and installs it again there.

## The gate

Four scripts at the repository root are the gate. Run them in this order, after a clean install; all four must exit 0 before a change is reviewed:

```bash
npm ci --ignore-scripts
npm run build
npm run typecheck
npm run lint        # ESLint, then the core-path checker (npm run lint:core)
npm test
```

On Windows, `npm test` skips 12 tests, each for one of two allowed reasons (the test can assert only on POSIX file modes, or the platform refused to create a symbolic link); on POSIX it skips none. Any other skip fails the gate test. The Windows full suite is not reliable under load (README section 8); a run on POSIX is the authoritative one. A failing test is reported with its output and investigated, never re-run until it passes.

After `npm test`, `git status --porcelain` must print nothing: tests write nothing into the repository.

CI runs the same steps on every pull request into `main` (`.github/workflows/gate.yml`): on Linux with Node 26 and Node 24, which the repository's ruleset is to require (until it requires them, no job is required), and on Windows with Node 26, which runs but is never required. For pull requests from forks, a guard job (`.github/workflows/guard.yml`) refuses changes to the files listed under "Files only the maintainer changes", and refuses any pull request that changes more than 3000 files, because GitHub cannot list them all for the check. Until it has been confirmed in this repository that a same-named job in a pull request's own workflow cannot stand in for the guard, the maintainers read the guard's run itself before merging a pull request from a fork.

## The core-path rule

Every file matching `packages/*/src/**/*.ts` is on the core path. Core code may not use a cryptographic hash, a pseudo-random generator, a public-key operation, or any other computational primitive, and it has no third-party runtime dependency. `npm run lint:core` (`tools/check-core.mjs`) refuses banned imports, globals and members, package entry points outside the core, and any file not mapped to a ledger row in `core-manifest.json`; the run-time trap (`tools/trap-primitives.mjs`) checks the slice test as it runs. What these checks cannot see is listed in ledger residual R-12. The one pinned exception is the labelled placeholder entropy source (ledger L-09).

## Claims first

A change to what the project claims, or to a bound, is a change to the ledger (`docs/specs/assumptions-ledger.md`) before it is a change to the code: propose the ledger row, then the code and the test that show it. A change to behaviour starts with the requirement (`REQ-...`) in its spec, with its Gherkin scenario and a traceability row naming the test.

## Files only the maintainer changes

Pull requests from forks may not change the files that define the gate and the claims:

- anything under `.github/` and `tools/`;
- `core-manifest.json`, every `package.json`, `package-lock.json`, `.npmrc`, `.gitattributes`, `.gitignore`, `eslint.config.js`, `tsconfig.json` and every `tsconfig.build.json`;
- `tests/e2e/gate.test.ts` and everything under `tests/support/`;
- `docs/specs/assumptions-ledger.md`.

If your change needs one of them, open an issue that says what and why.

A pull request from a fork that changes more than 3000 files is refused as a whole, whatever the files are: GitHub lists at most 3000 changed files of a pull request, so beyond that it cannot be checked that none of the files above is among them. Split such a change into smaller pull requests.

## Dependencies

Zero runtime dependencies is a rule (REQ-LED-03), not a preference. Development dependencies are few and pinned by the committed lockfile. A pull request that changes `package-lock.json` must say why, and the change is read line by line.

## Tests

- Tests use Node's built-in runner (`node --test`) and `node:assert`; there is no test framework dependency. Unit tests are `packages/<pkg>/test/*.test.ts`; multi-process tests are under `tests/e2e/`; the failure drills are under `tests/drills/`, one file per `REQ-DRL`.
- A test that can assert only on POSIX is declared skipped elsewhere, with one of the allowed reasons; it never returns early as passed.
- Tests put their data in temporary directories under the operating system's temp folder, use ports the operating system chooses, and remove what they created.
- A new test that guards a claim should fail against a deliberately broken copy of the code (a mutant); say which mutant it kills.

## Licence of contributions

Contributions are accepted under the licence of the files they change: Apache License 2.0 for code, CC BY 4.0 for documentation, as [`LICENSE-DOCS.md`](LICENSE-DOCS.md) sets out. By opening a pull request you agree that your contribution is licensed that way (for code, as section 5 of the Apache License 2.0 provides).

## Conduct

Participation is governed by the [code of conduct](CODE_OF_CONDUCT.md).
