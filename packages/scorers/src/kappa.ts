/**
 * Quadratic-weighted Cohen's kappa: how well two raters agree on an ordinal
 * scale, beyond what chance would give (plan §7, the judge calibration gate).
 *
 * "Quadratic-weighted" means a near miss costs little and a far miss costs a
 * lot: the human says 4 and the judge says 5 is a weight of (1/4)^2 = 0.0625,
 * while 1 against 5 is a weight of 1. That fits a 1..5 rating, where a
 * one-point disagreement is ordinary and a three-point one means the judge
 * is measuring something else.
 *
 *   kappa = 1 - sum(w * observed) / sum(w * expected-by-chance)
 *
 * 1 is perfect agreement, 0 is chance, below 0 is worse than chance.
 */

export interface KappaResult {
  /** null when undefined: both raters gave every item the same rating, so chance agreement is total. */
  kappa: number | null;
  n: number;
  /** Fraction of items where the two ratings are identical. */
  exactAgreement: number;
  meanAbsDiff: number;
}

export function quadraticWeightedKappa(
  pairs: ReadonlyArray<readonly [number, number]>,
  min = 1,
  max = 5,
): KappaResult {
  const n = pairs.length;
  if (n === 0) return { kappa: null, n: 0, exactAgreement: 0, meanAbsDiff: 0 };

  const k = max - min + 1;
  const observed = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const rowTotals = new Array<number>(k).fill(0);
  const colTotals = new Array<number>(k).fill(0);

  for (const [a, b] of pairs) {
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || a > max || b < min || b > max) {
      throw new Error(`rating pair [${a}, ${b}] is outside ${min}..${max}`);
    }
    observed[a - min]![b - min]! += 1;
    rowTotals[a - min]! += 1;
    colTotals[b - min]! += 1;
  }

  let weightedObserved = 0;
  let weightedExpected = 0;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      const weight = ((i - j) / (k - 1)) ** 2;
      weightedObserved += weight * observed[i]![j]!;
      weightedExpected += weight * ((rowTotals[i]! * colTotals[j]!) / n);
    }
  }

  const exact = pairs.filter(([a, b]) => a === b).length;
  const absDiff = pairs.reduce((sum, [a, b]) => sum + Math.abs(a - b), 0);
  return {
    kappa: weightedExpected === 0 ? null : 1 - weightedObserved / weightedExpected,
    n,
    exactAgreement: exact / n,
    meanAbsDiff: absDiff / n,
  };
}
