import { describe, expect, it } from 'vitest';
import { DatasetCaseSchema, PromptConfigSchema } from '../src/schemas.js';

describe('DatasetCaseSchema', () => {
  const valid = {
    case_key: 'billing-duplicate-charge-001',
    input: { subject: 'Charged twice', body: 'I was charged twice this month.' },
    expected: { category: 'billing', summary: 'Customer was charged twice and wants it fixed.' },
    difficulty: 'easy',
    tags: ['duplicate-charge'],
    notes: 'Baseline easy billing case.',
    added_in: '2026-09-16',
    source: 'handwritten',
  };

  it('accepts a well-formed case', () => {
    expect(() => DatasetCaseSchema.parse(valid)).not.toThrow();
  });

  it('rejects an unknown category', () => {
    const bad = { ...valid, expected: { ...valid.expected, category: 'shipping' } };
    expect(() => DatasetCaseSchema.parse(bad)).toThrow();
  });

  it('rejects a case_key that is not kebab-case', () => {
    expect(() => DatasetCaseSchema.parse({ ...valid, case_key: 'Billing_001' })).toThrow();
  });

  it('rejects a missing notes field', () => {
    const { notes: _notes, ...bad } = valid;
    expect(() => DatasetCaseSchema.parse(bad)).toThrow();
  });

  it('rejects a summary long enough to be a paragraph, not a sentence', () => {
    const bad = { ...valid, expected: { ...valid.expected, summary: 'x'.repeat(281) } };
    expect(() => DatasetCaseSchema.parse(bad)).toThrow();
  });
});

describe('PromptConfigSchema', () => {
  const valid = {
    slug: 'email-classifier',
    semver: '1.0.0',
    model: { provider: 'openai', id: 'gpt-4o-mini-2024-07-18', temperature: 0, seed: 7 },
    output_schema: 'EmailTriage',
    system: 'Classify the email.',
    few_shot: [],
  };

  it('accepts a well-formed prompt config', () => {
    expect(() => PromptConfigSchema.parse(valid)).not.toThrow();
  });

  it('rejects a non-semver version string', () => {
    expect(() => PromptConfigSchema.parse({ ...valid, semver: 'v1' })).toThrow();
  });

  it('rejects an unrecognized output_schema', () => {
    expect(() => PromptConfigSchema.parse({ ...valid, output_schema: 'SomethingElse' })).toThrow();
  });

  it('rejects a model block with no provider, or an unknown one', () => {
    const { provider: _omit, ...noProvider } = valid.model;
    expect(() => PromptConfigSchema.parse({ ...valid, model: noProvider })).toThrow();
    expect(() =>
      PromptConfigSchema.parse({ ...valid, model: { ...valid.model, provider: 'azure' } }),
    ).toThrow();
  });

  it('rejects a temperature outside [0, 2]', () => {
    const bad = { ...valid, model: { ...valid.model, temperature: 3 } };
    expect(() => PromptConfigSchema.parse(bad)).toThrow();
  });
});
