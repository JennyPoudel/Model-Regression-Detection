/**
 * summary_relevance: the LLM-judged scorer (plan §7, §12).
 *
 * This package never talks to a model. The caller hands in a `judge`
 * function (the CLI wires in the runner's judgeSummary), so the scorer can
 * be tested with a stub, and the package keeps its rule of no network.
 *
 * The 1..5 rating maps to [0, 1] as (score - 1) / 4, so the threshold 0.75
 * means "4 or better" (plan §12). The raw 1..5 is kept as raw_value and the
 * judge's reasoning as rationale, which is what makes a regression
 * debuggable rather than merely detectable.
 */
import { shortHash, type EmailInput, type EmailTriage, type JudgeScore } from '@regression-gate/core';
import type { Scorer } from './scorer.js';

export const SUMMARY_RELEVANCE = 'summary_relevance';

export interface JudgeCall {
  input: EmailInput;
  reference: string;
  candidate: string;
}

/**
 * Grades one candidate. Must throw ScoreUnavailableError when no judgement
 * could be made (provider error, malformed judge output, cost cap).
 */
export type JudgeFn = (call: JudgeCall) => Promise<JudgeScore>;

/** 1..5 to [0, 1]. */
export function normaliseJudgeScore(score: number): number {
  return (score - 1) / 4;
}

export interface SummaryRelevanceOptions {
  judge: JudgeFn;
  /** The judge version's content hash. Part of the scorer version, so a judge change changes suite_version. */
  judgeHash: string;
  /** Only a calibrated judge may gate a merge (plan §7). */
  gating: boolean;
}

export function createSummaryRelevanceScorer(options: SummaryRelevanceOptions): Scorer<EmailTriage> {
  return {
    name: SUMMARY_RELEVANCE,
    version: `1.0.0+judge.${shortHash(options.judgeHash)}`,
    kind: 'llm_judge',
    gating: options.gating,
    threshold: 0.75,
    async score({ input, expected, output }) {
      // No valid output means no summary to judge: a failure, and no
      // judge call is spent on it.
      if (output === null) {
        return { value: 0, rationale: 'no valid output to judge' };
      }
      const verdict = await options.judge({ input, reference: expected.summary, candidate: output.summary });
      const violations = verdict.violations.length ? ` [${verdict.violations.join(', ')}]` : '';
      return {
        value: normaliseJudgeScore(verdict.score),
        rawValue: verdict.score,
        rationale: verdict.rationale + violations,
      };
    },
  };
}
