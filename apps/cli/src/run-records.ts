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
import { LOCAL_SCORERS, scoreRun, SUMMARY_RELEVANCE, type ScoreRow } from '@regression-gate/scorers';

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
  /** The judge that produced this run's summary_relevance rows. Missing when the run was not judged. */
  judge?: {
    slug: string;
    semver: string;
    content_hash: string;
    model: string;
    /** Whether its rows were allowed to gate: true only for a calibrated judge. */
    gating: boolean;
    calibration: string;
  };
  /** Cases a scorer could not score (judge error, cache hit for latency). They have no row for that scorer. */
  unavailable?: { case_key: string; scorer: string; reason: string }[];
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

/** The judge content hash a run was scored with, or null for an unjudged run. Runs compare exactly only when this matches. */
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
    cases: run.record.results.map((r) => ({ case_key: r.case_key, excluded: Boolean(r.error) })),
    scores: await scoresFor(run, casesByKey),
  };
}

/** Fraction of a run's cases that errored. */
export function errorFraction(run: LoadedRun): number {
  const n = run.record.results.length;
  return n ? run.record.results.filter((r) => r.error).length / n : 1;
}
