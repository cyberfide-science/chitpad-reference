// chitpad: the person-side client (REQ-WIT-09). Every command prints exactly one JSON object on stdout; progress and
// warnings go to stderr. Exit codes: 0 positive result, 1 negative result, 2 usage or configuration error,
// 3 the data directory is in use by another command (REQ-WIT-11).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ENTROPY_CLASS_UNKNOWN_WARNING, MAX_DOC_BYTES, PLACEHOLDER_ENTROPY_WARNING } from '@chitpad/link';
import { acquireLock, isDirectoryPrivate, LockedError } from '@chitpad/local';
import { fetchTransport, HttpPadPort } from './pad-port.ts';
import { authAssert, authCheck, authOpen, dispute, enrollConfirm, sign, UsageError, verify } from './flows.ts';
import type { FlowContext, FlowResult } from './flows.ts';
import { ConfigError, FileState, isWitnessUrl, loadConfig, saveConfig } from './state.ts';

export const USAGE = `chitpad: sign and verify documents through five witnesses

Usage: chitpad <command> --data-dir <dir> [options]

Commands:
  status
  link add --pad-dir <dir> [--url <witness url>]
  enroll-confirm
  auth-open --prover <id>
  auth-assert --verifier <id> --session <s>
  auth-check --session <s>
  sign --counterparty <id> --doc <file>
  verify --signer <id> --act <id> [--doc <file>] [--out <file>]
  dispute --signer <id> --act <id> --doc <file>

<dir>/client.json holds the party, the pad manager's data directory (padmgr_dir) and the witnesses (id, url, link_id).
Each witness url is exactly http://127.0.0.1:<port>.
Each command prints one JSON object on stdout. Exit 0: positive result. Exit 1: negative result. Exit 2: usage or
configuration error. Exit 3: another chitpad command holds <dir>/client.lock (stdout is {"error":"CLIENT_BUSY"}).
Pads are held by the pad manager only. A used slice counts as erased only if the medium is physically destroyed:
in-place overwriting does not reliably destroy data on flash media or on copy-on-write and journaled file systems.
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

const consoleIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

function readDocument(path: string | undefined, name: string): Uint8Array {
  if (path === undefined) throw new UsageError(`${name} is required`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(path));
  } catch {
    throw new UsageError(`cannot read ${name} ${path}`);
  }
  if (bytes.length > MAX_DOC_BYTES) throw new UsageError(`${name} is over ${MAX_DOC_BYTES} bytes`);
  return bytes;
}

/** `--url` is the base URL of a witness node: exactly `http://127.0.0.1:<port>` (D-SLC-05). */
function checkWitnessUrl(value: string): void {
  if (!isWitnessUrl(value)) throw new UsageError('--url must be exactly http://127.0.0.1:<port>, on a port that fetch does not refuse');
}

/** The epoch is the integer after the last `.` of a link id (`<a>.<b>.<epoch>`). */
function epochOf(linkId: string): number {
  return Number(linkId.slice(linkId.lastIndexOf('.') + 1));
}

function need(value: string | undefined, name: string): string {
  if (value === undefined) throw new UsageError(`${name} is required`);
  return value;
}

