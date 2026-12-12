/**
 * The decision plane's inputs. These are deliberately its own minimal
 * shapes, not imports from runner or scorers: the comparator reads stored
 * rows and nothing else (plan §12).
 */

/** The fields of a score row the comparator needs. */
export interface ScoreRowInput {
  case_key: string;
  scorer: string;
  value: number;
  passed: boolean;
  gating: boolean;
}

/** One run's stored evidence. */
export interface RunEvidence {
  run_id: string;
  /** Every case the run attempted. excluded = an infrastructure error, so no evidence either way. */
  cases: ReadonlyArray<{ case_key: string; excluded: boolean }>;
  scores: ReadonlyArray<ScoreRowInput>;
}

/** How trustworthy the baseline is (plan §6, resolveBaseline). */
export type BaselineConfidence = 'exact' | 'degraded' | 'none';

export type Verdict = 'pass' | 'warn' | 'fail';

export type TransitionKind =
  | 'regression'
  | 'improvement'
  | 'stable_pass'
  | 'stable_fail'
  | 'added'
  | 'removed'
  | 'excluded';

export interface CaseTransition {
  case_key: string;
  scorer: string;
  kind: TransitionKind;
  before_value: number | null;
  after_value: number | null;
}
