/**
 * Judge calibration files (plan §7).
 *
 *   calibration/human_labels.json        the human's 1..5 scores, in git
 *   calibration/results/<judge>.json     one record per judge version: its
 *                                        kappa against those labels
 *
 * Both live in git. The labels say what "a good summary" means, so changing
 * them goes through review like a golden case. The result record is what
 * lets a judge gate merges, so it is reviewed too, and CI reads it without
 * needing a database.
 *
 * A result is tied to the exact labels it was computed on (labels_hash).
 * Edit, add or re-score a label and the old kappa no longer counts until
 * `evalctl calibrate` is run again.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CalibrationLabelsSchema, type CalibrationLabels } from './schemas.js';
import { contentHash, shortHash } from './hash.js';

/** The agreement a judge needs before it may gate a merge (plan §7). */
export const KAPPA_THRESHOLD = 0.6;

export function loadCalibrationLabels(path: string): CalibrationLabels {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    throw new Error(`failed to read ${path} as JSON`, { cause });
  }
  const result = CalibrationLabelsSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${path} does not match the calibration labels schema:\n${result.error.issues
        .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
        .join('\n')}`,
    );
  }
  return result.data;
}

export function writeCalibrationLabels(path: string, labels: CalibrationLabels): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(labels, null, 2) + '\n');
}

/** Identifies the labelled items a kappa was computed on. Unlabelled items don't count. */
export function labelsHash(labels: CalibrationLabels): string {
  return contentHash({
    scorer: labels.scorer,
    labeler: labels.labeler,
    items: labels.items
      .filter((i) => i.human_score !== null)
      .map((i) => ({ case_key: i.case_key, candidate_summary: i.candidate_summary, human_score: i.human_score }))
      .sort((a, b) =>
        a.case_key === b.case_key
          ? a.candidate_summary.localeCompare(b.candidate_summary)
          : a.case_key.localeCompare(b.case_key),
      ),
  });
}

export const CalibrationResultSchema = z.object({
  judge: z.object({
    slug: z.string(),
    semver: z.string(),
    content_hash: z.string().length(64),
    model: z.string(),
  }),
  labels_hash: z.string().length(64),
  labeler: z.string().nullable(),
  n: z.number().int().nonnegative(),
  /** Quadratic-weighted Cohen's kappa. null when it is undefined (every rating identical). */
  kappa: z.number().nullable(),
  threshold: z.number(),
  passed: z.boolean(),
  exact_agreement: z.number(),
  mean_abs_diff: z.number(),
  computed_at: z.string(),
  items: z.array(
    z.object({
      case_key: z.string(),
      candidate_summary: z.string(),
      human_score: z.number().int(),
      judge_score: z.number().int(),
      rationale: z.string(),
    }),
  ),
});
export type CalibrationResult = z.infer<typeof CalibrationResultSchema>;

export function calibrationResultPath(resultsDir: string, judgeSlug: string, judgeHash: string): string {
  return join(resultsDir, `${judgeSlug}@${shortHash(judgeHash)}.json`);
}

export function writeCalibrationResult(resultsDir: string, result: CalibrationResult): string {
  mkdirSync(resultsDir, { recursive: true });
  const path = calibrationResultPath(resultsDir, result.judge.slug, result.judge.content_hash);
  writeFileSync(path, JSON.stringify(result, null, 2) + '\n');
  return path;
}

export type CalibrationStatus =
  /** kappa >= threshold on the current labels: the judge may gate. */
  | { state: 'calibrated'; kappa: number; n: number }
  /** Computed on the current labels, but below the threshold (or undefined). */
  | { state: 'below_threshold'; kappa: number | null; n: number }
  /** Computed, but the labels have changed since. */
  | { state: 'stale'; kappa: number | null; n: number }
  /** Never calibrated, or no labels exist. */
  | { state: 'missing' };

/**
 * May this judge version gate a merge? Only `calibrated` says yes. Every
 * other state still scores, but as an advisory (non-gating) scorer.
 */
export function calibrationStatus(args: {
  resultsDir: string;
  labelsPath: string;
  judgeSlug: string;
  judgeHash: string;
}): CalibrationStatus {
  const path = calibrationResultPath(args.resultsDir, args.judgeSlug, args.judgeHash);
  if (!existsSync(path) || !existsSync(args.labelsPath)) return { state: 'missing' };

  const result = CalibrationResultSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (result.judge.content_hash !== args.judgeHash) return { state: 'missing' };
  if (result.labels_hash !== labelsHash(loadCalibrationLabels(args.labelsPath))) {
    return { state: 'stale', kappa: result.kappa, n: result.n };
  }
  if (!result.passed || result.kappa === null) {
    return { state: 'below_threshold', kappa: result.kappa, n: result.n };
  }
  return { state: 'calibrated', kappa: result.kappa, n: result.n };
}
