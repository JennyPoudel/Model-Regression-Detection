/**
 * Run records: the JSON files in .runs/ that stand in for the eval_runs,
 * case_results and scores tables until Postgres lands (Day 5). Reading them
 * back is the only thing the decision plane needs: it decides from stored
 * evidence, never by calling a model.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DatasetCase } from '@regression-gate/core';
import type { RunEvidence } from '@regression-gate/compare';
import { DETERMINISTIC_SCORERS, scoreRun, suiteVersion, type ScoreRow } from '@regression-gate/scorers';

export interface StoredCaseResult {
  case_key: string;
  output: unknown | null;
  raw_output?: string | null;
  /** Missing on records written before schema violations were tracked. */
  parse_ok?: boolean;
  cacheHit: boolean;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  retries: number;
  error?: string;
}

export interface RunRecord {
  run_key: string;
  prompt: { slug: string; semver: string; content_hash: string };
  dataset: { name: string; content_hash: string };
  model: { provider?: string; id: string; temperature: number; seed?: number };
  /** Missing on records written before scorers existed. */
  suite_version?: string;
  replay: boolean;
  started_at: string;
  elapsed_ms: number;
  summary: {
    case_count: number;
    error_count: number;
    aborted_on_cost_cap: boolean;
  };
  results: StoredCaseResult[];
  scores?: ScoreRow[];
}

export interface LoadedRun {
  /** The file name without .json: what you pass to --baseline / --current. */
  id: string;
  path: string;
  record: RunRecord;
}

export function listRuns(runsDir: string): LoadedRun[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((f) => f.endsWith('.json'))
    .sort() // file names start with an ISO timestamp, so this is chronological
    .map((f) => loadRun(join(runsDir, f)));
}

export function loadRun(path: string): LoadedRun {
  const record = JSON.parse(readFileSync(path, 'utf8')) as RunRecord;
  return { id: basename(path, '.json'), path, record };
}

/** Accepts a run id, a file name, or a path. */
export function findRun(runsDir: string, ref: string): LoadedRun {
  for (const candidate of [ref, join(runsDir, ref), join(runsDir, `${ref}.json`)]) {
    if (existsSync(candidate) && candidate.endsWith('.json')) return loadRun(candidate);
  }
  const matches = listRuns(runsDir).filter((r) => r.id.includes(ref));
  if (matches.length === 1) return matches[0]!;
  throw new Error(
    matches.length === 0
      ? `no run record matches "${ref}" in ${runsDir}`
      : `"${ref}" matches ${matches.length} run records; be more specific`,
  );
}

export const CURRENT_SUITE_VERSION = suiteVersion(DETERMINISTIC_SCORERS);

/**
 * A run's score rows. Older records, or records scored by a different scorer
 * suite, are re-scored from their stored outputs, free and with no model
 * calls, so they compare on the same footing as new runs.
 */
export async function scoresFor(run: LoadedRun, casesByKey: Map<string, DatasetCase>): Promise<ScoreRow[]> {
  if (run.record.scores && run.record.suite_version === CURRENT_SUITE_VERSION) return run.record.scores;
  const results = run.record.results
    // Cases since removed from the dataset can't be scored; comparison
    // treats them as removed anyway.
    .filter((r) => r.error || casesByKey.has(r.case_key))
    .map((r) => ({ ...r, parse_ok: r.parse_ok ?? r.output != null }));
  return scoreRun(results, casesByKey, DETERMINISTIC_SCORERS);
}

export async function toEvidence(run: LoadedRun, casesByKey: Map<string, DatasetCase>): Promise<RunEvidence> {
  return {
    run_id: run.id,
    cases: run.record.results.map((r) => ({ case_key: r.case_key, excluded: Boolean(r.error) })),
    scores: await scoresFor(run, casesByKey),
  };
}

/** Fraction of a run's cases that errored. */
export function errorFraction(run: LoadedRun): number {
  const n = run.record.results.length;
  return n ? run.record.results.filter((r) => r.error).length / n : 1;
}
