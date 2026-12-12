import { describe, expect, it } from 'vitest';
import type { LoadedDatasetCase, PromptConfig } from '@regression-gate/core';
import { runDataset } from '../src/runner.js';
import { InMemoryCache } from '../src/cache.js';
import { FakeModelClient, instantSleep } from './fakes.js';

const PROMPT: PromptConfig = {
  slug: 'email-classifier',
  semver: '1.0.0',
  model: { provider: 'openai', id: 'gpt-4o-mini-2024-07-18', temperature: 0, seed: 7 },
  output_schema: 'EmailTriage',
  system: 'classify the email',
  few_shot: [],
};

function makeCases(count: number): LoadedDatasetCase[] {
  return Array.from({ length: count }, (_, i) => ({
    case: {
      case_key: `fixture-case-${i}`,
      input: { subject: `subject ${i}`, body: `body ${i}` },
      expected: { category: 'general', summary: 'expected summary' },
      difficulty: 'easy' as const,
      tags: [],
      notes: 'fixture',
      added_in: '2026-09-16',
      source: 'handwritten' as const,
    },
    contentHash: `hash-${i}`,
    file: `fixture-case-${i}.json`,
  }));
}

describe('runDataset — basic run', () => {
  it('runs every case and reports a correct summary', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'general', summary: 'ok' },
    }));

    const summary = await runDataset(PROMPT, makeCases(5), { cache, client, sleep: instantSleep });

    expect(summary.results).toHaveLength(5);
    expect(summary.errorCount).toBe(0);
    expect(summary.abortedOnCostCap).toBe(false);
    expect(summary.results.map((r) => r.case_key)).toEqual([
      'fixture-case-0',
      'fixture-case-1',
      'fixture-case-2',
      'fixture-case-3',
      'fixture-case-4',
    ]);
  });

  it('coalesces two concurrent cases with byte-identical input into one real call', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ object: { category: 'general', summary: 'ok' } }));

    // Two cases with identical input hash to the same request. Launched
    // concurrently (default concurrency), both can see a cache miss before
    // either finishes — this asserts they share ONE network call rather
    // than each starting its own (that's what inFlight coalescing buys
    // you; it's a different guarantee from a persistent-cache hit, which
    // is why this checks client.calls rather than cacheHitRate).
    const cases = makeCases(2);
    cases[1]!.case.input = { ...cases[0]!.case.input };

    const summary = await runDataset(PROMPT, cases, { cache, client, sleep: instantSleep });
    expect(client.calls).toBe(1);
    expect(summary.results.every((r) => r.output !== null)).toBe(true);
  });

  it('reports a real cache hit rate across two separate runs sharing a cache', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ object: { category: 'general', summary: 'ok' } }));

    // First run: everything is a genuine miss.
    const first = await runDataset(PROMPT, makeCases(4), { cache, client, sleep: instantSleep });
    expect(first.cacheHitRate).toBe(0);
    expect(client.calls).toBe(4);

    // Second run against the same cache with the same cases: every case
    // now resolves from the persistent cache — no new network calls.
    const second = await runDataset(PROMPT, makeCases(4), { cache, client, sleep: instantSleep });
    expect(second.cacheHitRate).toBe(1);
    expect(client.calls).toBe(4); // unchanged — nothing new was called
  });
});

describe('runDataset — concurrency limit', () => {
  it('never runs more than `concurrency` classifier calls at once', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ object: { category: 'general', summary: 'ok' } }));

    await runDataset(PROMPT, makeCases(10), {
      cache,
      client,
      sleep: instantSleep,
      concurrency: 3,
    });

    expect(client.maxConcurrentCalls).toBeLessThanOrEqual(3);
    // Sanity check the fixture actually exercised concurrency (not all sequential-by-accident).
    expect(client.maxConcurrentCalls).toBeGreaterThan(1);
  });
});

describe('runDataset — cost cap', () => {
  it('skips remaining cases once the running cost exceeds maxCostUsd', async () => {
    const cache = new InMemoryCache();
    // $0.15 per call: 1,000,000 input tokens @ $0.15/M, 0 output tokens.
    const client = new FakeModelClient(() => ({
      object: { category: 'general', summary: 'ok' },
      promptTokens: 1_000_000,
      completionTokens: 0,
    }));

    const summary = await runDataset(PROMPT, makeCases(5), {
      cache,
      client,
      sleep: instantSleep,
      concurrency: 1, // sequential, so the cap trips deterministically
      maxCostUsd: 0.3, // covers exactly 2 calls; the 3rd pushes the total over
    });

    expect(summary.abortedOnCostCap).toBe(true);
    const skipped = summary.results.filter((r) => r.error?.startsWith('skipped:'));
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.every((r) => r.costUsd === 0)).toBe(true);
  });

  it('does not abort when every case fits under the cap', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'general', summary: 'ok' },
      promptTokens: 1000,
      completionTokens: 0,
    }));

    const summary = await runDataset(PROMPT, makeCases(5), {
      cache,
      client,
      sleep: instantSleep,
      maxCostUsd: 10,
    });

    expect(summary.abortedOnCostCap).toBe(false);
    expect(summary.errorCount).toBe(0);
  });
});

describe('runDataset — schema violations vs infrastructure errors', () => {
  it('counts them separately and keeps raw_output on every answered case', async () => {
    const cache = new InMemoryCache();
    // case 0: good answer · case 1: schema violation · case 2: provider error
    const client = new FakeModelClient((index) => {
      if (index === 1) return { schemaViolation: { rawText: 'not json at all' } };
      if (index === 2) return { error: { message: 'bad key', statusCode: 401 } };
      return { object: { category: 'general', summary: 'ok' } };
    });

    const summary = await runDataset(PROMPT, makeCases(3), {
      cache,
      client,
      sleep: instantSleep,
      concurrency: 1, // fixed order so the script index maps to the case
    });

    expect(summary.parseFailureCount).toBe(1);
    expect(summary.errorCount).toBe(1);

    const [good, violated, errored] = summary.results;
    expect(good).toMatchObject({ parse_ok: true, error: undefined });
    expect(good!.raw_output).not.toBeNull();
    expect(violated).toMatchObject({ parse_ok: false, output: null, raw_output: 'not json at all', error: undefined });
    expect(errored).toMatchObject({ parse_ok: false, raw_output: null, error: 'bad key' });
  });
});
