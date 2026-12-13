import { describe, expect, it } from 'vitest';
import { compareRuns, computeTransitions, GateConfigSchema, type RunEvidence } from '../src/index.js';

const config = GateConfigSchema.parse({});

/**
 * Builds a run's evidence from a compact spec: `{ key: [schemaOk, categoryOk] }`.
 * `null` marks an excluded (errored) case.
 */
function run(id: string, spec: Record<string, [boolean, boolean] | null>): RunEvidence {
  const cases = Object.entries(spec).map(([case_key, v]) => ({ case_key, excluded: v === null }));
  const scores = Object.entries(spec).flatMap(([case_key, v]) =>
    v === null
      ? []
      : [
          { case_key, scorer: 'schema_valid', value: v[0] ? 1 : 0, passed: v[0], gating: true },
          { case_key, scorer: 'category_exact', value: v[1] ? 1 : 0, passed: v[1], gating: true },
        ],
  );
  return { run_id: id, cases, scores };
}

/** n cases that all pass, keyed c00…, then overrides. */
function suite(n: number, overrides: Record<string, [boolean, boolean] | null> = {}) {
  const spec: Record<string, [boolean, boolean] | null> = {};
  for (let i = 0; i < n; i++) spec[`c${String(i).padStart(2, '0')}`] = [true, true];
  return { ...spec, ...overrides };
}

/** Fail category_exact on the first k cases. */
function categoryFails(k: number): Record<string, [boolean, boolean]> {
  return Object.fromEntries(
    Array.from({ length: k }, (_, i) => [`c${String(i).padStart(2, '0')}`, [true, false] as [boolean, boolean]]),
  );
}

const opts = { config, mustPassKeys: new Set<string>(), confidence: 'exact' as const };

describe('computeTransitions', () => {
  it('classifies flips, steady cases, added, removed and excluded', () => {
    const before = run('b', { a: [true, true], b: [true, false], c: [true, true], gone: [true, true], err: [true, true] });
    const after = run('a', { a: [true, false], b: [true, true], c: [true, true], fresh: [true, true], err: null });
    const kinds = Object.fromEntries(
      computeTransitions(before, after)
        .filter((t) => t.scorer === 'category_exact')
        .map((t) => [t.case_key, t.kind]),
    );
    expect(kinds).toEqual({
      a: 'regression',
      b: 'improvement',
      c: 'stable_pass',
      gone: 'removed',
      fresh: 'added',
      err: 'excluded',
    });
  });
});

describe('compareRuns — the verdict matrix', () => {
  it('passes when nothing moved', () => {
    const r = compareRuns(run('b', suite(45)), run('a', suite(45)), opts);
    expect(r.verdict).toBe('pass');
    expect(r.comparable_cases).toBe(45);
    expect(r.reason).toMatch(/no gating scorer moved/);
  });

  it('passes a drop inside the noise band (one flip on 45 cases = −2.2pp)', () => {
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, categoryFails(1))), opts);
    expect(r.verdict).toBe('pass');
  });

  it('warns on a drop between the bands that is not significant (2 flips = −4.4pp, p = 0.5)', () => {
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, categoryFails(2))), opts);
    expect(r.verdict).toBe('warn');
    expect(r.reason).toMatch(/not distinguishable from noise/);
  });

  it('fails a drop between the bands when McNemar says it is real', () => {
    // 100 cases: 6 one-way flips is −6pp (between 3 and 8) with p ≈ 0.03.
    const r = compareRuns(run('b', suite(100)), run('a', suite(100, categoryFails(6))), opts);
    expect(r.scorers.find((s) => s.scorer === 'category_exact')!.p_value).toBeLessThan(0.05);
    expect(r.verdict).toBe('fail');
    expect(r.reason).toMatch(/significant drop/);
  });

  it('fails a drop of 8pp or more whatever the p-value (a policy claim)', () => {
    // 4 flips on 45 = −8.9pp, p = 0.125: not significant, still a fail.
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, categoryFails(4))), opts);
    expect(r.scorers.find((s) => s.scorer === 'category_exact')!.p_value).toBeGreaterThan(0.05);
    expect(r.verdict).toBe('fail');
  });

  it('fails when any must-pass case regresses, even inside the noise band', () => {
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, categoryFails(1))), {
      ...opts,
      mustPassKeys: new Set(['c00']),
    });
    expect(r.verdict).toBe('fail');
    expect(r.reason).toMatch(/must-pass case regressed: c00/);
  });

  it('fails when schema_valid is below 100%, even if the baseline was just as bad', () => {
    const bad = { c00: [false, false] as [boolean, boolean] };
    const r = compareRuns(run('b', suite(45, bad)), run('a', suite(45, bad)), opts);
    expect(r.verdict).toBe('fail');
    expect(r.reason).toMatch(/schema_valid failed on 1 of 45/);
  });

  it('counts improvements without failing', () => {
    const r = compareRuns(run('b', suite(45, categoryFails(5))), run('a', suite(45)), opts);
    expect(r.verdict).toBe('pass');
    expect(r.scorers.find((s) => s.scorer === 'category_exact')!.improvements).toBe(5);
  });
});

