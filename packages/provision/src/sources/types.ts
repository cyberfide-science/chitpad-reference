// Entropy source interface (REQ-PRV-02) and the error that carries a process exit code.

export type EntropyClass = 'PLACEHOLDER_COMPUTATIONAL' | 'OPERATOR_ASSERTED_PHYSICAL';

export interface EntropySource {
  readonly kind: string;
  readonly class: EntropyClass;
  /** Returns exactly `n` bytes or throws. Never repeats, wraps or expands. */
  read(n: number): Uint8Array;
  /** Releases the source. A file source zeroes every byte it delivered. Safe to call more than once. */
  close(): void;
}

/** An error that ends the run with `exitCode`. Messages never contain entropy bytes. */
export class ProvisionError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.name = 'ProvisionError';
    this.exitCode = exitCode;
  }
}

/** Exit codes of chitpad-provision. */
export const EXIT = { OK: 0, FAILURE: 1, USAGE: 2, SOURCE: 3, VERIFY: 4, OUTPUT: 5 } as const;
