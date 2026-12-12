/**
 * The statistics behind the gate (plan §6), hand-written and dependency-free.
 * Everything is a pure function of its arguments; the bootstrap takes an
 * explicit seed, so the same inputs always give the same interval.
 */

/** A [low, high] interval. */
export type Interval = [number, number];

/**
 * Wilson score interval for a binomial proportion (95% by default). Unlike
 * the textbook p ± z·√(p(1-p)/n), it stays inside [0, 1] and behaves at
 * p = 0 or 1, which matter here because pass rates sit near 100%.
 */
export function wilsonInterval(successes: number, n: number, z = 1.96): Interval {
  if (n === 0) return [0, 1];
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/**
 * McNemar's exact test on paired binary outcomes: a two-sided binomial test
 * on the discordant pairs only. `worsened` = pass→fail flips, `improved` =
 * fail→pass flips. Cases that didn't move carry no information about the
 * change, so they don't enter the test at all.
 *
 * With 3 one-way flips: p = 2 × 0.5³ = 0.25, indistinguishable from coin
 * flips (plan §6).
 */
export function mcnemarExact(worsened: number, improved: number): number {
  const n = worsened + improved;
  if (n === 0) return 1;
  const k = Math.min(worsened, improved);
  // P(X <= k) for X ~ Binomial(n, 0.5), built term by term to avoid huge factorials.
  let term = Math.pow(0.5, n); // C(n, 0) · 0.5^n
  let tail = term;
  for (let i = 1; i <= k; i++) {
    term = (term * (n - i + 1)) / i;
    tail += term;
  }
  return Math.min(1, 2 * tail);
}

/** mulberry32: a tiny seeded PRNG, so bootstrap results are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired bootstrap percentile interval on the mean of (after − before),
 * resampling cases with replacement. Pairing matters: each case is its own
 * control, so case difficulty cancels out instead of inflating the noise.
 */
export function pairedBootstrapInterval(
  pairs: ReadonlyArray<readonly [before: number, after: number]>,
  options: { resamples?: number; seed?: number; confidence?: number } = {},
): Interval {
  const n = pairs.length;
  if (n === 0) return [0, 0];
  const resamples = options.resamples ?? 10_000;
  const confidence = options.confidence ?? 0.95;
  const random = seededRandom(options.seed ?? 7);
  const diffs = pairs.map(([before, after]) => after - before);

  const means = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += diffs[Math.floor(random() * n)]!;
    means[r] = sum / n;
  }
  means.sort();

  const alpha = (1 - confidence) / 2;
  const at = (q: number) => means[Math.min(resamples - 1, Math.max(0, Math.floor(q * resamples)))]!;
  return [at(alpha), at(1 - alpha)];
}
