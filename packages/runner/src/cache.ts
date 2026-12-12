/**
 * A content-addressed cache for LLM calls (plan §9).
 *
 * "Content-addressed" means the cache key IS a hash of everything that can
 * change the answer: the model, its settings, the full prompt, and the
 * input email. Ask the exact same question twice and you get the exact
 * same key both times — so the second ask never has to touch the network.
 * Change one word of the prompt and the key changes completely, so a real
 * prompt edit always gets a fresh answer.
 *
 * This is a plain-JSON-files-on-disk implementation, one file per cached
 * call under .cache/llm/. It exists so Day 2-3 can build and prove out
 * caching without needing a database yet. Day 5 swaps in a Postgres-backed
 * Cache (the `llm_cache` table from the schema) that satisfies this exact
 * same `Cache` interface — nothing that calls `cache.get`/`cache.set` has
 * to change when that happens.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export interface CacheEntry {
  requestHash: string;
  provider: string;
  model: string;
  /** The parsed, validated response, or null when the model's answer violated the schema. */
  response: unknown;
  /** What the model actually produced, as text. Kept for both outcomes. */
  rawOutput: string;
  /**
   * false means the model answered but didn't match the schema. That
   * outcome is cached too: it's what the model said for this exact
   * request, and replay mode has to reproduce it.
   */
  parseOk: boolean;
  promptTokens: number;
  completionTokens: number;
  createdAt: string;
  hits: number;
}

export interface Cache {
  get(requestHash: string): Promise<CacheEntry | undefined>;
  set(entry: CacheEntry): Promise<void>;
}

export class FileCache implements Cache {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private pathFor(requestHash: string): string {
    return join(this.dir, `${requestHash}.json`);
  }

  async get(requestHash: string): Promise<CacheEntry | undefined> {
    const path = this.pathFor(requestHash);
    if (!existsSync(path)) return undefined;

    const entry = JSON.parse(readFileSync(path, 'utf8')) as CacheEntry;
    // Bump the hit counter on disk so you can eyeball .cache/llm/*.json and
    // see how many times each cached call has saved a real API request.
    entry.hits += 1;
    writeFileSync(path, JSON.stringify(entry, null, 2));
    return entry;
  }

  async set(entry: CacheEntry): Promise<void> {
    writeFileSync(this.pathFor(entry.requestHash), JSON.stringify(entry, null, 2));
  }
}

/**
 * An in-memory cache: never touches disk, forgotten when the process exits.
 * Used by tests, and by anything that wants a scratch cache for one run.
 */
export class InMemoryCache implements Cache {
  private readonly store = new Map<string, CacheEntry>();

  async get(requestHash: string): Promise<CacheEntry | undefined> {
    const entry = this.store.get(requestHash);
    if (entry) entry.hits += 1;
    return entry;
  }

  async set(entry: CacheEntry): Promise<void> {
    this.store.set(entry.requestHash, entry);
  }
}
