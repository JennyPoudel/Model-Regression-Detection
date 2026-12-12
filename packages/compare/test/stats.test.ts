import { describe, expect, it } from 'vitest';
import { mcnemarExact, pairedBootstrapInterval, wilsonInterval } from '../src/stats.js';

describe('wilsonInterval', () => {
  it('matches the plan: n = 80 at a 94% pass rate is roughly ±5.5 points', () => {
    const [lo, hi] = wilsonInterval(75, 80); // 93.75%
    expect((hi - lo) / 2).toBeCloseTo(0.055, 2);
  });

  it('stays inside [0, 1] at the extremes, where the textbook formula breaks', () => {
    const [lo, hi] = wilsonInterval(45, 45);
    expect(hi).toBe(1);
    expect(lo).toBeGreaterThan(0.9);
    expect(lo).toBeLessThan(1);
  });
});

describe('mcnemarExact', () => {
  it("matches the plan's number worth memorising: 3 flips one way, 0 back, p = 0.25", () => {
    expect(mcnemarExact(3, 0)).toBeCloseTo(0.25, 10);
  });

  it('needs about 6 clean one-way flips to reach significance', () => {
    expect(mcnemarExact(5, 0)).toBeGreaterThan(0.05);
    expect(mcnemarExact(6, 0)).toBeLessThan(0.05); // 2 × 0.5⁶ = 0.03125
  });

  it('is symmetric, and returns 1 when nothing flipped or flips cancel out', () => {
    expect(mcnemarExact(2, 5)).toBe(mcnemarExact(5, 2));
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(4, 4)).toBe(1);
  });
});

describe('pairedBootstrapInterval', () => {
  const pairs = [
    ...Array.from({ length: 40 }, () => [1, 1] as const),
    ...Array.from({ length: 5 }, () => [1, 0] as const),
  ];

  it('is reproducible for a given seed', () => {
    expect(pairedBootstrapInterval(pairs, { seed: 42 })).toEqual(pairedBootstrapInterval(pairs, { seed: 42 }));
  });

  it('brackets the observed mean difference and excludes 0 for five one-way drops', () => {
    const [lo, hi] = pairedBootstrapInterval(pairs);
    expect(lo).toBeLessThan(-5 / 45);
    expect(hi).toBeGreaterThan(-5 / 45);
    expect(hi).toBeLessThan(0);
  });

  it('collapses to [0, 0] when nothing changed', () => {
    expect(pairedBootstrapInterval([[1, 1], [0, 0]])).toEqual([0, 0]);
  });
});
