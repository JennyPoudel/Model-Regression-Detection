import { describe, expect, it } from 'vitest';
import { estimateCostUsd } from '../src/pricing.js';

describe('estimateCostUsd', () => {
  it('computes cost from input and output token counts for a known model', () => {
    // 1,000,000 input tokens at $0.15/M + 1,000,000 output tokens at $0.60/M
    const cost = estimateCostUsd('gpt-4o-mini-2024-07-18', 1_000_000, 1_000_000);
    expect(cost).toBeCloseTo(0.15 + 0.6, 10);
  });

  it('scales linearly with token count', () => {
    const cost = estimateCostUsd('gpt-4o-mini-2024-07-18', 500_000, 0);
    expect(cost).toBeCloseTo(0.075, 10);
  });

  it('returns 0 for an unknown model rather than guessing', () => {
    expect(estimateCostUsd('some-future-model-nobody-priced-yet', 1000, 1000)).toBe(0);
  });
});