export async function run(argv: string[], io: Io = consoleIo): Promise<number> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    io.out(USAGE);
    return argv.length === 0 ? 2 : 0;
  }
  try {
    return await dispatch(argv, io);
  } catch (error) {
    if (error instanceof UsageError || error instanceof ConfigError) {
      io.err(`chitpad: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

async function dispatch(argv: string[], io: Io): Promise<number> {
  let command = argv[0] as string;
  let rest = argv.slice(1);
  if (command === 'link') {
    if (rest[0] !== 'add') throw new UsageError('expected "link add"');
    command = 'link add';
    rest = rest.slice(1);
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: rest,
      options: {
        'data-dir': { type: 'string' },
        'pad-dir': { type: 'string' },
        url: { type: 'string' },
        prover: { type: 'string' },
        verifier: { type: 'string' },
        session: { type: 'string' },
        counterparty: { type: 'string' },
        signer: { type: 'string' },
        act: { type: 'string' },
        doc: { type: 'string' },
        out: { type: 'string' },
        help: { type: 'boolean' },
      },
      strict: true,
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  const str = (name: string): string | undefined => (typeof values[name] === 'string' ? (values[name] as string) : undefined);
  const dataDir = need(str('data-dir'), '--data-dir');
  const given = str('url');
  if (given !== undefined) checkWitnessUrl(given);

  // The client's state is as sensitive as a witness's: refuse a directory that others can write (POSIX, D-SLC-07).
  if (existsSync(dataDir) && !isDirectoryPrivate(dataDir)) throw new UsageError('--data-dir is writable by group or others');

  // One command at a time per data directory (REQ-WIT-11): taken before any state is read.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let lock;
  try {
    lock = acquireLock(join(dataDir, 'client.lock'), process.pid, (stale) =>
      io.err(`chitpad: taking over stale lock client.lock (process ${stale} is not running)
`),
    );
  } catch (error) {
    if (!(error instanceof LockedError)) throw error;
    io.out(`${JSON.stringify({ error: 'CLIENT_BUSY' })}
`);
    return 3;
  }
  try {
    return await execute(command, str, dataDir, io);
  } finally {
    lock.release();
  }
}

async function execute(command: string, str: (name: string) => string | undefined, dataDir: string, io: Io): Promise<number> {
  const config = loadConfig(dataDir);
  const padmgr = new HttpPadPort(config.padmgr_dir);

  const emit = (output: Record<string, unknown>, positive: boolean): number => {
    io.out(`${JSON.stringify(output)}\n`);
    return positive ? 0 : 1;
  };

  if (command === 'status') {
    const links = await padmgr.links();
    if (!links.ok) return emit({ party: config.party, error: links.code }, false);
    return emit({ party: config.party, links: links.links }, true);
  }

  if (command === 'link add') {
    const padDir = need(str('pad-dir'), '--pad-dir');
    const given = str('url');
    const registered = await padmgr.register(padDir);
    if (!registered.ok) return emit({ error: registered.code }, false);
    const link = registered.link;
    const known = config.witnesses.find((w) => w.id === link.peer);
    const url = given ?? known?.url;
    if (url === undefined) throw new UsageError(`witness ${link.peer} is not in client.json: pass --url`);
    // Replacement is by epoch only (REQ-WIT-04): higher replaces, the same link updates the URL, lower is refused.
    if (known !== undefined && epochOf(link.link_id) < epochOf(known.link_id)) return emit({ error: 'OLDER_EPOCH' }, false);
    config.witnesses = [...config.witnesses.filter((w) => w.id !== link.peer), { id: link.peer, url, link_id: link.link_id }];
    saveConfig(dataDir, config);
    return emit({ link_id: link.link_id, peer: link.peer }, true);
  }

  // Every other command exchanges frames. A placeholder label is announced once; a label that cannot be read is
  // announced once too, and the command carries on (REQ-PRV-02).
  const links = await padmgr.links();
  if (!links.ok) {
    io.err(`${ENTROPY_CLASS_UNKNOWN_WARNING}\n`);
  } else {
    const classes = config.witnesses.map((w) => {
      const entry = links.links.find((l) => l.link_id === w.link_id);
      return entry !== undefined && typeof entry.entropy_class === 'string' ? entry.entropy_class : null;
    });
    if (classes.includes(null)) io.err(`${ENTROPY_CLASS_UNKNOWN_WARNING}\n`);
    if (classes.includes('PLACEHOLDER_COMPUTATIONAL')) io.err(`${PLACEHOLDER_ENTROPY_WARNING}\n`);
  }
  const ctx: FlowContext = { config, deps: { pad: padmgr, transport: fetchTransport }, state: new FileState(dataDir) };

  let result: FlowResult;
  switch (command) {
    case 'enroll-confirm':
      result = await enrollConfirm(ctx);
      break;
    case 'auth-open':
      result = await authOpen(ctx, need(str('prover'), '--prover'));
      break;
    case 'auth-assert':
      result = await authAssert(ctx, need(str('verifier'), '--verifier'), need(str('session'), '--session'));
      break;
    case 'auth-check':
      result = await authCheck(ctx, need(str('session'), '--session'));
      break;
    case 'sign':
      result = await sign(ctx, need(str('counterparty'), '--counterparty'), readDocument(str('doc'), '--doc'));
      break;
    case 'verify': {
      const signer = need(str('signer'), '--signer');
      const claimed = str('doc') === undefined ? null : readDocument(str('doc'), '--doc');
      const verified = await verify(ctx, signer, need(str('act'), '--act'), claimed);
      const outPath = str('out');
      if (outPath !== undefined && verified.document !== null) writeFileSync(outPath, verified.document);
      result = verified;
      break;
    }
    case 'dispute':
      result = await dispute(ctx, need(str('signer'), '--signer'), need(str('act'), '--act'), readDocument(str('doc'), '--doc'));
      break;
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
  return emit(result.output, result.positive);
}
