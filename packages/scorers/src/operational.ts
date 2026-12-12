/**
 * latency: the operational scorer (plan §12). Non-gating: a slow provider
 * afternoon must never block a prompt change, but the report should still
 * show when a prompt makes answers slower.
 *
 * Per case, it passes when the call came back within the budget. The value
 * is budget / latency, capped at 1, so it shrinks smoothly as a call gets
 * slower. The run-level p95 is printed by `evalctl run`.
 *
 * A cache hit took no time to produce, so it has no latency to measure: the
 * case is left out of this scorer instead of scored as instant.
 */
import type { EmailTriage } from '@regression-gate/core';
import { DETERMINISTIC_SCORERS } from './deterministic.js';
import { ScoreUnavailableError, type Scorer } from './scorer.js';

export const LATENCY_BUDGET_MS = 5000;

export const latency: Scorer<EmailTriage> = {
  name: 'latency',
  version: `1.0.0+budget.${LATENCY_BUDGET_MS}`,
  kind: 'operational',
  gating: false,
  threshold: 1,
  async score({ meta }) {
    if (meta.cacheHit) throw new ScoreUnavailableError('cache hit: no latency measured');
    const ms = Math.max(meta.latencyMs, 1);
    return { value: Math.min(1, LATENCY_BUDGET_MS / ms), rawValue: meta.latencyMs };
  },
};

/** The 95th-percentile latency over measured (non-cached) calls, nearest-rank. null when nothing was measured. */
export function p95(latenciesMs: number[]): number | null {
  if (latenciesMs.length === 0) return null;
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1]!;
}

/**
 * Every scorer that needs no model call. These are recomputed from a run's
 * stored outputs whenever a run is read, so they never make two runs
 * incomparable. Only the judge does that.
 */
export const LOCAL_SCORERS: Scorer<EmailTriage>[] = [...DETERMINISTIC_SCORERS, latency];
