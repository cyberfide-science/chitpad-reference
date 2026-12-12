// The TCP ports that Node's `fetch` refuses to connect to (the Fetch standard's "bad ports"), kept once (REQ-PAD-04,
// D-SLC-08). A pad manager or witness node on one of them would be unreachable by every caller, with nothing to say why,
// so none is ever used. A test checks this list against the running Node.

export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117,
  119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Whether `fetch` refuses to connect to `port`. */
export function isFetchBlockedPort(port: number): boolean {
  return FETCH_BLOCKED_PORTS.has(port);
}

/** How many times a program that was handed a blocked port by the operating system binds again before it gives up. */
export const MAX_REBINDS = 50;

/**
 * Binds with `bind`, which listens on the port it is given and resolves with the port actually bound, and never leaves a
 * program on a port that `fetch` refuses (D-SLC-08). Port 0 lets the operating system choose: while the port it hands out
 * is blocked, `release` undoes that bind and the program binds again, up to `MAX_REBINDS` times, after which it throws.
 * A blocked port named outright is the caller's usage error and is checked before anything is bound; here it throws too.
 */
export async function bindUnblocked(port: number, bind: (port: number) => Promise<number>, release: () => Promise<void>): Promise<number> {
  if (isFetchBlockedPort(port)) throw new Error(`port ${port} is one that fetch refuses`);
  for (let attempt = 0; ; attempt++) {
    const bound = await bind(port);
    if (!isFetchBlockedPort(bound)) return bound;
    await release();
    if (attempt >= MAX_REBINDS) throw new Error(`the operating system handed out ${MAX_REBINDS + 1} ports that fetch refuses`);
  }
}
