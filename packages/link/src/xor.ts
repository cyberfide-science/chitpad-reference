// One-time-pad XOR (L-01).

/** Returns `data` XOR-ed with the first `data.length` bytes of `pad`. `pad` must be at least as long. */
export function xorBytes(data: Uint8Array, pad: Uint8Array): Uint8Array {
  if (pad.length < data.length) throw new RangeError('pad shorter than data');
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = (data[i] as number) ^ (pad[i] as number);
  return out;
}
