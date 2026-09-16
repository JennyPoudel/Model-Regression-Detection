import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDataset } from '../src/dataset.js';

/**
 * These invariants are the ones the plan calls out by name as the failure
 * modes that make a regression silently disappear (§4, §15) — worth testing
 * directly against throwaway fixtures rather than only trusting the real
 * dataset to never hit them.
 */

const CASE = {
  input: { subject: 'x', body: 'y' },
  expected: { category: 'general', summary: 's' },
  difficulty: 'easy',
  tags: [],
  notes: 'fixture case',
  added_in: '2026-09-16',
  source: 'handwritten',
};

let dir: string | undefined;

function makeFixture(opts: {
  caseCount: number;
  files: Record<string, unknown>;
  retiredKeys?: string[];
}): string {
  dir = mkdtempSync(join(tmpdir(), 'regression-gate-dataset-'));
  mkdirSync(join(dir, 'cases'));
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({ name: 'fixture', case_count: opts.caseCount, updated_at: '2026-09-16' }),
  );
  writeFileSync(
    join(dir, 'retired.json'),
    JSON.stringify({ retired_case_keys: opts.retiredKeys ?? [] }),
  );
  for (const [file, content] of Object.entries(opts.files)) {
    writeFileSync(join(dir, 'cases', file), JSON.stringify(content));
  }
  return dir;
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('loadDataset invariants', () => {
  it('rejects two files declaring the same case_key', () => {
    const fixture = makeFixture({
      caseCount: 2,
      files: {
        'a.json': { ...CASE, case_key: 'dup-001' },
        'b.json': { ...CASE, case_key: 'dup-001' },
      },
    });
    expect(() => loadDataset(fixture)).toThrow(/duplicate case_key/);
  });

  it('rejects a live case whose key is also listed as retired', () => {
    const fixture = makeFixture({
      caseCount: 1,
      files: { 'a.json': { ...CASE, case_key: 'ghost-001' } },
      retiredKeys: ['ghost-001'],
    });
    expect(() => loadDataset(fixture)).toThrow(/retired\.json/);
  });

  it('rejects a manifest.case_count that does not match the files on disk', () => {
    const fixture = makeFixture({
      caseCount: 5,
      files: { 'a.json': { ...CASE, case_key: 'solo-001' } },
    });
    expect(() => loadDataset(fixture)).toThrow(/case_count/);
  });

  it('accepts a well-formed single-case fixture as a control', () => {
    const fixture = makeFixture({
      caseCount: 1,
      files: { 'a.json': { ...CASE, case_key: 'solo-001' } },
    });
    expect(loadDataset(fixture).cases).toHaveLength(1);
  });
});
