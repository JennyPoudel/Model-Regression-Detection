import { describe, expect, it } from 'vitest';
import type { DatasetCase } from '@regression-gate/core';
import { categoryExact, DETERMINISTIC_SCORERS, schemaValid, scoreRun, suiteVersion, type ScorableResult } from '../src/index.js';

const golden: DatasetCase = {
  case_key: 'billing-x-001',
  input: { subject: 's', body: 'b' },
  expected: { category: 'billing', summary: 'wants a refund' },
  difficulty: 'easy',
  tags: [],
  notes: 'fixture',
  added_in: '2026-12-12',
  source: 'handwritten',
};
const cases = new Map([[golden.case_key, golden]]);

function result(overrides: Partial<ScorableResult>): ScorableResult {
  return {
    case_key: 'billing-x-001',
    output: { category: 'billing', summary: 'refund please' },
    parse_ok: true,
    latencyMs: 100,
    promptTokens: 400,
    completionTokens: 30,
    ...overrides,
  };
}

describe('deterministic scorers', () => {
  it('scores a correct answer 1 on both', async () => {
    const rows = await scoreRun([result({})], cases, DETERMINISTIC_SCORERS);
    expect(rows.map((r) => [r.scorer, r.value, r.passed])).toEqual([
      ['schema_valid', 1, true],
      ['category_exact', 1, true],
    ]);
  });

  it('scores a wrong category 0 on category_exact with a rationale, but 1 on schema_valid', async () => {
    const rows = await scoreRun([result({ output: { category: 'general', summary: 'x' } })], cases, DETERMINISTIC_SCORERS);
    const byName = Object.fromEntries(rows.map((r) => [r.scorer, r]));
    expect(byName.schema_valid!.passed).toBe(true);
    expect(byName.category_exact!.passed).toBe(false);
    expect(byName.category_exact!.rationale).toBe('expected billing, got general');
  });

  it('scores a schema violation as a failure on both, not an exclusion', async () => {
    const rows = await scoreRun([result({ output: null, parse_ok: false })], cases, DETERMINISTIC_SCORERS);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => !r.passed)).toBe(true);
  });

  it('gives an errored case no score rows at all (excluded, not failed)', async () => {
    const rows = await scoreRun([result({ output: null, parse_ok: false, error: '503' })], cases, DETERMINISTIC_SCORERS);
    expect(rows).toEqual([]);
  });

  it('refuses a result whose case_key is not in the dataset', async () => {
    await expect(scoreRun([result({ case_key: 'renamed-001' })], cases, DETERMINISTIC_SCORERS)).rejects.toThrow(
      /renamed instead of retired/,
    );
  });

  it('marks both scorers gating', () => {
    expect(schemaValid.gating && categoryExact.gating).toBe(true);
  });
});

describe('suiteVersion', () => {
  it('is order-independent and changes when any scorer version changes', () => {
    expect(suiteVersion([schemaValid, categoryExact])).toBe(suiteVersion([categoryExact, schemaValid]));
    expect(suiteVersion([schemaValid, { ...categoryExact, version: '1.0.1' }])).not.toBe(
      suiteVersion([schemaValid, categoryExact]),
    );
  });
});
