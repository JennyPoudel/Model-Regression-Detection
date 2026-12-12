/**
 * The test runner (plan §12, "Runner" box in the architecture diagram):
 * takes a prompt version and a golden dataset, runs every case through the
 * classifier, and collects the raw results.
 *
 * Two safety mechanisms live here, both because this loop is the one place
 * in the system that can spend real money in a tight loop:
 *
 *   - CONCURRENCY LIMIT. Cases run in parallel, but only up to `concurrency`
 *     at once (default 8) — enough to be fast, not so many that a retry
 *     storm on one case starves the others or trips the provider's rate
 *     limit.
 *   - COST CAP. Every result carries its own cost; once the running total
 *     crosses `maxCostUsd`, every case still waiting is skipped rather than
 *     run. This is the backstop against a bug turning into a surprise bill.
 *
 * This is Day 2-3's version of what will become the `case_results` table
 * once Postgres exists (Day 5) — the shape here is deliberately close to
 * that table's columns.
 */
import pLimit from 'p-limit';
import type { LoadedDatasetCase, PromptConfig } from '@regression-gate/core';
import { classifyEmail } from './classifier.js';
import type { GatewayCallResult, GatewayOptions } from './gateway.js';

export interface CaseRunResult {
  case_key: string;
  /** Validated output. null when parse_ok is false or the case errored. */
  output: unknown | null;
  /** What the model produced, as text. Needed to re-score under a new judge (plan Decision 04). */
  raw_output: string | null;
  /**
   * false with no `error` means the model answered but violated the schema.
   * That's a scoreable failure for schema_valid, not an exclusion.
   */
  parse_ok: boolean;
  cacheHit: boolean;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  retries: number;
  error?: string;
}

export interface RunSummary {
  results: CaseRunResult[];
  totalCostUsd: number;
  cacheHitRate: number;
  /** Infrastructure failures: these cases are excluded from comparison. */
  errorCount: number;
  /** The model answered but violated the schema: these count as failures. */
  parseFailureCount: number;
  abortedOnCostCap: boolean;
}

export interface RunOptions extends GatewayOptions {
  concurrency?: number;
  maxCostUsd?: number;
  onProgress?: (result: CaseRunResult, index: number, total: number) => void;
}

export async function runDataset(
  prompt: PromptConfig,
  cases: LoadedDatasetCase[],
  options: RunOptions,
): Promise<RunSummary> {
  const limit = pLimit(options.concurrency ?? 8);
  const maxCostUsd = options.maxCostUsd ?? Number.POSITIVE_INFINITY;

  // One coalescing map for the whole run: if two cases render to the same
  // request (see gateway.ts step 2), the second waits on the first's
  // in-flight promise instead of starting a redundant network call.
  const inFlight = options.inFlight ?? new Map<string, Promise<GatewayCallResult<unknown>>>();

  let runningCostUsd = 0;
  let abortedOnCostCap = false;

  const tasks = cases.map((entry, index) =>
    limit(async (): Promise<CaseRunResult> => {
      // Cases already in flight when the cap trips are allowed to finish
      // (killing an in-flight request doesn't refund it); only cases that
      // haven't started yet are skipped.
      if (abortedOnCostCap) {
        const skipped: CaseRunResult = {
          case_key: entry.case.case_key,
          output: null,
          raw_output: null,
          parse_ok: false,
          cacheHit: false,
          latencyMs: 0,
          promptTokens: 0,
          completionTokens: 0,
          costUsd: 0,
          retries: 0,
          error: 'skipped: run aborted after exceeding --max-cost',
        };
        options.onProgress?.(skipped, index, cases.length);
        return skipped;
      }

      const result = await classifyEmail(prompt, entry.case.input, { ...options, inFlight });

      runningCostUsd += result.costUsd;
      if (runningCostUsd > maxCostUsd) abortedOnCostCap = true;

      const caseResult: CaseRunResult = {
        case_key: entry.case.case_key,
        output: result.data,
        raw_output: result.rawOutput,
        parse_ok: result.parseOk,
        cacheHit: result.cacheHit,
        latencyMs: result.latencyMs,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        costUsd: result.costUsd,
        retries: result.retries,
        error: result.error,
      };

      options.onProgress?.(caseResult, index, cases.length);
      return caseResult;
    }),
  );

  const results = await Promise.all(tasks);

  const totalCostUsd = results.reduce((sum, r) => sum + r.costUsd, 0);
  const cacheHits = results.filter((r) => r.cacheHit).length;
  const errorCount = results.filter((r) => r.error).length;
  const parseFailureCount = results.filter((r) => !r.error && !r.parse_ok).length;

  return {
    results,
    totalCostUsd,
    cacheHitRate: results.length ? cacheHits / results.length : 0,
    errorCount,
    parseFailureCount,
    abortedOnCostCap,
  };
}
