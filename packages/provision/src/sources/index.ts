// Source specs (REQ-PRV-02): `placeholder-os` and `file:<path>`. There is no default source.
import { FileSource } from './file.ts';
import { PlaceholderOsSource } from './placeholder-os.ts';
import { EXIT, ProvisionError } from './types.ts';
import type { EntropyClass, EntropySource } from './types.ts';

export { FileSource, PlaceholderOsSource };
export { EXIT, ProvisionError };
export type { EntropyClass, EntropySource };

/** Builds one source per spec. Opens nothing. Throws ProvisionError(USAGE) on an unknown spec or a repeated placeholder. */
export function parseSources(specs: string[]): EntropySource[] {
  if (specs.length === 0) throw new ProvisionError(EXIT.USAGE, '--source is required: there is no default entropy source');
  const out: EntropySource[] = [];
  let placeholders = 0;
  for (const spec of specs) {
    if (spec === 'placeholder-os') {
      placeholders += 1;
      if (placeholders > 1) throw new ProvisionError(EXIT.USAGE, 'placeholder-os may be given at most once');
      out.push(new PlaceholderOsSource());
    } else if (spec.startsWith('file:') && spec.length > 5) {
      out.push(new FileSource(spec.slice(5)));
    } else {
      throw new ProvisionError(EXIT.USAGE, `unknown source spec "${spec}": use placeholder-os or file:<path>`);
    }
  }
  return out;
}

/** Refuses two `file:` sources that are the same file: XOR-ing a file with itself gives zeros (REQ-PRV-03). */
export function assertDistinctFiles(sources: readonly EntropySource[]): void {
  const seen = new Set<string>();
  for (const source of sources) {
    if (!(source instanceof FileSource)) continue;
    const names = source.identity();
    if (names.some((n) => seen.has(n))) throw new ProvisionError(EXIT.USAGE, 'two file sources are the same file');
    for (const n of names) seen.add(n);
  }
}

/** The pad's class: physical if any source asserts it, otherwise placeholder. */
export function padClass(sources: readonly EntropySource[]): EntropyClass {
  return sources.some((s) => s.class === 'OPERATOR_ASSERTED_PHYSICAL') ? 'OPERATOR_ASSERTED_PHYSICAL' : 'PLACEHOLDER_COMPUTATIONAL';
}
