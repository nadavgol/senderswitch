/** Injectable clock so tests can move time. All times are epoch milliseconds. */
let offset = 0;
let frozen: number | null = null;
export const clock = {
  now(): number {
    return frozen ?? Date.now() + offset;
  },
  set(ms: number | null) {
    frozen = ms;
  },
  advance(ms: number) {
    if (frozen !== null) frozen += ms;
    else offset += ms;
  },
};
