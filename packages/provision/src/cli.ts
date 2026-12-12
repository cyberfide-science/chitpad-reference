#!/usr/bin/env node
// chitpad-provision: command line of the provisioning tool (REQ-PRV-01 to REQ-PRV-04).
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PLACEHOLDER_ENTROPY_WARNING } from '@chitpad/link';
import { provision, provisionCapability } from './provision.ts';
import type { CapabilityOptions, ProvisionOptions } from './provision.ts';
import { EXIT, padClass, parseSources, ProvisionError } from './sources/index.ts';

export const HELP = `chitpad-provision: create the two copies of a pad by XOR-ing independent entropy sources.

Usage:
  chitpad-provision --a <id> --b <id> --epoch <n> --slices <n> --out-a <dir> --out-b <dir>
                    --source <spec> [--source <spec> ...]
  chitpad-provision --capability --party <id> --starts <n> --out <pad manager data dir>
                    --source <spec> [--source <spec> ...]

Options:
  --a <id>, --b <id>  Party ids (^[a-z][a-z0-9-]{0,19}$). The link id is <a>.<b>.<epoch>.
  --epoch <n>         Integer 1 to 9999. A re-enrollment between the same two parties uses the next epoch.
  --slices <n>        Slices of 32 bytes per half, 1 to 4294967295. The demo uses 32768.
  --out-a <dir>       Output directory for party a's copy. Absent or empty.
  --out-b <dir>       Output directory for party b's copy. Absent or empty, and not the same as --out-a.
  --source <spec>     Entropy source; required, at least once, no default:
                        placeholder-os   the operating system generator. A stretched seed, not a pad. Demo use only. At most once.
                        file:<path>      bytes from a file or device you supply (a hardware generator's output, for example).
                                         Read from offset 0 and overwritten with zeros afterwards. The tool cannot verify that
                                         the file holds physical randomness; that label is your assertion.
  --capability        Write the capability pad of one pad manager instead of a link pad: capability.pad and
                      capability.json in --out, one copy, never overwritten. Cannot be combined with --a, --b,
                      --epoch, --slices, --out-a or --out-b.
  --party <id>        With --capability: the party id of the pad manager the pad is for.
  --starts <n>        With --capability: how many times the pad manager can start, 1 to 65536 (32 bytes each).
  --out <dir>         With --capability: the pad manager's data directory. Absent, or without a capability pad.
  --help              Print this text.

Exit codes: 0 done, 1 other failure, 2 bad usage, 3 a source could not deliver or was already used,
4 the two copies differ after writing, 5 unsafe output location.

Erasure caveat: overwriting a file with zeros, here and in the pad manager, does not reliably destroy the old bytes on
flash media (USB sticks, SD cards, SSDs) or on copy-on-write or journaled file systems. On such media a used slice or
source counts as erased only when the medium is physically destroyed.
`;

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

const toInt = (v: string | undefined): number => (v !== undefined && /^[0-9]{1,10}$/.test(v) ? Number(v) : Number.NaN);

interface CapabilityValues {
  a?: string | undefined;
  b?: string | undefined;
  epoch?: string | undefined;
  slices?: string | undefined;
  'out-a'?: string | undefined;
  'out-b'?: string | undefined;
  source?: string[] | undefined;
  party?: string | undefined;
  starts?: string | undefined;
  out?: string | undefined;
}

