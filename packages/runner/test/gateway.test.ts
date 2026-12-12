import { describe, expect, it } from 'vitest';
import { callModel } from '../src/gateway.js';
import { InMemoryCache } from '../src/cache.js';
import { FakeModelClient, instantSleep } from './fakes.js';
import { z } from 'zod';

const Schema = z.object({ category: z.string(), summary: z.string() });

function baseRequest() {
  return {
    provider: 'openai' as const,
    model: 'gpt-4o-mini-2024-07-18',
    params: { temperature: 0, seed: 7 },
    system: 'classify the email',
    messages: [{ role: 'user' as const, content: 'Subject: x\n\ny' }],
    schema: Schema,
    schemaName: 'EmailTriage',
  };
}

describe('callModel — cache short-circuit', () => {
  it('never calls the model client when the cache already has the answer', async () => {
    const cache = new InMemoryCache();

    // Prime the cache with a real call, using its own client.
    const primingClient = new FakeModelClient(() => ({
      object: { category: 'billing', summary: 'cached answer' },
      promptTokens: 42,
      completionTokens: 7,
    }));
    await callModel(baseRequest(), { cache, client: primingClient, sleep: instantSleep });
    expect(primingClient.calls).toBe(1);

    // Second call, same request, but this client throws if it's ever
    // actually invoked — proving the cache hit short-circuits it entirely.
    const client = new FakeModelClient(() => {
      throw new Error('the model client should never be called on a cache hit');
    });
    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(client.calls).toBe(0);
    expect(result.cacheHit).toBe(true);
    expect(result.data).toEqual({ category: 'billing', summary: 'cached answer' });
    expect(result.costUsd).toBe(0);
    expect(result.latencyMs).toBe(0);
  });
});

describe('callModel — success path', () => {
  it('calls the client on a cache miss, computes cost, and populates the cache', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'technical', summary: 'app crashed' },
      promptTokens: 1_000_000,
      completionTokens: 0,
    }));

    const first = await callModel(baseRequest(), { cache, client, sleep: instantSleep });
    expect(first.cacheHit).toBe(false);
    expect(first.data).toEqual({ category: 'technical', summary: 'app crashed' });
    expect(first.costUsd).toBeCloseTo(0.15, 10); // 1M input tokens @ $0.15/M
    expect(client.calls).toBe(1);

    // Same request again: should now come from cache, client not called again.
    const second = await callModel(baseRequest(), { cache, client, sleep: instantSleep });
    expect(second.cacheHit).toBe(true);
    expect(client.calls).toBe(1);
  });
});

describe('callModel — retry behavior', () => {
  it('retries a retryable error and succeeds on a later attempt', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient((index) => {
      if (index < 2) return { error: { message: 'rate limited', statusCode: 429 } };
      return { object: { category: 'general', summary: 'ok on the third try' } };
    });

    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(result.error).toBeUndefined();
    expect(result.data).toEqual({ category: 'general', summary: 'ok on the third try' });
    expect(result.retries).toBe(2);
    expect(client.calls).toBe(3);
  });

  it('gives up after maxRetries and reports the last error', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      error: { message: 'provider is down', statusCode: 503 },
    }));

    const result = await callModel(baseRequest(), {
      cache,
      client,
      sleep: instantSleep,
      maxRetries: 3,
    });

    expect(result.data).toBeNull();
    expect(result.error).toBe('provider is down');
    expect(result.retries).toBe(3);
    expect(client.calls).toBe(4); // the original attempt + 3 retries
  });

  it('does NOT retry a non-retryable error, and fails immediately', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      error: { message: 'invalid api key', statusCode: 401 },
    }));

    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(result.data).toBeNull();
    expect(result.error).toBe('invalid api key');
    expect(result.retries).toBe(0);
    expect(client.calls).toBe(1);
  });
});

