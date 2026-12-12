import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadJudgeFile } from '@regression-gate/core';
import { buildJudgeMessages, buildJudgeSystem, judgeSummary } from '../src/judge.js';
import { InMemoryCache } from '../src/cache.js';
import { FakeModelClient, instantSleep } from './fakes.js';

const JUDGE = loadJudgeFile(
  fileURLToPath(new URL('../../../judges/summary-relevance/v1.yaml', import.meta.url)),
).config;

const REQUEST = {
  input: { subject: 'Refund please', body: 'You billed me twice for March. I want one charge back.' },
  reference: 'Customer was billed twice for March and wants one charge refunded.',
  candidate: 'Customer was double-billed in March and wants a refund for one charge.',
};

describe('buildJudgeSystem', () => {
  it('renders every rubric anchor, highest first, with its worked example', () => {
    const system = buildJudgeSystem(JUDGE);
    const positions = [5, 4, 3, 2, 1].map((s) => system.indexOf(`\n${s} — `));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    for (const anchor of JUDGE.rubric) expect(system).toContain(anchor.example.candidate);
    expect(system).toContain('VIOLATION LABELS: wrong_fact');
  });

  it('is identical across calls, so judgements stay cached', () => {
    expect(buildJudgeSystem(JUDGE)).toBe(buildJudgeSystem(JUDGE));
  });
});

describe('buildJudgeMessages', () => {
  it('sends the email, reference and candidate, and never a category', () => {
    const [message] = buildJudgeMessages(REQUEST);
    expect(message!.content).toContain(REQUEST.input.body);
    expect(message!.content).toContain(`REFERENCE: ${REQUEST.reference}`);
    expect(message!.content).toContain(`CANDIDATE: ${REQUEST.candidate}`);
    expect(message!.content).not.toMatch(/category|billing|technical|account|general/i);
  });
});

describe('judgeSummary', () => {
  it('returns the typed score and drops violation labels the rubric does not define', async () => {
    const client = new FakeModelClient(() => ({
      object: { score: 4, rationale: 'Loses the month.', violations: ['vague', 'made_up_label'] },
    }));
    const result = await judgeSummary(JUDGE, REQUEST, { cache: new InMemoryCache(), client, sleep: instantSleep });

    expect(result.data).toEqual({ score: 4, rationale: 'Loses the month.', violations: ['vague'] });
    expect(client.requests[0]!.model).toBe(JUDGE.model.id);
    expect(client.requests[0]!.temperature).toBe(0);
  });

  it('is served from the cache the second time', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ object: { score: 5, rationale: 'Same meaning.', violations: [] } }));
    await judgeSummary(JUDGE, REQUEST, { cache, client, sleep: instantSleep });
    const second = await judgeSummary(JUDGE, REQUEST, { cache, client, sleep: instantSleep });
    expect(second.cacheHit).toBe(true);
    expect(client.calls).toBe(1);
  });

  it('rejects a score outside 1..5 as a schema violation, not a valid judgement', async () => {
    const client = new FakeModelClient(() => ({ schemaViolation: { rawText: '{"score": 7}' } }));
    const result = await judgeSummary(JUDGE, REQUEST, { cache: new InMemoryCache(), client, sleep: instantSleep });
    expect(result.parseOk).toBe(false);
    expect(result.data).toBeNull();
  });
});
