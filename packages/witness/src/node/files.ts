// File-backed record store and enrollment table (REQ-WIT-03, REQ-WIT-04). Node adapter.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileDurable } from '@chitpad/local';
import type { EnrollmentTable, RecordStore } from '../core/ports.ts';

/** Write to a temporary file in the same directory, fsync it, rename it over the target, then fsync the directory. */
export function writeFileAtomic(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileDurable(path, bytes);
}

/** A key's segments are percent-encoded, so that `:` and any other character is safe in a file name on every platform. */
function segment(part: string): string {
  const encoded = encodeURIComponent(part).replace(/[*!'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return encoded === '.' || encoded === '..' ? encoded.replace(/\./g, '%2E') : encoded;
}

/** One file per key under `<dir>`. The file holds exactly the value's bytes. */
export class FileRecordStore implements RecordStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private pathOf(key: string): string {
    return join(this.dir, ...key.split('/').map(segment));
  }

  async get(key: string): Promise<Uint8Array | null> {
    const path = this.pathOf(key);
    return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
  }

  async put(key: string, value: Uint8Array): Promise<void> {
    writeFileAtomic(this.pathOf(key), value);
  }
}

/** The epoch is the integer after the last `.` of a link id (`<a>.<b>.<epoch>`). */
export function epochOf(linkId: string): number {
  return Number(linkId.slice(linkId.lastIndexOf('.') + 1));
}

interface EnrollmentFile {
  format: 'chitpad-enrollment/1';
  /** link id to person */
  links: Record<string, string>;
  /** person to current link id */
  current: Record<string, string>;
}

/** `<data-dir>/enrollment.json`, re-read on every lookup so that `chitpad-witness enroll` takes effect without a restart. */
export class FileEnrollment implements EnrollmentTable {
  private readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'enrollment.json');
  }

  private read(): EnrollmentFile {
    if (!existsSync(this.path)) return { format: 'chitpad-enrollment/1', links: {}, current: {} };
    const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as EnrollmentFile;
    if (parsed.format !== 'chitpad-enrollment/1') throw new Error('enrollment.json has an unknown format');
    return parsed;
  }

  async personOf(linkId: string): Promise<string | null> {
    const links = this.read().links;
    return Object.hasOwn(links, linkId) ? (links[linkId] as string) : null;
  }

  async linkOf(person: string): Promise<string | null> {
    const current = this.read().current;
    return Object.hasOwn(current, person) ? (current[person] as string) : null;
  }

  /**
   * Replacement is by epoch only (REQ-WIT-04): a higher epoch replaces the person's current link and drops the earlier
   * one; the same link again changes nothing; a lower epoch is refused and the table is unchanged.
   */
  enroll(person: string, linkId: string): 'ENROLLED' | 'UNCHANGED' | 'OLDER_EPOCH' {
    const file = this.read();
    const earlier = Object.hasOwn(file.current, person) ? file.current[person] : undefined;
    if (earlier === linkId) return 'UNCHANGED';
    if (earlier !== undefined) {
      if (epochOf(linkId) < epochOf(earlier)) return 'OLDER_EPOCH';
      delete file.links[earlier];
    }
    file.links[linkId] = person;
    file.current[person] = linkId;
    writeFileAtomic(this.path, new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`));
    return 'ENROLLED';
  }
}
