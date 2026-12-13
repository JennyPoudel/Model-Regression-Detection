/**
 * Reading stored runs as evidence for the comparator. The records come from
 * whichever RunStore is in use (Postgres, or .runs/ files); either way this
 * reads stored evidence only and never calls a model.
 */
import type { DatasetCase } from '@regression-gate/core';
import type { RunEvidence } from '@regression-gate/compare';
import type { LoadedRun } from '@regression-gate/db';
import { LOCAL_SCORERS, scoreRun, SUMMARY_RELEVANCE, type ScoreRow } from '@regression-gate/scorers';

export type { LoadedRun, RunRecord, StoredCaseResult } from '@regression-gate/db';

export const judgeOf = (run: LoadedRun): string | null => run.record.judge?.content_hash ?? null;

/**
 * A run's score rows, read without calling any model (plan §1: the
 * decision plane never calls a model).
 *
 *   - Local scorers (schema_valid, category_exact, latency) are recomputed
 *     from the stored outputs every time. They are free, so an old record
 *     is always scored by today's local scorer code.
 *   - Judge rows are taken as stored. Re-judging costs model calls, so it
 *     is never done implicitly here; a run judged by a different judge
 *     version is a degraded baseline instead (plan Decision 04).
 */
export async function scoresFor(run: LoadedRun, casesByKey: Map<string, DatasetCase>): Promise<ScoreRow[]> {
  const results = run.record.results
    // Cases since removed from the dataset can't be scored; comparison
    // treats them as removed anyway.
    .filter((r) => r.error || casesByKey.has(r.case_key))
    .map((r) => ({ ...r, parse_ok: r.parse_ok ?? r.output != null }));
  const local = await scoreRun(results, casesByKey, LOCAL_SCORERS);
  const judged = (run.record.scores ?? []).filter(
    (row) => row.scorer === SUMMARY_RELEVANCE && casesByKey.has(row.case_key),
  );
  return [...local, ...judged];
}

export async function toEvidence(run: LoadedRun, casesByKey: Map<string, DatasetCase>): Promise<RunEvidence> {
  return {
    run_id: run.id,
    cases: run.record.results.map((r) => ({
      case_key: r.case_key,
      excluded: Boolean(r.error),
      content_hash: run.record.case_hashes?.[r.case_key],
    })),
    scores: await scoresFor(run, casesByKey),
  };
}

/** Fraction of a run's cases that errored. */
export function errorFraction(run: LoadedRun): number {
  const n = run.record.results.length;
  return n ? run.record.results.filter((r) => r.error).length / n : 1;
}

/**
 * Did this run cover only part of its dataset (a --limit sample)? A sample
 * is never a baseline. Older records don't say how big their dataset was:
 * for those, a run is a sample if another run on the same dataset covered
 * more cases.
 */
export function isSample(run: LoadedRun, allRuns: LoadedRun[]): boolean {
  const n = run.record.results.length;
  if (run.record.dataset.case_count !== undefined) return n < run.record.dataset.case_count;
  return allRuns.some(
    (other) => other.record.dataset.content_hash === run.record.dataset.content_hash && other.record.results.length > n,
  );
}
