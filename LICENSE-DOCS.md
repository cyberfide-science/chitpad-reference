# Licensing: which files are under which licence

This repository uses two licences: one for the code and one for the documentation. Both are granted by the copyright holder:

Copyright (c) 2026 Cyberfide

## Documentation: CC BY 4.0

These files are licensed under the [Creative Commons Attribution 4.0 International licence](https://creativecommons.org/licenses/by/4.0/) ([legal code](https://creativecommons.org/licenses/by/4.0/legalcode)):

- every file under `docs/` (the specs, the ledger, the design rationale, the two explainer pages in `docs/artifacts/`, the diagrams and their sources in `docs/architecture/`, and the verification record in `docs/verification/`);
- `README.md`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` and this file.

To attribute, name the work, the copyright holder, the source and the licence, and say whether you changed it, for example: "chitpad, Copyright (c) 2026 Cyberfide, <https://github.com/cyberfide-science/chitpad-reference>, licensed under CC BY 4.0 (<https://creativecommons.org/licenses/by/4.0/>)".

Code that appears inside these documents (commands, code blocks, and the script text in `docs/verification/posix-run.log`) may also be used under the Apache License 2.0, as if it were in a code file.

## Code: Apache License 2.0

Every other file in the repository is licensed under the [Apache License, Version 2.0](LICENSE). The copyright notice for the code is in [`NOTICE`](NOTICE), which section 4(d) of the licence asks redistributors to keep. That includes everything under `packages/`, `tools/` and `tests/`, and the files that build and check them (`package.json` files, `package-lock.json`, `tsconfig.json`, `eslint.config.js`, `core-manifest.json`, `.gitignore`, `.gitattributes`) and anything under `.github/`.

## What neither licence covers

- The text of `LICENSE` itself is the Apache License 2.0 as published by the Apache Software Foundation, unedited.
- The method. The licences cover this text and code. The specs describe the method, and anyone may reimplement it from them.
- Dependencies. The development dependencies named in `package-lock.json` are not part of this repository; each comes under its own licence when installed.
- Nothing here is legal advice.
