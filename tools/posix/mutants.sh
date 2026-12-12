#!/bin/bash
# The POSIX-only mutants. Each is made in a scratch copy of the clone; the clone itself is never touched.
# usage: mutants.sh <input dir>   (the directory that holds mutate.mjs; run after run.sh has made /home/node/work)
IN=${1:?usage: mutants.sh <input dir>}
# m <name> <file> <text replaced> <replacement> <test files>
m() {
  local name=$1 file=$2 old=$3 new=$4 tests=$5
  echo "=== MUTANT $name"
  echo "+ cp -a /home/node/work /home/node/mut-$name"
  cp -a /home/node/work "/home/node/mut-$name"
  echo "+ node $IN/mutate.mjs /home/node/mut-$name/$file '<old>' '<new>'   (must report matches=1)"
  node "$IN/mutate.mjs" "/home/node/mut-$name/$file" "$old" "$new"
  local rc=$?
  if [ $rc -ne 0 ]; then echo "MUTANT $name NOT APPLIED, exit $rc"; return; fi
  echo "+ cd /home/node/mut-$name && node --test --test-timeout=40000 $tests"
  local start=$(date +%s)
  ( cd "/home/node/mut-$name" && node --test --test-timeout=40000 $tests > "/home/node/mut-$name.out" 2>&1 )
  local code=$?
  echo "exit=$code seconds=$(( $(date +%s) - start ))"
  grep -E '^\s*✖' "/home/node/mut-$name.out" | grep -v 'failing tests' | sed 's/^\s*/  FAILED: /' | sort -u
  grep -E '^ℹ (tests|pass|fail|cancelled|skipped) ' "/home/node/mut-$name.out" | tr '\n' ' '; echo
}
EP=packages/local/test/endpoint.test.ts
CAP=packages/padmgr/test/capability.test.ts
WIT=packages/witness/test/node.test.ts
CLI=packages/client/test/cli.test.ts
m endpoint-file-mode packages/local/src/endpoint.ts '(statSync(file).mode & 0o077) !== 0 ||' '(true ? false : (statSync(file).mode & 0o077) !== 0) ||' "$EP"
m endpoint-dir-mode packages/local/src/endpoint.ts '|| !isDirectoryPrivate(dataDir))) return null;' '|| (true ? false : !isDirectoryPrivate(dataDir)))) return null;' "$EP"
m isDirectoryPrivate packages/local/src/endpoint.ts 'return (statSync(dir).mode & 0o022) === 0;' 'return true ? true : (statSync(dir).mode & 0o022) === 0;' "$EP $CAP $WIT $CLI"
m capability-file-modes packages/padmgr/src/capability.ts 'if ((statSync(join(dataDir, name)).mode & 0o077) !== 0) throw' 'if (true ? false : (statSync(join(dataDir, name)).mode & 0o077) !== 0) throw' "$CAP"
m padmgr-data-dir packages/padmgr/src/capability.ts 'if (!isDirectoryPrivate(dataDir)) throw new CapabilityError' 'if (true ? false : !isDirectoryPrivate(dataDir)) throw new CapabilityError' "$CAP"
m witness-data-dir packages/witness/src/node/cli.ts 'if (existsSync(dataDir) && !isDirectoryPrivate(dataDir)) return usageError' 'if (true ? false : existsSync(dataDir) && !isDirectoryPrivate(dataDir)) return usageError' "$WIT"
m client-data-dir packages/client/src/cli.ts 'if (existsSync(dataDir) && !isDirectoryPrivate(dataDir)) throw new UsageError' 'if (true ? false : existsSync(dataDir) && !isDirectoryPrivate(dataDir)) throw new UsageError' "$CLI"
m pad-file-modes packages/padmgr/src/fs-storage.ts "if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {" "if (true ? false : process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) {" "$CAP"
echo "=== end of mutants"
