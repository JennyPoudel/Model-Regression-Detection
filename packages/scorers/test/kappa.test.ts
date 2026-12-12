import { describe, expect, it } from 'vitest';
import { quadraticWeightedKappa } from '../src/kappa.js';

describe('quadraticWeightedKappa', () => {
  it('is 1 for perfect agreement', () => {
    const r = quadraticWeightedKappa([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]]);
    expect(r.kappa).toBeCloseTo(1, 10);
    expect(r.exactAgreement).toBe(1);
    expect(r.meanAbsDiff).toBe(0);
  });

  it('is -1 for a perfect mirror image', () => {
    expect(quadraticWeightedKappa([[1, 5], [5, 1]]).kappa).toBeCloseTo(-1, 10);
  });

  it('is 0 when one rater gives the same rating to everything', () => {
    expect(quadraticWeightedKappa([[1, 4], [3, 4], [5, 4]]).kappa).toBeCloseTo(0, 10);
  });

  it('is undefined (null) when both raters give one identical rating to everything', () => {
    expect(quadraticWeightedKappa([[5, 5], [5, 5]]).kappa).toBeNull();
  });

  it('punishes a far miss more than several near misses', () => {
    const base: [number, number][] = [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [2, 2], [4, 4], [3, 3]];
    const nearMisses = quadraticWeightedKappa([...base, [4, 5], [3, 4], [2, 3]]).kappa!;
    const oneFarMiss = quadraticWeightedKappa([...base, [1, 5], [3, 3], [2, 2]]).kappa!;
    expect(nearMisses).toBeGreaterThan(oneFarMiss);
  });

  it('matches a hand-computed value', () => {
    // Human [1,2,3,4,5], judge [1,2,3,5,5]. Observed weighted disagreement:
    // one cell (4,5) at weight 1/16. Expected uses the marginals.
    const r = quadraticWeightedKappa([[1, 1], [2, 2], [3, 3], [4, 5], [5, 5]]);
    const rows = [1, 1, 1, 1, 1];
    const cols = [1, 1, 1, 0, 2];
    let expected = 0;
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) expected += ((i - j) / 4) ** 2 * ((rows[i]! * cols[j]!) / 5);
    expect(r.kappa).toBeCloseTo(1 - 1 / 16 / expected, 10);
  });

  it('rejects ratings off the scale', () => {
    expect(() => quadraticWeightedKappa([[0, 3]])).toThrow(/outside 1..5/);
  });
});
