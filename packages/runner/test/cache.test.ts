import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileCache, InMemoryCache, type CacheEntry } from '../src/cache.js';

function makeEntry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    requestHash: 'abc123',
    provider: 'openai',
    model: 'gpt-4o-mini-2024-07-18',
    response: { category: 'billing', summary: 'test' },
    rawOutput: '{"category":"billing","summary":"test"}',
    parseOk: true,
    promptTokens: 100,
    completionTokens: 20,
    createdAt: '2026-09-16T00:00:00.000Z',
    hits: 0,
    ...overrides,
  };
}

describe('InMemoryCache', () => {
  it('returns undefined on a miss', async () => {
    const cache = new InMemoryCache();
    expect(await cache.get('missing')).toBeUndefined();
  });

  it('returns what was set, on a hit', async () => {
    const cache = new InMemoryCache();
    await cache.set(makeEntry({ requestHash: 'x' }));
    const hit = await cache.get('x');
    expect(hit?.response).toEqual({ category: 'billing', summary: 'test' });
  });

  it('increments hits on every read', async () => {
    const cache = new InMemoryCache();
    await cache.set(makeEntry({ requestHash: 'x', hits: 0 }));
    await cache.get('x');
    await cache.get('x');
    const third = await cache.get('x');
    expect(third?.hits).toBe(3);
  });
});

describe('FileCache', () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists an entry to disk and reads it back', async () => {
    dir = mkdtempSync(join(tmpdir(), 'regression-gate-cache-'));
    const cache = new FileCache(dir);
    await cache.set(makeEntry({ requestHash: 'y' }));

    // A fresh FileCache instance pointed at the same directory should see
    // the same entry — this is what "persists across runs" actually means.
    const reopened = new FileCache(dir);
    const hit = await reopened.get('y');
    expect(hit?.response).toEqual({ category: 'billing', summary: 'test' });
  });

  it('returns undefined for a request hash never written', async () => {
    dir = mkdtempSync(join(tmpdir(), 'regression-gate-cache-'));
    const cache = new FileCache(dir);
    expect(await cache.get('never-written')).toBeUndefined();
  });

  it('increments hits on disk across separate reads', async () => {
    dir = mkdtempSync(join(tmpdir(), 'regression-gate-cache-'));
    const cache = new FileCache(dir);
    await cache.set(makeEntry({ requestHash: 'z', hits: 0 }));
    await cache.get('z');
    const second = await cache.get('z');
    expect(second?.hits).toBe(2);
  });
});
