/**
 * Turns one run's stored case results into score rows.
 *
 * It works from stored evidence only: the run's outputs plus the golden
 * cases. So an old run record can be re-scored at any time, for free, with
 * no model calls, which is the property plan Decision 04 relies on.
 */
import { contentHash, type DatasetCase, type EmailTriage } from '@regression-gate/core';
import { ScoreUnavailableError, type Scorer, type ScoreRow } from './scorer.js';

/** The fields of a case result that scoring needs. Matches the runner's CaseRunResult. */
export interface ScorableResult {
  case_key: string;
  output: unknown | null;
  parse_ok: boolean;
  cacheHit?: boolean;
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

export interface ScoreRunOptions {
  /** How many cases to score at once. Matters only for judged scorers; default 1. */
  concurrency?: number;
  /** Called when a scorer could not score a case (ScoreUnavailableError). That case gets no row for that scorer. */
  onUnavailable?: (caseKey: string, scorer: string, reason: string) => void;
  /** Called once per case, after all its scorers have run. */
  onCaseScored?: (caseKey: string, rows: ScoreRow[]) => void;
}

export async function scoreRun(
  results: ScorableResult[],
  casesByKey: Map<string, DatasetCase>,
  scorers: Scorer<EmailTriage>[],
  options: ScoreRunOptions = {},
): Promise<ScoreRow[]> {
  // Check every case_key up front, so a renamed case fails before any
  // judge call is spent.
  for (const result of results) {
    if (!result.error && !casesByKey.has(result.case_key)) {
      throw new Error(
        `result for case_key "${result.case_key}" has no golden case in the dataset — ` +
          'was it renamed instead of retired?',
      );
    }
  }

  const scoreOne = async (result: ScorableResult): Promise<ScoreRow[]> => {
    // An infrastructure error means there is no evidence about quality at
    // all. The case is excluded from comparison, so it gets no score rows
    // (plan §6: excluded, not failed).
    if (result.error) return [];
    const golden = casesByKey.get(result.case_key)!;

    const rows: ScoreRow[] = [];
    for (const scorer of scorers) {
      let scored;
      try {
        scored = await scorer.score({
          input: golden.input,
          expected: golden.expected,
          output: result.parse_ok ? (result.output as EmailTriage) : null,
          meta: {
            parseOk: result.parse_ok,
            cacheHit: result.cacheHit,
            latencyMs: result.latencyMs,
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
          },
        });
      } catch (error) {
        if (error instanceof ScoreUnavailableError) {
          options.onUnavailable?.(result.case_key, scorer.name, error.message);
          continue;
        }
        throw error;
      }
      const { value, rawValue, rationale } = scored;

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
    options.onCaseScored?.(result.case_key, rows);
    return rows;
  };

  // A small worker pool. Rows come back in the input order whatever order
  // the cases finish in, so a run record is the same on every run.
  const perCase: ScoreRow[][] = new Array(results.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 1, results.length)) }, async () => {
    while (next < results.length) {
      const index = next++;
      perCase[index] = await scoreOne(results[index]!);
    }
  });
  await Promise.all(workers);
  return perCase.flat();
}
