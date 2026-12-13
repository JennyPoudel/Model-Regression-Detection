/**
 * The LLM cache in Postgres (the `llm_cache` table, plan §9). Same Cache
 * interface as the file cache, so the gateway doesn't change.
 *
 * Living in the database is what lets CI benefit: a pull request's Neon
 * branch is a copy of main, cache included, so re-running unchanged cases
 * in CI costs nothing.
 */
import { eq, sql } from 'drizzle-orm';
import type { Cache, CacheEntry } from '@regression-gate/runner';
import type { Db } from './client.js';
import { llmCache } from './schema.js';

export class PgCache implements Cache {
  constructor(private readonly db: Db) {}

  async get(requestHash: string): Promise<CacheEntry | undefined> {
    const [row] = await this.db
      .update(llmCache)
      .set({ hits: sql`${llmCache.hits} + 1` })
      .where(eq(llmCache.requestHash, requestHash))
      .returning();
    if (!row) return undefined;
    return {
      requestHash: row.requestHash,
      provider: row.provider,
      model: row.model,
      response: row.response,
      rawOutput: row.rawOutput,
      parseOk: row.parseOk,
      promptTokens: row.promptTokens ?? 0,
      completionTokens: row.completionTokens ?? 0,
      createdAt: row.createdAt.toISOString(),
      hits: row.hits,
    };
  }

  async set(entry: CacheEntry): Promise<void> {
    const values = {
      provider: entry.provider,
      model: entry.model,
      response: entry.response ?? null,
      rawOutput: entry.rawOutput,
      parseOk: entry.parseOk,
      promptTokens: entry.promptTokens,
      completionTokens: entry.completionTokens,
    };
    await this.db
      .insert(llmCache)
      .values({ requestHash: entry.requestHash, ...values, hits: entry.hits, createdAt: new Date(entry.createdAt) })
      // The gateway only writes after a miss, or to replace an entry it
      // found corrupt: the newer answer wins.
      .onConflictDoUpdate({ target: llmCache.requestHash, set: values });
  }
}
