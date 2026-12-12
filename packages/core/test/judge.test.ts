import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as toYaml } from 'yaml';
import { loadJudgeFile } from '../src/judge.js';
import {
  calibrationStatus,
  labelsHash,
  writeCalibrationLabels,
  writeCalibrationResult,
  type CalibrationResult,
} from '../src/calibration.js';
import type { CalibrationLabels } from '../src/schemas.js';

const JUDGE_FILE = fileURLToPath(new URL('../../../judges/summary-relevance/v1.yaml', import.meta.url));

function variant(edit: (doc: Record<string, unknown>) => void): string {
  const doc = parseYaml(readFileSync(JUDGE_FILE, 'utf8')) as Record<string, unknown>;
  edit(doc);
  const path = join(mkdtempSync(join(tmpdir(), 'judge-')), 'judge.yaml');
  writeFileSync(path, toYaml(doc));
  return path;
}

describe('loadJudgeFile (the real v1 judge)', () => {
  it('parses, pins temperature 0, and anchors all five points', () => {
    const judge = loadJudgeFile(JUDGE_FILE);
    expect(judge.config.model.temperature).toBe(0);
    expect(judge.config.rubric.map((a) => a.score).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(judge.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not use a floating model alias', () => {
    expect(loadJudgeFile(JUDGE_FILE).config.model.id).not.toMatch(/latest|preview/);
  });

  it('ignores semver in the hash, but a one-word rubric edit changes it', () => {
    const base = loadJudgeFile(JUDGE_FILE).contentHash;
    expect(loadJudgeFile(variant((d) => (d.semver = '9.9.9'))).contentHash).toBe(base);
    const edited = variant((d) => {
      const rubric = d.rubric as { definition: string }[];
      rubric[0]!.definition += ' Exactly.';
    });
    expect(loadJudgeFile(edited).contentHash).not.toBe(base);
  });

  it('rejects a rubric that skips a point on the scale', () => {
    const path = variant((d) => {
      const rubric = d.rubric as { score: number }[];
      rubric[0]!.score = 4; // now two 4s and no 5
    });
    expect(() => loadJudgeFile(path)).toThrow(/anchor every score/);
  });
});

describe('calibration status', () => {
  const HASH = 'c'.repeat(64);
  const labels: CalibrationLabels = {
    scorer: 'summary_relevance',
    labeler: 'tester',
    items: [
      { case_key: 'a-001', candidate_summary: 'one', origin: 'run:x', human_score: 4 },
      { case_key: 'b-002', candidate_summary: 'two', origin: 'run:x', human_score: null },
    ],
  };

  function setup(result: Partial<CalibrationResult>) {
    const dir = mkdtempSync(join(tmpdir(), 'calib-'));
    const labelsPath = join(dir, 'human_labels.json');
    const resultsDir = join(dir, 'results');
    writeCalibrationLabels(labelsPath, labels);
    writeCalibrationResult(resultsDir, {
      judge: { slug: 'summary-relevance', semver: '1.0.0', content_hash: HASH, model: 'google/x' },
      labels_hash: labelsHash(labels),
      labeler: 'tester',
      n: 25,
      kappa: 0.72,
      threshold: 0.6,
      passed: true,
      exact_agreement: 0.6,
      mean_abs_diff: 0.4,
      computed_at: '2026-12-12T00:00:00Z',
      items: [],
      ...result,
    });
    return { labelsPath, resultsDir, judgeSlug: 'summary-relevance', judgeHash: HASH };
  }

  it('is calibrated when kappa passed on exactly these labels', () => {
    expect(calibrationStatus(setup({}))).toEqual({ state: 'calibrated', kappa: 0.72, n: 25 });
  });

  it('is missing for a judge version that was never calibrated', () => {
    expect(calibrationStatus({ ...setup({}), judgeHash: 'd'.repeat(64) })).toEqual({ state: 'missing' });
  });

  it('is below_threshold when kappa failed', () => {
    expect(calibrationStatus(setup({ kappa: 0.41, passed: false })).state).toBe('below_threshold');
  });

  it('goes stale when a label changes after calibration', () => {
    const paths = setup({});
    writeCalibrationLabels(paths.labelsPath, {
      ...labels,
      items: labels.items.map((i) => (i.case_key === 'a-001' ? { ...i, human_score: 2 } : i)),
    });
    expect(calibrationStatus(paths).state).toBe('stale');
  });

  it('labelsHash ignores unscored items and item order', () => {
    const reordered = { ...labels, items: [...labels.items].reverse() };
    const withoutUnscored = { ...labels, items: labels.items.filter((i) => i.human_score !== null) };
    expect(labelsHash(reordered)).toBe(labelsHash(labels));
    expect(labelsHash(withoutUnscored)).toBe(labelsHash(labels));
  });
});
