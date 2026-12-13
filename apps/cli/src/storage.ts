/**
 * Where evidence goes. With DATABASE_URL set (in the environment or .env),
 * runs, comparisons and the LLM cache live in Postgres (plan §4: Postgres
 * owns the evidence). Without it, they fall back to .runs/ and .cache/llm,
 * so the tool still works offline and for anyone without a database.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { connect, FileRunStore, PgCache, PgRunStore, type RunStore } from '@regression-gate/db';
import { FileCache, type Cache } from '@regression-gate/runner';
import { loadDotEnv } from './env.js';

export interface Storage {
  store: RunStore;
  cache: Cache;
  /** The Postgres store, when that's what is in use. */
  pg: PgRunStore | null;
}

/** The database host only, never the credentials. */
export function describeDatabase(url: string): string {
  try {
    const u = new URL(url);
    return `Postgres at ${u.hostname}${u.pathname}`;
  } catch {
    return 'Postgres (unparseable DATABASE_URL)';
  }
}

export function openStorage(repoRoot: string): Storage {
  loadDotEnv(resolve(repoRoot, '.env'));
  const url = process.env.DATABASE_URL;
  if (!url) {
    return {
      store: new FileRunStore(resolve(repoRoot, '.runs')),
      cache: new FileCache(resolve(repoRoot, '.cache/llm')),
      pg: null,
    };
  }
  const { db, close } = connect(url);
  const pg = new PgRunStore(db, close, describeDatabase(url));
  return { store: pg, cache: new PgCache(db), pg };
}

function git(args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

/** The commit and branch a run was made from. GitHub Actions' own variables win when present. */
export function gitContext(repoRoot: string): { gitSha: string | null; branch: string | null; actor: string | null } {
  const sha = process.env.GITHUB_SHA ?? git(['-C', repoRoot, 'rev-parse', 'HEAD']);
  return {
    gitSha: sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null,
    branch:
      process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || git(['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD']),
    actor: process.env.GITHUB_ACTOR ?? null,
  };
}
