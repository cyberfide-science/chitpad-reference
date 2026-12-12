#!/usr/bin/env node
// chitpad-padmgr: command line of the pad manager (REQ-PAD-04).
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isFetchBlockedPort } from '@chitpad/local';
import { CapabilityError } from './capability.ts';
import { DataDirLockedError, PadManager } from './server.ts';

export const HELP = `chitpad-padmgr: the pad manager. The only program that opens pad files after provisioning.

Usage:
  chitpad-padmgr --party <id> --data-dir <dir> --port <n>

Options:
  --party <id>      This manager's party id (letters, digits and dashes, starting with a letter).
  --data-dir <dir>  Directory for padmgr.lock, links.json, capability.pad and endpoint.json. One manager per data
                    directory. It needs a capability pad written by "chitpad-provision --capability".
  --port <n>        Port to listen on. 0 picks a free port.
  --help            Print this text.

The manager listens on the loopback interface (127.0.0.1) only; no option changes that. When ready it prints
one JSON line to stdout that names the port and the party.
Exit codes: 0 stopped by signal, 2 bad usage, 3 another manager holds the data directory,
4 no usable capability pad (missing, damaged, rolled back, or no start left).

Erasure caveat: a used pad slice is overwritten in place with zeros. On flash media (USB sticks, SD cards, SSDs)
and on copy-on-write or journaled file systems an in-place overwrite does not reliably destroy the old bytes.
On such media a used slice counts as erased only when the medium is physically destroyed.
`;

const PARTY_ID = /^[a-z][a-z0-9-]{0,19}$/;

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Parses the command line. Returns an exit code to stop with, or the options to run with. */
function parse(argv: string[], io: CliIo): number | { party: string; dataDir: string; port: number } {
  let values;
  try {
    values = parseArgs({
      args: argv,
      options: {
        party: { type: 'string' },
        'data-dir': { type: 'string' },
        port: { type: 'string' },
        help: { type: 'boolean' },
      },
      strict: true,
    }).values;
  } catch (e) {
    io.err(`chitpad-padmgr: ${e instanceof Error ? e.message : 'bad arguments'}\n`);
    return 2;
  }
  if (values.help === true) {
    io.out(HELP);
    return 0;
  }
  const { party, port } = values;
  const dataDir = values['data-dir'];
  if (party === undefined || !PARTY_ID.test(party)) {
    io.err('chitpad-padmgr: --party is required and must match ^[a-z][a-z0-9-]{0,19}$\n');
    return 2;
  }
  if (dataDir === undefined || dataDir === '') {
    io.err('chitpad-padmgr: --data-dir is required\n');
    return 2;
  }
  if (port === undefined || !/^[0-9]{1,5}$/.test(port) || Number(port) > 65535) {
    io.err('chitpad-padmgr: --port is required and must be an integer 0 to 65535\n');
    return 2;
  }
  // A manager on a port that fetch refuses would be unreachable by every caller (D-SLC-08): refused before anything is bound.
  if (isFetchBlockedPort(Number(port))) {
    io.err(`chitpad-padmgr: --port ${port} is a port that fetch refuses to connect to; choose another, or 0
`);
    return 2;
  }
  return { party, dataDir, port: Number(port) };
}

/**
 * Runs the manager until `stop` is aborted. Resolves with the exit code.
 * Tests call this directly; the bin calls it with process signals.
 */
export async function run(argv: string[], io: CliIo, stop: AbortSignal): Promise<number> {
  const opts = parse(argv, io);
  if (typeof opts === 'number') return opts;
  let mgr: PadManager;
  try {
    mgr = await PadManager.start({ ...opts, log: (line) => io.err(`${line}\n`) });
  } catch (e) {
    if (e instanceof CapabilityError) {
      io.err(`chitpad-padmgr: ${e.message}\n`);
      return 4;
    }
    if (e instanceof DataDirLockedError) {
      io.err(`chitpad-padmgr: ${e.message}\n`);
      return 3;
    }
    io.err(`chitpad-padmgr: ${e instanceof Error ? e.message : 'failed to start'}\n`);
    return 1;
  }
  io.out(`${JSON.stringify({ listening: { host: '127.0.0.1', port: mgr.port }, party: opts.party })}\n`);
  await new Promise<void>((done) => {
    if (stop.aborted) done();
    else stop.addEventListener('abort', () => done(), { once: true });
  });
  await mgr.close();
  return 0;
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  const io: CliIo = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
  run(process.argv.slice(2), io, stop.signal).then((code) => {
    process.exitCode = code;
  });
}