describe('compareRuns — what must never count as a regression', () => {
  it('ignores added and removed cases: five new hard failing cases are not a drop', () => {
    const newHardCases = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`new${i}`, [true, false] as [boolean, boolean]]),
    );
    const r = compareRuns(run('b', suite(40)), run('a', { ...suite(40), ...newHardCases }), opts);
    expect(r.verdict).toBe('pass');
    expect(r.comparable_cases).toBe(40);
    expect(r.counts.added).toBe(5);
  });

  it('excludes errored cases instead of failing them', () => {
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, { c00: null, c01: null })), opts);
    expect(r.verdict).toBe('pass');
    expect(r.counts.excluded).toBe(2);
    expect(r.comparable_cases).toBe(43);
  });

  it('reports an infrastructure failure, with no verdict, when over 10% of cases errored', () => {
    const errored = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`c0${i}`, null]));
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, errored)), opts);
    expect(r.status).toBe('infra_failed');
    expect(r.verdict).toBeNull();
  });
});

describe('compareRuns — baseline confidence', () => {
  it('caps a fail at warn when the baseline is degraded, and says why', () => {
    const r = compareRuns(run('b', suite(45)), run('a', suite(45, categoryFails(6))), {
      ...opts,
      confidence: 'degraded',
      configDrift: { model: { baseline: 'gpt-4o-mini', current: 'gemini-3.5-flash-lite' } },
    });
    expect(r.verdict).toBe('warn');
    expect(r.reason).toMatch(/capped at warn: the baseline differs in model/);
  });

  it('passes with no baseline, and says this run becomes one', () => {
    const r = compareRuns(null, run('a', suite(45)), { ...opts, confidence: 'none' });
    expect(r.verdict).toBe('pass');
    expect(r.reason).toMatch(/this run becomes one/);
  });

  it('still applies absolute checks with no baseline', () => {
    const r = compareRuns(null, run('a', suite(45, { c00: [false, false] })), { ...opts, confidence: 'none' });
    expect(r.verdict).toBe('fail');
  });
});

describe('compareRuns — purity', () => {
  it('re-deciding the same evidence gives an identical comparison', () => {
    const b = run('b', suite(45));
    const a = run('a', suite(45, categoryFails(3)));
    expect(compareRuns(b, a, opts)).toEqual(compareRuns(b, a, opts));
  });

  it('retuning a threshold changes the verdict with no new runs (plan §1)', () => {
    const b = run('b', suite(45));
    const a = run('a', suite(45, categoryFails(2))); // −4.4pp
    expect(compareRuns(b, a, opts).verdict).toBe('warn');
    const looser = GateConfigSchema.parse({ warn_drop_pp: 5, fail_drop_pp: 10 });
    expect(compareRuns(b, a, { ...opts, config: looser }).verdict).toBe('pass');
  });
});

describe('comparing across dataset versions (intersection only)', () => {
  /** Attach a content hash to some cases of a run. */
  function withHashes(evidence: RunEvidence, hashes: Record<string, string>): RunEvidence {
    return { ...evidence, cases: evidence.cases.map((c) => ({ ...c, content_hash: hashes[c.case_key] })) };
  }

  it('marks a case whose golden content changed as edited, never as a regression', () => {
    const before = withHashes(run('b', { a: [true, true], b: [true, true] }), { a: 'h1', b: 'h2' });
    const after = withHashes(run('a', { a: [true, false], b: [true, false] }), { a: 'h1', b: 'h2-relabelled' });
    const kinds = Object.fromEntries(
      computeTransitions(before, after)
        .filter((t) => t.scorer === 'category_exact')
        .map((t) => [t.case_key, t.kind]),
    );
    expect(kinds).toEqual({ a: 'regression', b: 'edited' });
  });

  it('treats a case as unchanged when either side has no hash (it cannot tell)', () => {
    const before = run('b', { a: [true, true] });
    const after = withHashes(run('a', { a: [true, false] }), { a: 'h1' });
    expect(computeTransitions(before, after).find((t) => t.scorer === 'category_exact')!.kind).toBe('regression');
  });

  it('decides on the shared, unchanged cases and counts the rest on their own line', () => {
    const baseHashes = Object.fromEntries(Object.keys(suite(40)).map((k) => [k, `h-${k}`]));
    const before = withHashes(run('b', suite(40)), baseHashes);
    // 15 new cases, all failing; 3 old cases relabelled; 2 removed.
    const newCases = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`new${i}`, [true, false] as [boolean, boolean]]));
    const spec = { ...suite(38), ...newCases, c00: [true, false] as [boolean, boolean] };
    const currHashes = { ...baseHashes, c00: 'edited', c01: 'edited', c02: 'edited' };
    const after = withHashes(run('a', spec), currHashes);

    const r = compareRuns(before, after, opts);
    expect(r.verdict).toBe('pass');
    expect(r.counts).toEqual({ added: 15, removed: 2, edited: 3, excluded: 0 });
    expect(r.comparable_cases).toBe(35);
  });

  it('counts a shared case with a scorer row on only one side as neither added nor removed', () => {
    const before = run('b', suite(3));
    const after = run('a', suite(3));
    const latency = { case_key: 'c00', scorer: 'latency', value: 1, passed: true, gating: false };
    const r = compareRuns({ ...before, scores: [...before.scores, latency] }, after, opts);
    expect(r.counts.added).toBe(0);
    expect(r.counts.removed).toBe(0);
  });
});
