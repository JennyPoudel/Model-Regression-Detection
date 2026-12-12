import { describe, expect, it } from 'vitest';
import { createRateLimiter } from '../src/rate-limit.js';
import { callModel } from '../src/gateway.js';
import { InMemoryCache } from '../src/cache.js';
import { FakeModelClient, instantSleep } from './fakes.js';
import { z } from 'zod';

/** A fake clock: sleeping advances time instantly and records each wait. */
function fakeClock() {
  let t = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
  };
}

describe('createRateLimiter', () => {
  it('spaces calls 60000/rpm apart: 12 rpm means one start every 5 seconds', async () => {
    const clock = fakeClock();
    const limit = createRateLimiter(12, clock);
    for (let i = 0; i < 4; i++) await limit();
    expect(clock.waits).toEqual([5000, 5000, 5000]);
  });

  it('gives concurrent callers distinct slots rather than letting them start together', async () => {
    // All three arrive at the same instant, so time is frozen at 0.
    const waits: number[] = [];
    const frozen = { now: () => 0, sleep: async (ms: number) => void waits.push(ms) };
    const limit = createRateLimiter(60, frozen);
    await Promise.all([limit(), limit(), limit()]);
    expect(waits).toEqual([1000, 2000]); // starts at 0s, 1s and 2s
  });

  it('rejects a non-positive rate', () => {
    expect(() => createRateLimiter(0)).toThrow();
  });
});

describe('gateway + rate limiter', () => {
  it('is awaited before a network call but never on a cache hit', async () => {
    let calls = 0;
    const beforeNetworkCall = async () => {
      calls++;
    };
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ object: { category: 'billing', summary: 's' } }));
    const request = {
      provider: 'openai' as const,
      model: 'gpt-4o-mini-2024-07-18',
      params: { temperature: 0 },
      system: 'x',
      messages: [{ role: 'user' as const, content: 'y' }],
      schema: z.object({ category: z.string(), summary: z.string() }),
      schemaName: 'EmailTriage',
    };
    await callModel(request, { cache, client, sleep: instantSleep, beforeNetworkCall });
    await callModel(request, { cache, client, sleep: instantSleep, beforeNetworkCall });
    expect(calls).toBe(1);
  });
});

describe('gateway latency', () => {
  it('excludes time spent waiting for a rate-limit slot', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({ object: { category: 'billing', summary: 's' } }));
    const slowQueue = () => new Promise<void>((resolve) => setTimeout(resolve, 200));
    const result = await callModel(
      {
        provider: 'openai' as const,
        model: 'gpt-4o-mini-2024-07-18',
        params: { temperature: 0 },
        system: 'latency test',
        messages: [{ role: 'user' as const, content: 'y' }],
        schema: z.object({ category: z.string(), summary: z.string() }),
        schemaName: 'EmailTriage',
      },
      { cache, client, sleep: instantSleep, beforeNetworkCall: slowQueue },
    );
    // The fake client takes ~5ms; the 200ms queue must not show up.
    expect(result.latencyMs).toBeLessThan(150);
  });
});
