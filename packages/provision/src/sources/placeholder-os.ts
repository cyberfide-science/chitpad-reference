// The placeholder entropy source (L-09, REQ-PRV-02): the operating system generator, a stretched seed and not a one-time pad.
// This is the single file of the core path allowed to import node:crypto (REQ-LED-06). Every bound in the ledger is void
// for a pad made from this source alone; PLACEHOLDER_ENTROPY_WARNING is shown wherever such a pad appears.
import { randomFillSync } from 'node:crypto';
import type { EntropySource } from './types.ts';

export class PlaceholderOsSource implements EntropySource {
  readonly kind = 'placeholder-os';
  readonly class = 'PLACEHOLDER_COMPUTATIONAL' as const;

  read(n: number): Uint8Array {
    const out = new Uint8Array(n);
    randomFillSync(out);
    return out;
  }

  close(): void {
    // Nothing to release.
  }
}
