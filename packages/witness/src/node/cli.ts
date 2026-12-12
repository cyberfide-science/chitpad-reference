// chitpad-witness: serve and enroll (REQ-WIT-03, REQ-WIT-04, REQ-WIT-11).
// Exit codes: 0 ok, 1 failed, 2 usage or configuration error, 3 another process holds the data directory's lock.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isParty } from '@chitpad/link';
import { acquireLock, isDirectoryPrivate, isFetchBlockedPort, LockedError } from '@chitpad/local';
import type { Lock } from '@chitpad/local';
import { FileEnrollment, FileRecordStore } from './files.ts';
import { HttpPadPort } from './http-pad.ts';
import { createWitnessServer, HOST, listen } from './server.ts';

export const USAGE = `chitpad-witness: a witness node (loopback only)

Usage:
  chitpad-witness serve  --id <id> --data-dir <dir> --port <n> --padmgr-dir <dir>
  chitpad-witness enroll --data-dir <dir> --padmgr-dir <dir> --pad-dir <dir>
  chitpad-witness --help

serve   Serves GET /health and POST /v1/frames on ${HOST}. Prints one JSON ready line on stdout.
        Takes witness.lock in the data directory; exit code 3 if another process holds it.
enroll  Registers a pad directory with this witness's pad manager and adds the person on its other end
        to the enrollment table. A later epoch for the same person replaces the earlier one.
        Takes enroll.lock in the data directory; exit code 3 if another process holds it.

--padmgr-dir is the data directory of this witness's own pad manager. The witness reads endpoint.json there
for every request, so the pad manager may be restarted without restarting the witness.

Pads are held by the pad manager only. A used slice counts as erased only if the medium is
physically destroyed: in-place overwriting does not reliably destroy data on flash media (USB sticks,
SD cards, SSDs) or on copy-on-write and journaled file systems.
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

const consoleIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

function usageError(io: Io, message: string): number {
  io.err(`chitpad-witness: ${message}\n${USAGE}`);
  return 2;
}

/** Takes `<dataDir>/<name>` (REQ-WIT-11). Returns null, after saying so on stderr, when another process holds it. */
function takeLock(dataDir: string, name: string, io: Io): Lock | null {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    return acquireLock(join(dataDir, name), process.pid, (stale) =>
      io.err(`chitpad-witness: taking over stale lock ${name} (process ${stale} is not running)\n`),
    );
  } catch (error) {
    if (!(error instanceof LockedError)) throw error;
    const why = error.osCode !== null ? `busy (${error.osCode})` : `held${error.pid === 0 ? '' : ` by process ${error.pid}`}`;
    io.err(`chitpad-witness: ${name} is ${why}\n`);
    return null;
  }
}

/** Runs one command. `serve` returns only on a usage error; otherwise it keeps the process alive. */
export async function run(argv: string[], io: Io = consoleIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h') {
    io.out(USAGE);
    return command === undefined ? 2 : 0;
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: rest,
      options: {
        id: { type: 'string' },
        'data-dir': { type: 'string' },
        port: { type: 'string' },
        'padmgr-dir': { type: 'string' },
        'pad-dir': { type: 'string' },
        help: { type: 'boolean' },
      },
      strict: true,
    }).values;
  } catch (error) {
    return usageError(io, error instanceof Error ? error.message : String(error));
  }
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  const dataDir = values['data-dir'];
  const padmgrArg = values['padmgr-dir'];
  if (typeof dataDir !== 'string' || typeof padmgrArg !== 'string') return usageError(io, '--data-dir and --padmgr-dir are required');
  // Resolved once, at start: the setting must not change meaning if the working directory does (D-SLC-07).
  const padmgrDir = resolve(padmgrArg);
  // Records and the enrollment table are as sensitive as a capability: refuse a directory others can write (POSIX).
  if (existsSync(dataDir) && !isDirectoryPrivate(dataDir)) return usageError(io, '--data-dir is writable by group or others');

  if (command === 'enroll') {
    const padDir = values['pad-dir'];
    if (typeof padDir !== 'string') return usageError(io, '--pad-dir is required');
    const lock = takeLock(dataDir, 'enroll.lock', io);
    if (lock === null) return 3;
    try {
      const registered = await new HttpPadPort(padmgrDir).register(padDir);
      if (!registered.ok) {
        io.err(`chitpad-witness: the pad manager refused the pad: ${registered.code}\n`);
        return 1;
      }
      if (new FileEnrollment(dataDir).enroll(registered.peer, registered.linkId) === 'OLDER_EPOCH') {
        io.err(`chitpad-witness: OLDER_EPOCH: ${registered.peer} is enrolled on a later epoch than ${registered.linkId}\n`);
        return 1;
      }
      io.out(`${JSON.stringify({ enrolled: registered.peer, link_id: registered.linkId })}\n`);
      return 0;
    } finally {
      lock.release();
    }
  }

  if (command === 'serve') {
    const id = values.id;
    const port = Number(values.port);
    if (typeof id !== 'string' || !isParty(id)) return usageError(io, '--id must be a party id');
    if (!Number.isInteger(port) || port < 0 || port > 65535) return usageError(io, '--port must be an integer from 0 to 65535');
    // A node on a port that fetch refuses would be unreachable by every caller (D-SLC-08): refused before anything is taken.
    if (isFetchBlockedPort(port)) return usageError(io, `--port ${port} is a port that fetch refuses to connect to; choose another, or 0`);
    const lock = takeLock(dataDir, 'witness.lock', io);
    if (lock === null) return 3;
    const server = createWitnessServer(
      {
        witness: id,
        pad: new HttpPadPort(padmgrDir),
        records: new FileRecordStore(join(dataDir, 'records')),
        enrollment: new FileEnrollment(dataDir),
        now: () => new Date().toISOString(),
        log: (line) => io.out(`${line}\n`),
      },
      { lock },
    );
    try {
      const bound = await listen(server, port);
      io.out(`${JSON.stringify({ listening: { host: HOST, port: bound }, party: id })}\n`);
    } catch (error) {
      lock.release();
      throw error;
    }
    return await new Promise<number>((resolve) => {
      server.on('close', () => {
        lock.release();
        resolve(0);
      });
    });
  }

  return usageError(io, `unknown command "${command}"`);
}
