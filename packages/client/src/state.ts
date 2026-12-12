// Client configuration and persisted state in <data-dir> (REQ-WIT-09). Node only.
//   client.json    configuration (witness-flows.md "Client configuration")
//   seq.json       act, session, hello and req sequences: the last value handed out, written atomically and before use
//   sessions.json  authentication sessions this client has opened and not yet closed
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isParty } from '@chitpad/link';
import { isFetchBlockedPort, writeFileDurable } from '@chitpad/local';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface WitnessEntry {
  id: string;
  url: string;
  link_id: string;
}

export interface ClientConfig {
  party: string;
  /** The pad manager's data directory (REQ-PAD-10). */
  padmgr_dir: string;
  witnesses: WitnessEntry[];
}

/** The same procedure as the pad state file (REQ-PAD-02): the durable-write helper. */
function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileDurable(path, new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`));
}

function readJson(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new ConfigError(`${what} is missing or is not valid JSON (${error instanceof Error ? error.name : 'error'})`);
  }
}

/**
 * Whether `path` is fully qualified, so that it means the same wherever a command is run from (REQ-PAD-10, D-SLC-08). On
 * Windows: a drive letter, a colon and a separator, or a UNC path (two backslashes, server, share). A path with a single leading separator is
 * not, because Windows resolves it against the current drive. Elsewhere: a leading `/`.
 */
export function isFullyQualified(path: string, platform: string = process.platform): boolean {
  if (platform !== 'win32') return path.startsWith('/');
  return /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/?.][^\\/]*[\\/][^\\/]+/.test(path);
}

/**
 * A witness URL is exactly `http://127.0.0.1:<port>`: the scheme, the literal host, an explicit port, and nothing else
 * (D-SLC-05), and the port is not one that fetch refuses (D-SLC-08).
 */
export function isWitnessUrl(value: unknown): value is string {
  const m = typeof value === 'string' ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value) : null;
  return m !== null && Number(m[1]) <= 65535 && !isFetchBlockedPort(Number(m[1]));
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function loadConfig(dataDir: string): ClientConfig {
  const raw = readJson(join(dataDir, 'client.json'), 'client.json');
  if (!isObject(raw) || !isParty(raw.party) || typeof raw.padmgr_dir !== 'string' || raw.padmgr_dir === '' || !Array.isArray(raw.witnesses)) {
    throw new ConfigError('client.json needs party, padmgr_dir and witnesses');
  }
  // A stored setting must not change meaning with the directory the command is run from (D-SLC-07).
  if (!isFullyQualified(raw.padmgr_dir)) throw new ConfigError('padmgr_dir in client.json must be a fully qualified, absolute path');
  const witnesses: WitnessEntry[] = [];
  for (const w of raw.witnesses as unknown[]) {
    if (!isObject(w) || !isParty(w.id) || typeof w.url !== 'string' || typeof w.link_id !== 'string') {
      throw new ConfigError('every witness in client.json needs id, url and link_id');
    }
    if (!isWitnessUrl(w.url)) throw new ConfigError(`the url of witness ${w.id} must be exactly http://127.0.0.1:<port>, on a port that fetch does not refuse`);
    witnesses.push({ id: w.id, url: w.url, link_id: w.link_id });
  }
  return { party: raw.party, padmgr_dir: raw.padmgr_dir, witnesses };
}

export function saveConfig(dataDir: string, config: ClientConfig): void {
  writeJsonAtomic(join(dataDir, 'client.json'), config);
}

export type SequenceKind = 'act' | 'session' | 'hello' | 'req';

/** What the flows need from persistence. FileState is the real one; tests may supply another. */
export interface ClientState {
  /** Takes the next sequence number and makes it durable before returning it. */
  nextSequence(kind: SequenceKind): number;
  openSession(session: string, prover: string): void;
  /** The prover a session was opened for, or null when the session is closed or unknown. */
  openSessionProver(session: string): string | null;
  closeSession(session: string): void;
}

export class FileState implements ClientState {
  private readonly seqPath: string;
  private readonly sessionsPath: string;

  constructor(dataDir: string) {
    this.seqPath = join(dataDir, 'seq.json');
    this.sessionsPath = join(dataDir, 'sessions.json');
  }

  /** A missing file means nothing has been handed out (except that `hello` 1 is counted used). A damaged file is an error: never guess a sequence. */
  private readSeq(): Record<SequenceKind, number> {
    if (!existsSync(this.seqPath)) return { act: 0, session: 0, hello: 1, req: 0 };
    const raw = readJson(this.seqPath, 'seq.json');
    const valid = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    // `hello` counts 1 as already used: every client before D-SLC-15 sent n = 1 (D-SLC-17). A file without the key reads 1;
    // a `hello` that is present must be valid.
    if (!isObject(raw)) throw new ConfigError('seq.json is damaged');
    const hello = Object.hasOwn(raw, 'hello') ? raw.hello : 1;
    // `req` (D-SLC-19) reads 0 when the key is absent, so the first value issued is 1; a `req` that is present must be valid.
    const req = Object.hasOwn(raw, 'req') ? raw.req : 0;
    if (!valid(raw.act) || !valid(raw.session) || !valid(hello) || !valid(req)) throw new ConfigError('seq.json is damaged');
    return { act: raw.act, session: raw.session, hello, req };
  }

  nextSequence(kind: SequenceKind): number {
    const seq = this.readSeq();
    seq[kind] += 1;
    writeJsonAtomic(this.seqPath, seq);
    return seq[kind];
  }

  private readSessions(): Record<string, string> {
    if (!existsSync(this.sessionsPath)) return {};
    const raw = readJson(this.sessionsPath, 'sessions.json');
    if (!isObject(raw) || !Object.values(raw).every((v) => typeof v === 'string')) throw new ConfigError('sessions.json is damaged');
    return raw as Record<string, string>;
  }

  openSession(session: string, prover: string): void {
    const sessions = this.readSessions();
    sessions[session] = prover;
    writeJsonAtomic(this.sessionsPath, sessions);
  }

  openSessionProver(session: string): string | null {
    const sessions = this.readSessions();
    return Object.hasOwn(sessions, session) ? (sessions[session] as string) : null;
  }

  closeSession(session: string): void {
    const sessions = this.readSessions();
    delete sessions[session];
    writeJsonAtomic(this.sessionsPath, sessions);
  }
}
