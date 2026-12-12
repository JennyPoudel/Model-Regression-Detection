/**
 * Turns one run's stored case results into score rows.
 *
 * It works from stored evidence only: the run's outputs plus the golden
 * cases. So an old run record can be re-scored at any time, for free, with
 * no model calls, which is the property plan Decision 04 relies on.
 */
import { contentHash, type DatasetCase, type EmailTriage } from '@regression-gate/core';
import type { Scorer, ScoreRow } from './scorer.js';

/** The fields of a case result that scoring needs. Matches the runner's CaseRunResult. */
export interface ScorableResult {
  case_key: string;
  output: unknown | null;
  parse_ok: boolean;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  error?: string;
}

/**
 * Identifies the exact set of scorers and their versions. It goes into
 * run_key, so two runs scored by different scorer code are never mistaken
 * for comparable.
 */
export function suiteVersion(scorers: Scorer<unknown>[]): string {
  return contentHash(scorers.map((s) => `${s.name}@${s.version}`).sort());
}

export async function scoreRun(
  results: ScorableResult[],
  casesByKey: Map<string, DatasetCase>,
  scorers: Scorer<EmailTriage>[],
): Promise<ScoreRow[]> {
  const rows: ScoreRow[] = [];

  for (const result of results) {
    // An infrastructure error means there is no evidence about quality at
    // all. The case is excluded from comparison, so it gets no score rows
    // (plan §6: excluded, not failed).
    if (result.error) continue;

    const golden = casesByKey.get(result.case_key);
    if (!golden) {
      throw new Error(
        `result for case_key "${result.case_key}" has no golden case in the dataset — ` +
          'was it renamed instead of retired?',
      );
    }

    for (const scorer of scorers) {
      const { value, rawValue, rationale } = await scorer.score({
        input: golden.input,
        expected: golden.expected,
        output: result.parse_ok ? (result.output as EmailTriage) : null,
        meta: {
          parseOk: result.parse_ok,
          latencyMs: result.latencyMs,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
        },
      });

      if (!(value >= 0 && value <= 1)) {
        throw new Error(`scorer ${scorer.name} returned ${value} for ${result.case_key}; values must be in [0, 1]`);
      }

      rows.push({
        case_key: result.case_key,
        scorer: scorer.name,
        scorer_version: scorer.version,
        value,
        raw_value: rawValue ?? null,
        passed: value >= scorer.threshold,
        gating: scorer.gating,
        rationale: rationale ?? null,
      });
    }
  }

  return rows;
}
