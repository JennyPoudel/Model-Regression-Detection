/**
 * The shape of one run's evidence, and the store interface both backends
 * implement:
 *
 *   PgRunStore    Neon Postgres (plan §5). The real thing.
 *   FileRunStore  JSON files in .runs/. Used when DATABASE_URL is not set:
 *                 offline work, and anyone without a database yet.
 *
 * The CLI reads and writes RunRecord either way, so compare/gate don't care
 * which store is behind them.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LoadedDataset, LoadedJudge, LoadedPrompt } from '@regression-gate/core';
import type { Comparison, GateConfig } from '@regression-gate/compare';
import type { ScoreRow } from '@regression-gate/scorers';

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
  /**
   * case_count: how many cases the dataset had, so a --limit sample can be
   * told apart from a full run. Missing on records written before it existed.
   */
  dataset: { name: string; content_hash: string; case_count?: number };
  /**
   * The content hash of each golden case as it was when this run used it.
   * Lets a later run on an edited dataset compare only the cases that are
   * unchanged. Missing on records written before it existed.
   */
  case_hashes?: Record<string, string>;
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
    cache_hit_rate?: number;
    total_cost_usd?: number;
    judge_cost_usd?: number;
    parse_failure_count?: number;
  };
  results: StoredCaseResult[];
  scores?: ScoreRow[];
}

export interface LoadedRun {
  /** The id to pass to --baseline / --current: a file name in .runs/, or a run uuid in Postgres. */
  id: string;
  /** Where it lives, for humans: a file path or "postgres eval_runs <uuid>". */
  location: string;
  record: RunRecord;
}

export type RunTrigger = 'pull_request' | 'push' | 'manual' | 'schedule' | 'canary' | 'replay';

/** What produced a run, beyond the record itself: mirrored into the artifact tables. */
export interface RunContext {
  prompt: LoadedPrompt;
  dataset: LoadedDataset;
  judge: LoadedJudge | null;
  trigger: RunTrigger;
  gitSha: string | null;
  branch: string | null;
  prNumber: number | null;
  actor: string | null;
}

/** A run that has started: its row exists (Postgres) and must be finished or failed. */
export interface RunHandle {
  id: string;
  runKey: string;
  startedAt: Date;
  attempt: number;
}

export interface SaveComparisonInput {
  comparison: Comparison;
  gateConfig: GateConfig;
  baselineHow: string;
}

export interface RunStore {
  /** One line for humans: where evidence is going. */
  readonly description: string;
  /** Mirror the artifacts and record the run as running, before any model call. */
  startRun(ctx: RunContext, runKey: string, startedAt: Date): Promise<RunHandle>;
  /** Write every result and score and mark the run succeeded, all at once. */
  finishRun(handle: RunHandle, record: RunRecord): Promise<LoadedRun>;
  /** The run crashed: keep the row, with why. */
  failRun(handle: RunHandle, error: string): Promise<void>;
  /** Every completed run, oldest first. */
  listRuns(): Promise<LoadedRun[]>;
  /** A run by id, id prefix, or (files) path. */
  findRun(ref: string): Promise<LoadedRun>;
  /** Materialise a decision. Returns where it went. Re-saving the same decision is a no-op. */
  saveComparison(input: SaveComparisonInput): Promise<string>;
  close(): Promise<void>;
}

/** Picks one run by exact id, or by a unique prefix / substring of its id. */
export function pickRun(runs: LoadedRun[], ref: string, where: string): LoadedRun {
  const exact = runs.find((r) => r.id === ref);
  if (exact) return exact;
  const matches = runs.filter((r) => r.id.startsWith(ref) || r.id.includes(ref));
  if (matches.length === 1) return matches[0]!;
  throw new Error(
    matches.length === 0
      ? `no run matches "${ref}" in ${where}`
      : `"${ref}" matches ${matches.length} runs in ${where}; be more specific`,
  );
}

// ---------------------------------------------------------------------------
// FileRunStore: .runs/*.json, the pre-Postgres stand-in
// ---------------------------------------------------------------------------

export class FileRunStore implements RunStore {
  readonly description: string;

  constructor(private readonly runsDir: string) {
    this.description = `files in ${runsDir} (set DATABASE_URL to use Postgres)`;
  }

  async startRun(_ctx: RunContext, runKey: string, startedAt: Date): Promise<RunHandle> {
    const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
    return { id: `${stamp}-${runKey.slice(0, 12)}`, runKey, startedAt, attempt: 1 };
  }

  async finishRun(handle: RunHandle, record: RunRecord): Promise<LoadedRun> {
    mkdirSync(this.runsDir, { recursive: true });
    const path = join(this.runsDir, `${handle.id}.json`);
    writeFileSync(path, JSON.stringify(record, null, 2));
    return { id: handle.id, location: path, record };
  }

  async failRun(): Promise<void> {
    // A file is only written for a finished run; a crash leaves nothing.
  }

  async listRuns(): Promise<LoadedRun[]> {
    if (!existsSync(this.runsDir)) return [];
    return readdirSync(this.runsDir)
      .filter((f) => f.endsWith('.json'))
      .sort() // file names start with an ISO timestamp, so this is chronological
      .map((f) => loadRunFile(join(this.runsDir, f)));
  }

  async findRun(ref: string): Promise<LoadedRun> {
    for (const candidate of [ref, join(this.runsDir, ref), join(this.runsDir, `${ref}.json`)]) {
      if (existsSync(candidate) && candidate.endsWith('.json')) return loadRunFile(candidate);
    }
    return pickRun(await this.listRuns(), ref, this.runsDir);
  }

  async saveComparison({ comparison, gateConfig, baselineHow }: SaveComparisonInput): Promise<string> {
    const outDir = join(this.runsDir, 'comparisons');
    mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const ids = `${comparison.current_run_id}-${comparison.baseline_run_id ?? 'none'}`.replace(/[^a-zA-Z0-9-]/g, '');
    const path = join(outDir, `${stamp}-${ids.slice(-24)}.json`);
    writeFileSync(path, JSON.stringify({ gate_config: gateConfig, baseline_how: baselineHow, ...comparison }, null, 2));
    return path;
  }

  async close(): Promise<void> {}
}

export function loadRunFile(path: string): LoadedRun {
  const record = JSON.parse(readFileSync(path, 'utf8')) as RunRecord;
  return { id: basename(path, '.json'), location: path, record };
}
