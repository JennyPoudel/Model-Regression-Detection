/**
 * The scorer contract (plan §12). Every scorer, whether deterministic, an
 * LLM judge or operational, projects into the same shape: a value in
 * [0, 1] plus its own pass/fail threshold. That's what lets the comparator
 * treat a scorer it has never seen exactly like the ones it was written
 * for (plan Decision 03): it only ever looks at `passed` flipping.
 */
import type { EmailInput, EmailTriage } from '@regression-gate/core';

export type ScorerKind = 'deterministic' | 'llm_judge' | 'operational';

export interface ScoreContext<TOut> {
  input: EmailInput;
  expected: EmailTriage;
  /** null when the model's answer failed the schema (parseOk false). */
  output: TOut | null;
  meta: {
    parseOk: boolean;
    latencyMs: number;
    promptTokens: number;
    completionTokens: number;
  };
}

export interface ScoreValue {
  /** Normalised to [0, 1]. Higher is always better. */
  value: number;
  /** The scorer's own unit before normalising: a 1–5 rating, milliseconds, tokens. */
  rawValue?: number;
  /** Why: a judge's reasoning, shown next to the case in the diff report. */
  rationale?: string;
}

export interface Scorer<TOut> {
  name: string;
  /** Bump on any change to scoring logic: it changes suite_version, and so run_key. */
  version: string;
  kind: ScorerKind;
  /** Can failing this scorer block a merge? */
  gating: boolean;
  /** A case passes iff value >= threshold. */
  threshold: number;
  score(ctx: ScoreContext<TOut>): Promise<ScoreValue>;
}

/** One row of the narrow `scores` table (plan §5), keyed by (case_key, scorer). */
export interface ScoreRow {
  case_key: string;
  scorer: string;
  scorer_version: string;
  value: number;
  raw_value: number | null;
  passed: boolean;
  gating: boolean;
  rationale: string | null;
}
