#!/bin/bash
# The five commands of the gate, in a clone made inside the container from the bundle in the input directory (mounted read-only).
# usage: run.sh <commit> <input dir>
#   <commit>     the commit under test (full SHA), checked out detached in the clone.
#   <input dir>  holds chitpad.bundle (a git bundle that contains the commit), plus mutants.sh and mutate.mjs.
# The image is named by digest, never by tag; for example:
#   docker run --rm -u node -v <host input dir>:/in:ro \
#     node@sha256:7cac8c49096be811e6fd4b965ace0998580f863837b09ad882cc236c461ac48a \
#     bash -c '/in/run.sh <commit> /in; /in/mutants.sh /in'
# Nothing here pushes or touches a remote: the only repository read is the local bundle.
SHA=${1:?usage: run.sh <commit> <input dir>}
IN=${2:?usage: run.sh <commit> <input dir>}
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || { echo "run.sh: <commit> must be a full 40-hex SHA, got: $SHA" >&2; exit 2; }
set -x
cd /home/node
git clone --quiet "$IN/chitpad.bundle" work 2>&1 | grep -v '^hint:'
cd work
git checkout --quiet --detach "$SHA" --
git log -1 --format='commit %H'
git status --short
date -u '+run date (UTC, in container): %Y-%m-%dT%H:%M:%SZ'
node -v
npm -v
id
umask
echo '--- stat -f of work dir'
stat -f /home/node/work
df -T /home/node/work
uname -a
set +x
for step in "npm ci" "npm run build" "npm run typecheck" "npm run lint" "npm run test"; do
  echo "=== $step"
  $step 2>&1
  echo "EXIT[$step]=$?"
done
