import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDataset } from '../src/dataset.js';

const DATASET_DIR = fileURLToPath(new URL('../../../datasets/support-emails', import.meta.url));

describe('loadDataset (the real Day 1 golden set)', () => {
  it('loads all 15 cases and validates every one against the schema', () => {
    expect(loadDataset(DATASET_DIR).cases).toHaveLength(15);
  });

  it('covers all four categories', () => {
    const categories = new Set(loadDataset(DATASET_DIR).cases.map((c) => c.case.expected.category));
    expect(categories).toEqual(new Set(['billing', 'technical', 'account', 'general']));
  });

  it('includes at least one case at every difficulty tier, including ambiguous', () => {
    const difficulties = new Set(loadDataset(DATASET_DIR).cases.map((c) => c.case.difficulty));
    expect(difficulties).toEqual(new Set(['easy', 'medium', 'hard', 'ambiguous']));
  });

  it('includes at least one must-pass case', () => {
    expect(loadDataset(DATASET_DIR).cases.some((c) => c.case.tags.includes('must-pass'))).toBe(true);
  });

  it('produces a stable dataset hash across repeated loads', () => {
    const first = loadDataset(DATASET_DIR).datasetHash;
    const second = loadDataset(DATASET_DIR).datasetHash;
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });
});