/** REQ-PRV-05: `--capability`. Throws ProvisionError; the caller maps it to an exit code. */
function runCapability(values: CapabilityValues, io: CliIo): number {
  for (const flag of ['a', 'b', 'epoch', 'slices', 'out-a', 'out-b'] as const) {
    if (values[flag] !== undefined) throw new ProvisionError(EXIT.USAGE, `--${flag} cannot be combined with --capability`);
  }
  if (values.party === undefined || values.starts === undefined || values.out === undefined) {
    throw new ProvisionError(EXIT.USAGE, '--capability needs --party, --starts and --out');
  }
  const sources = parseSources(values.source ?? []);
  const options: CapabilityOptions = { party: values.party, starts: toInt(values.starts), out: values.out, sources };
  const cls = padClass(sources);
  for (const s of sources) {
    if (s.kind === 'file') {
      io.err(
        `NOTE: the quality of ${s.kind} source ${(s as { path?: string }).path ?? ''} is asserted by the operator and not verified: ` +
          'chitpad cannot verify that the file holds physical randomness.\n',
      );
    }
  }
  if (cls === 'PLACEHOLDER_COMPUTATIONAL') io.err(`${PLACEHOLDER_ENTROPY_WARNING}\n`);
  const summary = provisionCapability(options);
  io.out(
    [
      `capability pad for: ${summary.party}`,
      `starts: ${summary.startsTotal}`,
      `bytes: ${summary.bytes}`,
      ...summary.sources.map((x) => `source: ${x.kind} (${x.class})`),
      `pad class: ${summary.entropyClass}`,
      '',
    ].join('\n'),
  );
  if (cls === 'PLACEHOLDER_COMPUTATIONAL') io.err(`${PLACEHOLDER_ENTROPY_WARNING}\n`);
  return EXIT.OK;
}

/** Runs the tool and returns its exit code. */
export function run(argv: string[], io: CliIo): number {
  let values;
  try {
    values = parseArgs({
      args: argv,
      options: {
        a: { type: 'string' },
        b: { type: 'string' },
        epoch: { type: 'string' },
        slices: { type: 'string' },
        'out-a': { type: 'string' },
        'out-b': { type: 'string' },
        source: { type: 'string', multiple: true },
        capability: { type: 'boolean' },
        party: { type: 'string' },
        starts: { type: 'string' },
        out: { type: 'string' },
        help: { type: 'boolean' },
      },
      strict: true,
    }).values;
  } catch (e) {
    io.err(`chitpad-provision: ${e instanceof Error ? e.message : 'bad arguments'}\n`);
    return EXIT.USAGE;
  }
  if (values.help === true) {
    io.out(HELP);
    return EXIT.OK;
  }
  try {
    if (values.capability === true) return runCapability(values, io);
    if (values.party !== undefined || values.starts !== undefined || values.out !== undefined) {
      throw new ProvisionError(EXIT.USAGE, '--party, --starts and --out are only for --capability');
    }
    const outA = values['out-a'];
    const outB = values['out-b'];
    if (values.a === undefined || values.b === undefined || outA === undefined || outB === undefined) {
      throw new ProvisionError(EXIT.USAGE, '--a, --b, --out-a and --out-b are required');
    }
    const sources = parseSources(values.source ?? []);
    const options: ProvisionOptions = {
      a: values.a,
      b: values.b,
      epoch: toInt(values.epoch),
      slices: toInt(values.slices),
      outA,
      outB,
      sources,
    };
    const cls = padClass(sources);
    for (const s of sources) {
      if (s.kind === 'file') {
        io.err(
          `NOTE: the quality of ${s.kind} source ${(s as { path?: string }).path ?? ''} is asserted by the operator and not verified: ` +
            'chitpad cannot verify that the file holds physical randomness.\n',
        );
      }
    }
    if (cls === 'PLACEHOLDER_COMPUTATIONAL') io.err(`${PLACEHOLDER_ENTROPY_WARNING}\n`);
    const summary = provision(options);
    io.out(
      [
        `link id: ${summary.linkId}`,
        `slices per half: ${summary.slicesPerHalf}`,
        `bytes per copy: ${summary.bytesPerCopy}`,
        ...summary.sources.map((s) => `source: ${s.kind} (${s.class})`),
        `pad class: ${summary.entropyClass}`,
        '',
      ].join('\n'),
    );
    if (cls === 'PLACEHOLDER_COMPUTATIONAL') io.err(`${PLACEHOLDER_ENTROPY_WARNING}\n`);
    return EXIT.OK;
  } catch (e) {
    if (e instanceof ProvisionError) {
      io.err(`chitpad-provision: ${e.message}\n`);
      return e.exitCode;
    }
    io.err(`chitpad-provision: ${e instanceof Error ? e.name : 'failed'}\n`);
    return EXIT.FAILURE;
  }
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
  process.exitCode = run(process.argv.slice(2), { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) });
}
