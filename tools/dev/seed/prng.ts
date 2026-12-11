/** DEV ONLY seed support. Seeded PRNG: "random" choices that are identical on every run. */

/** mulberry32: a tiny 32-bit PRNG. Returns floats in [0, 1). Not for anything security related. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer in [min, max], inclusive. */
export function randomInt(next: () => number, min: number, max: number): number {
  return min + Math.floor(next() * (max - min + 1));
}

/**
 * Picks exactly round(keys.length * percent / 100) keys, deterministically for a given seed and key
 * SET (the input order does not matter: keys are sorted before the shuffle).
 */
export function pickPercent(keys: readonly string[], percent: number, seed: number): Set<string> {
  const pool = [...keys].sort();
  const next = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const a = pool[i] as string;
    pool[i] = pool[j] as string;
    pool[j] = a;
  }
  return new Set(pool.slice(0, Math.round((pool.length * percent) / 100)));
}