describe('callModel — replay mode', () => {
  it('throws on a cache miss instead of calling the network', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => {
      throw new Error('replay mode must never call the client');
    });

    await expect(
      callModel(baseRequest(), { cache, client, sleep: instantSleep, replay: true }),
    ).rejects.toThrow(/replay mode/);
    expect(client.calls).toBe(0);
  });

  it('still serves a cache hit normally in replay mode', async () => {
    const cache = new InMemoryCache();
    const primingClient = new FakeModelClient(() => ({
      object: { category: 'account', summary: 'primed' },
    }));
    await callModel(baseRequest(), { cache, client: primingClient, sleep: instantSleep });

    const client = new FakeModelClient(() => {
      throw new Error('should not be called');
    });
    const result = await callModel(baseRequest(), {
      cache,
      client,
      sleep: instantSleep,
      replay: true,
    });
    expect(result.cacheHit).toBe(true);
    expect(result.data).toEqual({ category: 'account', summary: 'primed' });
  });
});

describe('callModel — schema violations are scoreable failures, not errors', () => {
  const badAnswer = '{"category":"refunds","summary":"wants money back"}';

  it('returns parse_ok=false with the raw text, no error, no retry, and real cost', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ schemaViolation: { rawText: badAnswer } }));

    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(result.error).toBeUndefined(); // NOT an infrastructure error, so not excluded
    expect(result.parseOk).toBe(false);
    expect(result.data).toBeNull();
    expect(result.rawOutput).toBe(badAnswer);
    expect(result.retries).toBe(0);
    expect(client.calls).toBe(1);
    expect(result.costUsd).toBeGreaterThan(0); // the bad answer was still billed
  });

  it('caches the violation, so replay mode reproduces it without a network call', async () => {
    const cache = new InMemoryCache();
    const primingClient = new FakeModelClient(() => ({ schemaViolation: { rawText: badAnswer } }));
    await callModel(baseRequest(), { cache, client: primingClient, sleep: instantSleep });

    const client = new FakeModelClient(() => {
      throw new Error('should not be called');
    });
    const result = await callModel(baseRequest(), {
      cache,
      client,
      sleep: instantSleep,
      replay: true,
    });

    expect(client.calls).toBe(0);
    expect(result.cacheHit).toBe(true);
    expect(result.parseOk).toBe(false);
    expect(result.rawOutput).toBe(badAnswer);
    expect(result.error).toBeUndefined();
  });

  it('keeps rawOutput on success too, for re-scoring under a new judge', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'billing', summary: 'double charged' },
    }));

    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(result.parseOk).toBe(true);
    expect(JSON.parse(result.rawOutput!)).toEqual({ category: 'billing', summary: 'double charged' });
  });

  it('reports rawOutput=null for a genuine infrastructure error', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ error: { message: 'bad key', statusCode: 401 } }));

    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(result.error).toBe('bad key');
    expect(result.rawOutput).toBeNull();
  });
});

describe('callModel — the output schema is part of the cache key', () => {
  it('a changed schema misses the cache instead of serving an answer made for the old one', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'billing', summary: 'short' },
    }));

    await callModel(baseRequest(), { cache, client, sleep: instantSleep });
    expect(client.calls).toBe(1);

    // Same prompt and messages, tighter schema: a different question.
    const tighter = { ...baseRequest(), schema: Schema.extend({ summary: z.string().max(10) }) };
    const result = await callModel(tighter, { cache, client, sleep: instantSleep });

    expect(result.cacheHit).toBe(false);
    expect(client.calls).toBe(2);
  });

  it('re-validates a cache hit and treats an entry that fails the schema as a miss', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'billing', summary: 'fresh answer' },
    }));
    await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    // Corrupt the stored entry in place, as a hand-edited .cache file would.
    const [entry] = [...(cache as unknown as { store: Map<string, { response: unknown }> }).store.values()];
    entry!.response = { category: 42 };

    const result = await callModel(baseRequest(), { cache, client, sleep: instantSleep });

    expect(result.cacheHit).toBe(false);
    expect(result.data).toEqual({ category: 'billing', summary: 'fresh answer' });
    expect(client.calls).toBe(2);
  });
});
