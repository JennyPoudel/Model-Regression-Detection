/**
 * The comparator: two runs' stored evidence in, a verdict out (plan §6).
 *
 * Policy and significance are separate axes and the gate is their product:
 *
 *   Δ on a gating scorer          verdict
 *   ───────────────────────────   ─────────────────────────────────────
 *   Δ > −warn                     pass   (inside the noise band)
 *   −fail < Δ ≤ −warn             warn,  or fail if McNemar p < alpha
 *   Δ ≤ −fail                     fail   (a policy claim, not a statistical one)
 *   a must-pass case regressed    fail   (statistics are irrelevant)
 *   a require_perfect scorer < 100%  fail
 *
 * Then: a degraded baseline caps the verdict at warn, and too many excluded
 * cases means an infrastructure failure, with no quality verdict at all.
 *
 * Pure: no I/O, no clock, no randomness except a seeded bootstrap.
 */
import { mcnemarExact, pairedBootstrapInterval, wilsonInterval, type Interval } from './stats.js';
import { computeTransitions } from './transitions.js';
import type { GateConfig } from './config.js';
import type { BaselineConfidence, CaseTransition, RunEvidence, Verdict } from './types.js';

export interface ScorerStats {
  scorer: string;
  gating: boolean;
  /** Comparable cases: scored on both sides, excluded on neither. */
  n: number;
  baseline_pass_rate: number;
  current_pass_rate: number;
  /** Change in pass rate, in percentage points. */
  delta_pp: number;
  /** Paired-bootstrap 95% interval on delta_pp. */
  delta_ci_pp: Interval;
  /** Wilson 95% interval on the current pass rate, in percentage points. */
  current_ci_pp: Interval;
  /** McNemar exact, on pass/fail flips. */
  p_value: number;
  test: 'mcnemar_exact';
  regressions: number;
  improvements: number;
}

export interface Finding {
  verdict: Verdict;
  message: string;
}

export interface Comparison {
  /** infra_failed: too many errored cases to say anything about quality. */
  status: 'decided' | 'infra_failed';
  verdict: Verdict | null;
  /** The one sentence for the PR comment and Slack. */
  reason: string;
  findings: Finding[];
  baseline_run_id: string | null;
  current_run_id: string;
  confidence: BaselineConfidence;
  comparable_cases: number;
  counts: { added: number; removed: number; edited: number; excluded: number };
  scorers: ScorerStats[];
  transitions: CaseTransition[];
  config_drift: Record<string, { baseline: unknown; current: unknown }>;
}

export interface CompareOptions {
  config: GateConfig;
  /** case_keys tagged must-pass in the current dataset. */
  mustPassKeys: ReadonlySet<string>;
  confidence: BaselineConfidence;
  /** Everything that differs between the runs besides the prompt (plan §6). */
  configDrift?: Record<string, { baseline: unknown; current: unknown }>;
}

