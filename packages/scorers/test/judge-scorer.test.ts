import { describe, expect, it } from 'vitest';
import type { DatasetCase } from '@regression-gate/core';
import {
  createSummaryRelevanceScorer,
  latency,
  LOCAL_SCORERS,
  normaliseJudgeScore,
  p95,
  ScoreUnavailableError,
  scoreRun,
  suiteVersion,
  type JudgeFn,
  type ScorableResult,
} from '../src/index.js';

const golden: DatasetCase = {
  case_key: 'billing-x-001',
  input: { subject: 'Refund', body: 'billed twice' },
  expected: { category: 'billing', summary: 'Customer was billed twice and wants one charge refunded.' },
  difficulty: 'easy',
  tags: [],
  notes: 'fixture',
  added_in: '2026-12-12',
  source: 'handwritten',
};
const cases = new Map([[golden.case_key, golden]]);
const HASH = 'a'.repeat(64);

function result(overrides: Partial<ScorableResult> = {}): ScorableResult {
  return {
    case_key: 'billing-x-001',
    output: { category: 'technical', summary: 'Customer was double billed and wants a refund.' },
    parse_ok: true,
    cacheHit: false,
    latencyMs: 1200,
    promptTokens: 400,
    completionTokens: 30,
    ...overrides,
  };
}

describe('summary_relevance', () => {
  it('maps the 1..5 rating onto [0, 1], so threshold 0.75 means "4 or better"', () => {
    expect([1, 2, 3, 4, 5].map(normaliseJudgeScore)).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it('passes the email, reference and candidate to the judge, and keeps score, raw score and rationale', async () => {
    const calls: Parameters<JudgeFn>[0][] = [];
    const judge: JudgeFn = async (call) => {
      calls.push(call);
      return { score: 4, rationale: 'Loses that it was one charge.', violations: ['vague'] };
    };
    const scorer = createSummaryRelevanceScorer({ judge, judgeHash: HASH, gating: true });
    const [row] = await scoreRun([result()], cases, [scorer]);

    expect(calls).toEqual([
      {
        input: golden.input,
        reference: golden.expected.summary,
        candidate: 'Customer was double billed and wants a refund.',
      },
    ]);
    expect(row).toMatchObject({ value: 0.75, raw_value: 4, passed: true, gating: true });
    expect(row!.rationale).toBe('Loses that it was one charge. [vague]');
  });

  it('is judged on the summary alone: a wrong category does not reach the judge', async () => {
    const judge: JudgeFn = async (call) => {
      expect(JSON.stringify(call)).not.toContain('technical');
      return { score: 5, rationale: 'Same meaning.', violations: [] };
    };
    await scoreRun([result()], cases, [createSummaryRelevanceScorer({ judge, judgeHash: HASH, gating: true })]);
  });

  it('scores a schema violation 0 without calling the judge', async () => {
    let called = false;
    const judge: JudgeFn = async () => {
      called = true;
      return { score: 5, rationale: '', violations: [] };
    };
    const [row] = await scoreRun([result({ output: null, parse_ok: false })], cases, [
      createSummaryRelevanceScorer({ judge, judgeHash: HASH, gating: true }),
    ]);
    expect(called).toBe(false);
    expect(row).toMatchObject({ value: 0, passed: false });
  });

  it('leaves a case out, not failed, when the judge is unavailable', async () => {
    const judge: JudgeFn = async () => {
      throw new ScoreUnavailableError('judge provider error: 503');
    };
    const unavailable: string[] = [];
    const rows = await scoreRun([result()], cases, [createSummaryRelevanceScorer({ judge, judgeHash: HASH, gating: true })], {
      onUnavailable: (key, scorer, reason) => unavailable.push(`${key}/${scorer}: ${reason}`),
    });
    expect(rows).toEqual([]);
    expect(unavailable).toEqual(['billing-x-001/summary_relevance: judge provider error: 503']);
  });

  it('puts the judge hash in its version, so changing the judge changes suite_version', () => {
    const judge: JudgeFn = async () => ({ score: 5, rationale: '', violations: [] });
    const a = createSummaryRelevanceScorer({ judge, judgeHash: HASH, gating: true });
    const b = createSummaryRelevanceScorer({ judge, judgeHash: 'b'.repeat(64), gating: true });
    expect(a.version).not.toBe(b.version);
    expect(suiteVersion([...LOCAL_SCORERS, a])).not.toBe(suiteVersion([...LOCAL_SCORERS, b]));
  });
});

describe('latency', () => {
  it('passes inside the budget and shrinks smoothly past it', async () => {
    const fast = await scoreRun([result({ latencyMs: 800 })], cases, [latency]);
    const slow = await scoreRun([result({ latencyMs: 10_000 })], cases, [latency]);
    expect(fast[0]).toMatchObject({ value: 1, raw_value: 800, passed: true, gating: false });
    expect(slow[0]).toMatchObject({ value: 0.5, raw_value: 10_000, passed: false });
  });

  it('gives a cache hit no row: nothing was measured', async () => {
    expect(await scoreRun([result({ cacheHit: true, latencyMs: 0 })], cases, [latency])).toEqual([]);
  });

  it('computes a nearest-rank p95', () => {
    expect(p95([])).toBeNull();
    expect(p95(Array.from({ length: 20 }, (_, i) => i + 1))).toBe(19);
    expect(p95([300])).toBe(300);
  });
});

describe('scoreRun concurrency', () => {
  it('scores cases in parallel but returns rows in input order', async () => {
    const many = new Map(
      Array.from({ length: 6 }, (_, i) => {
        const key = `billing-x-00${i}`;
        return [key, { ...golden, case_key: key }] as const;
      }),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const judge: JudgeFn = async (call) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Later cases finish first.
      await new Promise((r) => setTimeout(r, 30 - call.candidate.length));
      inFlight--;
      return { score: 5, rationale: '', violations: [] };
    };
    const results = [...many.keys()].map((key, i) => result({ case_key: key, output: { category: 'billing', summary: 'x'.repeat(i + 1) } }));
    const rows = await scoreRun(results, many, [createSummaryRelevanceScorer({ judge, judgeHash: HASH, gating: false })], {
      concurrency: 3,
    });
    expect(rows.map((r) => r.case_key)).toEqual([...many.keys()]);
    expect(maxInFlight).toBe(3);
  });
});
