/**
 * Wiring between the runner's judgeSummary (which calls a model) and the
 * scorers' JudgeFn (which must not know about models). Shared by
 * `evalctl run` and `evalctl calibrate`, so a judge is called the same way
 * whether it is grading a run or being graded itself.
 */
import { resolve } from 'node:path';
import {
  calibrationStatus,
  type CalibrationStatus,
  type LoadedJudge,
} from '@regression-gate/core';
import { judgeSummary, type GatewayOptions } from '@regression-gate/runner';
import { ScoreUnavailableError, type JudgeFn } from '@regression-gate/scorers';

export const CALIBRATION_PATHS = (repoRoot: string) => ({
  labelsPath: resolve(repoRoot, 'calibration/human_labels.json'),
  resultsDir: resolve(repoRoot, 'calibration/results'),
});

export const DEFAULT_JUDGE_FILE = (repoRoot: string) =>
  resolve(repoRoot, 'judges/summary-relevance/v1.yaml');

export interface JudgeSpend {
  /** USD spent on judge calls so far (0 for models with no known price). */
  costUsd: number;
  calls: number;
  cacheHits: number;
}

/**
 * A JudgeFn over the gateway. Any outcome that says nothing about the
 * summary (provider error, malformed judge answer, cost cap reached)
 * becomes ScoreUnavailableError, so the case is left out rather than failed.
 */
export function makeJudgeFn(
  judge: LoadedJudge,
  gateway: GatewayOptions,
  spend: JudgeSpend,
  budget: { maxCostUsd: number; spentBeforeUsd: number },
): JudgeFn {
  return async (call) => {
    if (budget.spentBeforeUsd + spend.costUsd > budget.maxCostUsd) {
      throw new ScoreUnavailableError('skipped: run cost exceeded --max-cost');
    }
    const result = await judgeSummary(judge.config, call, gateway);
    spend.calls += 1;
    spend.costUsd += result.costUsd;
    if (result.cacheHit) spend.cacheHits += 1;

    if (result.error) throw new ScoreUnavailableError(`judge error: ${result.error}`);
    if (!result.parseOk || !result.data) {
      throw new ScoreUnavailableError("judge's answer did not match the JudgeScore schema");
    }
    return result.data;
  };
}

/** One line on whether this judge version may gate, for the run header. */
export function describeCalibration(status: CalibrationStatus): string {
  const k = (x: number | null) => (x === null ? 'undefined' : x.toFixed(2));
  switch (status.state) {
    case 'calibrated':
      return `calibrated, κ = ${k(status.kappa)} on ${status.n} labels → gating`;
    case 'below_threshold':
      return `κ = ${k(status.kappa)} on ${status.n} labels is below 0.6 → advisory only (not gating)`;
    case 'stale':
      return 'labels changed since the last calibration → advisory only; run `evalctl calibrate`';
    case 'missing':
      return 'not calibrated → advisory only (not gating); see `evalctl calibrate`';
  }
}

export function judgeCalibration(repoRoot: string, judge: LoadedJudge): CalibrationStatus {
  return calibrationStatus({
    ...CALIBRATION_PATHS(repoRoot),
    judgeSlug: judge.config.slug,
    judgeHash: judge.contentHash,
  });
}