const SEVERITY: Record<Verdict, number> = { pass: 0, warn: 1, fail: 2 };
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pp = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}pp`;

function worst(findings: Finding[]): Verdict {
  return findings.reduce<Verdict>((v, f) => (SEVERITY[f.verdict] > SEVERITY[v] ? f.verdict : v), 'pass');
}

function scorerStats(
  scorer: string,
  gating: boolean,
  transitions: CaseTransition[],
  config: GateConfig,
): ScorerStats {
  const paired = transitions.filter(
    (t) => t.scorer === scorer && ['regression', 'improvement', 'stable_pass', 'stable_fail'].includes(t.kind),
  );
  const n = paired.length;
  const passedBefore = paired.filter((t) => t.kind === 'stable_pass' || t.kind === 'regression').length;
  const passedAfter = paired.filter((t) => t.kind === 'stable_pass' || t.kind === 'improvement').length;
  const regressions = paired.filter((t) => t.kind === 'regression').length;
  const improvements = paired.filter((t) => t.kind === 'improvement').length;

  const baselineRate = n ? passedBefore / n : 0;
  const currentRate = n ? passedAfter / n : 0;
  const pairs = paired.map((t) => {
    const before = t.kind === 'stable_pass' || t.kind === 'regression' ? 1 : 0;
    const after = t.kind === 'stable_pass' || t.kind === 'improvement' ? 1 : 0;
    return [before, after] as const;
  });
  const [lo, hi] = pairedBootstrapInterval(pairs, { seed: config.bootstrap_seed });
  const [wlo, whi] = wilsonInterval(passedAfter, n);

  return {
    scorer,
    gating,
    n,
    baseline_pass_rate: baselineRate,
    current_pass_rate: currentRate,
    delta_pp: (currentRate - baselineRate) * 100,
    delta_ci_pp: [lo * 100, hi * 100],
    current_ci_pp: [wlo * 100, whi * 100],
    p_value: mcnemarExact(regressions, improvements),
    test: 'mcnemar_exact',
    regressions,
    improvements,
  };
}

/** Checks that need no baseline: a require_perfect scorer must pass every scored case. */
function absoluteFindings(current: RunEvidence, config: GateConfig): Finding[] {
  const findings: Finding[] = [];
  for (const name of config.require_perfect) {
    const rows = current.scores.filter((s) => s.scorer === name);
    const failed = rows.filter((s) => !s.passed);
    if (failed.length > 0) {
      findings.push({
        verdict: 'fail',
        message: `${name} failed on ${failed.length} of ${rows.length} cases; it must pass on every case`,
      });
    }
  }
  return findings;
}

export function compareRuns(
  baseline: RunEvidence | null,
  current: RunEvidence,
  options: CompareOptions,
): Comparison {
  const { config } = options;
  const configDrift = options.configDrift ?? {};
  const excludedNow = current.cases.filter((c) => c.excluded).length;
  const base = {
    baseline_run_id: baseline?.run_id ?? null,
    current_run_id: current.run_id,
    config_drift: configDrift,
  };

  // An infrastructure problem, reported as one, never as a quality verdict.
  const excludedFraction = current.cases.length ? excludedNow / current.cases.length : 0;
  if (excludedFraction > config.max_excluded_fraction) {
    return {
      ...base,
      status: 'infra_failed',
      verdict: null,
      reason:
        `${excludedNow} of ${current.cases.length} cases errored (more than ` +
        `${pct(config.max_excluded_fraction)}), so this run says nothing about quality — rerun it`,
      findings: [],
      confidence: options.confidence,
      comparable_cases: 0,
      counts: { added: 0, removed: 0, edited: 0, excluded: excludedNow },
      scorers: [],
      transitions: [],
    };
  }

  const absolute = absoluteFindings(current, config);

  if (!baseline || options.confidence === 'none') {
    const verdict = worst(absolute);
    return {
      ...base,
      status: 'decided',
      verdict,
      reason: absolute[0]?.message ?? 'no comparable baseline; this run becomes one',
      findings: absolute,
      confidence: 'none',
      comparable_cases: 0,
      counts: { added: current.cases.length - excludedNow, removed: 0, edited: 0, excluded: excludedNow },
      scorers: [],
      transitions: [],
    };
  }

  const transitions = computeTransitions(baseline, current);
  const gatingByScorer = new Map<string, boolean>();
  for (const row of [...baseline.scores, ...current.scores]) gatingByScorer.set(row.scorer, row.gating);
  const scorers = [...gatingByScorer.keys()]
    .sort()
    .map((name) => scorerStats(name, gatingByScorer.get(name)!, transitions, config));

  const findings: Finding[] = [...absolute];

  for (const s of scorers.filter((x) => x.gating && x.n > 0)) {
    const move = `${s.scorer} ${pct(s.baseline_pass_rate)} → ${pct(s.current_pass_rate)} (Δ ${pp(s.delta_pp)}, McNemar p = ${s.p_value.toFixed(2)})`;
    if (s.delta_pp <= -config.fail_drop_pp) {
      findings.push({ verdict: 'fail', message: `${move}: a drop of ${config.fail_drop_pp}pp or more` });
    } else if (s.delta_pp <= -config.warn_drop_pp) {
      findings.push(
        s.p_value < config.alpha
          ? { verdict: 'fail', message: `${move}: a significant drop` }
          : { verdict: 'warn', message: `${move}: a drop, but not distinguishable from noise at n = ${s.n}` },
      );
    }
  }

  const brokenMustPass = [
    ...new Set(
      transitions
        .filter((t) => t.kind === 'regression' && gatingByScorer.get(t.scorer) && options.mustPassKeys.has(t.case_key))
        .map((t) => t.case_key),
    ),
  ];
  if (brokenMustPass.length > 0) {
    findings.push({
      verdict: 'fail',
      message: `${brokenMustPass.length} must-pass case${brokenMustPass.length > 1 ? 's' : ''} regressed: ${brokenMustPass.join(', ')}`,
    });
  }

  // Most severe finding first, so findings[0] is the reason.
  findings.sort((a, b) => SEVERITY[b.verdict] - SEVERITY[a.verdict]);

  let verdict = worst(findings);
  let capNote = '';
  if (options.confidence === 'degraded' && verdict === 'fail') {
    // The delta may be measuring a model/judge/scorer change, not the
    // prompt, so it can warn but never block (plan §6, step 4).
    verdict = 'warn';
    capNote = ` (capped at warn: the baseline differs in ${Object.keys(configDrift).join(', ') || 'configuration'})`;
  }

  const baseKeys = new Set(baseline.cases.map((c) => c.case_key));
  const currKeys = new Set(current.cases.map((c) => c.case_key));
  const caseKind = (kind: CaseTransition['kind']) =>
    new Set(transitions.filter((t) => t.kind === kind).map((t) => t.case_key)).size;
  const comparable = new Set(
    transitions
      .filter((t) => ['regression', 'improvement', 'stable_pass', 'stable_fail'].includes(t.kind))
      .map((t) => t.case_key),
  ).size;

  const headline = scorers.find((s) => s.gating && s.scorer !== 'schema_valid') ?? scorers[0];
  const steady = headline
    ? `${headline.scorer} ${pct(headline.baseline_pass_rate)} → ${pct(headline.current_pass_rate)} on ${comparable} comparable cases; no gating scorer moved beyond the noise band`
    : 'no gating scorers to compare';

  return {
    ...base,
    status: 'decided',
    verdict,
    reason: findings[0] ? findings[0].message + capNote : steady,
    findings,
    confidence: options.confidence,
    comparable_cases: comparable,
    counts: {
      // From case presence, not from transitions: a shared case can have a
      // scorer row on only one side (latency skips cache hits) without the
      // case itself being added or removed.
      added: current.cases.filter((c) => !baseKeys.has(c.case_key)).length,
      removed: baseline.cases.filter((c) => !currKeys.has(c.case_key)).length,
      edited: caseKind('edited'),
      excluded: caseKind('excluded'),
    },
    scorers,
    transitions,
  };
}
