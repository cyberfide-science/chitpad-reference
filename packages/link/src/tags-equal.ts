// Constant-time tag comparison (REQ-LNK-02). The only way core code compares tags.
import { TAG_BYTES } from './constants.ts';

/** ORs the XOR of every byte pair and tests once at the end. Never returns early on content. */
export function tagsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== TAG_BYTES || b.length !== TAG_BYTES) throw new RangeError('tags are 16 bytes');
  let diff = 0;
  for (let i = 0; i < TAG_BYTES; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}
