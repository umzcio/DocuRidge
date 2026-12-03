/**
 * How much longer `read` takes over `make(long)` than over `make(short)`,
 * for the timing tests of formula reading: linear work grows by
 * `long / short`, quadratic by its square. Made to hold on a loaded machine
 * (a full test run, its files in parallel): each text is timed in turn,
 * after a warm-up, over enough calls that the shorter one takes some
 * milliseconds, and the fastest of many timings of each is taken, since
 * other work on the machine can only ever add time to a timing.
 */
export function lengthGrowth(
  make: (n: number) => string,
  read: (formula: string) => unknown,
  sizes: { short: number; long: number },
): number {
  const short = make(sizes.short);
  const long = make(sizes.long);
  const timed = (text: string, reps: number) => {
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) read(text);
    return performance.now() - t0;
  };
  let reps = 1;
  while (timed(short, reps) < 3 && reps < 1 << 22) reps *= 2;
  timed(long, reps);
  let fastShort = Infinity;
  let fastLong = Infinity;
  for (let r = 0; r < 15; r++) {
    fastShort = Math.min(fastShort, timed(short, reps));
    fastLong = Math.min(fastLong, timed(long, reps));
  }
  return fastLong / fastShort;
}
