/**
 * Per-(case, scorer) transitions between a baseline run and a current run.
 * The join key is case_key and nothing else (plan §4).
 *
 * Only the intersection of the two runs is compared (plan §6). Everything
 * else is reported but never counted as a regression:
 *
 *   added / removed   the case is in only one run, so adding five hard
 *                     cases doesn't read as five regressions
 *   edited            the golden case's content changed between the runs,
 *                     so the two answers are to different questions
 *   excluded          the case errored on either side: an outage is not
 *                     evidence about quality
 */
import type { CaseTransition, RunEvidence, ScoreRowInput } from './types.js';

function indexScores(run: RunEvidence): Map<string, Map<string, ScoreRowInput>> {
  const byCase = new Map<string, Map<string, ScoreRowInput>>();
  for (const row of run.scores) {
    let byScorer = byCase.get(row.case_key);
    if (!byScorer) byCase.set(row.case_key, (byScorer = new Map()));
    byScorer.set(row.scorer, row);
  }
  return byCase;
}

export function computeTransitions(baseline: RunEvidence, current: RunEvidence): CaseTransition[] {
  const baseCases = new Map(baseline.cases.map((c) => [c.case_key, c]));
  const currCases = new Map(current.cases.map((c) => [c.case_key, c]));
  const baseScores = indexScores(baseline);
  const currScores = indexScores(current);
  const scorers = [...new Set([...baseline.scores, ...current.scores].map((s) => s.scorer))].sort();
  const caseKeys = [...new Set([...baseCases.keys(), ...currCases.keys()])].sort();

  const transitions: CaseTransition[] = [];
  for (const case_key of caseKeys) {
    const base = baseCases.get(case_key);
    const curr = currCases.get(case_key);

    for (const scorer of scorers) {
      const before = baseScores.get(case_key)?.get(scorer);
      const after = currScores.get(case_key)?.get(scorer);
      const push = (kind: CaseTransition['kind']) =>
        transitions.push({
          case_key,
          scorer,
          kind,
          before_value: before?.value ?? null,
          after_value: after?.value ?? null,
        });

      // Presence first: a case in only one run is added/removed whatever
      // else is true of it, including having errored on that side.
      if (!base) push('added');
      else if (!curr) push('removed');
      else if (base.content_hash && curr.content_hash && base.content_hash !== curr.content_hash) push('edited');
      else if (base.excluded || curr.excluded) push('excluded');
      // A scorer that only exists on one side (a newly added metric, or a
      // judge that couldn't score this case): nothing to compare against.
      else if (!before) {
        if (after) push('added');
      } else if (!after) push('removed');
      else if (before.passed && !after.passed) push('regression');
      else if (!before.passed && after.passed) push('improvement');
      else push(after.passed ? 'stable_pass' : 'stable_fail');
    }
  }
  return transitions;
}
