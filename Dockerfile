# Build file for an offline security audit of this repository.
# Build (network needed):   docker build -t chitpad-reference .
# Run (no network needed):  docker run --rm --network none chitpad-reference npm test
#
# Base image: node:26 (Node 26.14.0), pinned by digest. CI (.github/workflows/gate.yml) runs
# Node 26.15.0 and 24.24.0; the project requires Node >= 24 (package.json "engines").
FROM node@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a

# The source tree, owned by the unprivileged `node` user (uid 1000). The .git directory is part of
# the build context on purpose: tests/e2e/gate.test.ts lists files with `git ls-files`.
USER node
WORKDIR /src
COPY --chown=node:node . .

# Make the container's npm offline-only, so nothing after this build reaches the network. `npm ci`
# below fills the npm cache (~/.npm), which tests/e2e/gate.test.ts needs: it runs `npm ci` again in
# a fresh copy of the tree. The setting is written after the install, which needs the network.
# Same steps as the gate (CONTRIBUTING.md): install without lifecycle scripts, then build.
RUN npm ci --ignore-scripts \
 && npm run build \
 && echo "offline=true" >> /home/node/.npmrc

CMD ["bash"]
