import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDataset } from '../src/dataset.js';

const DATASET_DIR = fileURLToPath(new URL('../../../datasets/support-emails', import.meta.url));

describe('loadDataset (the real golden set)', () => {
  it('loads every case and validates each one against the schema', () => {
    // The loader itself enforces case_count === files on disk; this pins
    // that the real set is non-trivial without hard-coding a number that
    // every new case would break.
    const dataset = loadDataset(DATASET_DIR);
    expect(dataset.cases).toHaveLength(dataset.manifest.case_count);
    expect(dataset.cases.length).toBeGreaterThanOrEqual(45);
  });

  it('keeps every category within a few cases of the others', () => {
    const counts = new Map<string, number>();
    for (const { case: c } of loadDataset(DATASET_DIR).cases) {
      counts.set(c.expected.category, (counts.get(c.expected.category) ?? 0) + 1);
    }
    const values = [...counts.values()];
    expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(3);
  });

  it('has a must-pass case in every category', () => {
    const mustPass = new Set(
      loadDataset(DATASET_DIR)
        .cases.filter((c) => c.case.tags.includes('must-pass'))
        .map((c) => c.case.expected.category),
    );
    expect(mustPass).toEqual(new Set(['billing', 'technical', 'account', 'general']));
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
