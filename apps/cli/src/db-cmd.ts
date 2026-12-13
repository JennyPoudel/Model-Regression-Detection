/**
 * `evalctl db`: the Postgres side of the house (plan §5).
 *
 *   evalctl db migrate   apply the SQL migrations in packages/db/drizzle
 *   evalctl db status    what's in the database
 *   evalctl db import    copy pre-Postgres evidence in: .runs/*.json and
 *                        .cache/llm/*.json. Idempotent, and it never deletes
 *                        the local files.
 *
 * All need DATABASE_URL (environment or .env).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sql } from '@regression-gate/db';
import {
  loadDataset,
  loadJudgeFile,
  loadPromptFile,
  type LoadedDataset,
  type LoadedJudge,
  type LoadedPrompt,
} from '@regression-gate/core';
import { connect, FileRunStore, migrateNeon, PgCache, PgRunStore } from '@regression-gate/db';
import type { CacheEntry } from '@regression-gate/runner';
import { loadDotEnv } from './env.js';
import { describeDatabase } from './storage.js';

export async function cmdDb(argv: string[], repoRoot: string): Promise<void> {
  loadDotEnv(resolve(repoRoot, '.env'));
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('evalctl db: DATABASE_URL is not set. Add it to .env (it is gitignored) or export it.');
  }
  const [sub] = argv;
  switch (sub) {
    case 'migrate':
      console.log(`migrating ${describeDatabase(url)} ...`);
      await migrateNeon(url);
      console.log('done: schema is up to date');
      return;
    case 'status':
      return status(url);
    case 'import':
      return importLocal(url, repoRoot);
    default:
      throw new Error('usage: evalctl db migrate | status | import');
  }
}

async function status(url: string): Promise<void> {
  const { db, close } = connect(url);
  try {
    const rows = async (q: ReturnType<typeof sql>) =>
      ((await db.execute(q)) as unknown as { rows: Record<string, unknown>[] }).rows;
    console.log(describeDatabase(url));
    const [migrations] = await rows(sql`select count(*)::int as n from drizzle.__drizzle_migrations`).catch(() => [
      { n: 0 },
    ]);
    console.log(`migrations applied  ${migrations!.n}`);
    if (!migrations!.n) {
      console.log('no schema yet: run `pnpm evalctl db migrate`');
      return;
    }
    const tables = [
      'prompt_versions',
      'dataset_versions',
      'dataset_cases',
      'judge_versions',
      'eval_runs',
      'case_results',
      'scores',
      'comparisons',
      'case_transitions',
      'baselines',
      'llm_cache',
      'human_labels',
    ];
    for (const t of tables) {
      const [r] = await rows(sql.raw(`select count(*)::int as n from ${t}`));
      console.log(`  ${t.padEnd(18)} ${r!.n}`);
    }
    const recent = await rows(sql`
      select r.id, r.status, r.trigger, r.started_at, pv.semver, r.model,
             (select count(*)::int from case_results c where c.run_id = r.id) as cases
      from eval_runs r join prompt_versions pv on pv.id = r.prompt_version_id
      order by r.started_at desc limit 5`);
    if (recent.length) {
      console.log('latest runs');
      for (const r of recent) {
        const at = new Date(String(r.started_at)).toISOString().slice(0, 16).replace('T', ' ');
        console.log(`  ${at}  ${String(r.status).padEnd(9)} ${String(r.trigger).padEnd(8)} v${r.semver}  ${r.model}  cases=${r.cases}  ${r.id}`);
      }
    }
  } finally {
    await close();
  }
}

// ---------------------------------------------------------------------------
// import
// ---------------------------------------------------------------------------

async function importLocal(url: string, repoRoot: string): Promise<void> {
  const { db, close } = connect(url);
  const store = new PgRunStore(db, close, describeDatabase(url));
  try {
    console.log(`importing local evidence into ${store.description}`);

    // Every prompt/dataset/judge version git still has, by content hash, so
    // imported runs are joined to the real artifact wherever possible.
    const sources = recoverArtifactsFromGit(repoRoot);
    console.log(
      `recovered from git: ${sources.prompts.size} prompt, ${sources.datasets.size} dataset, ${sources.judges.size} judge version(s)`,
    );

    const runs = await new FileRunStore(resolve(repoRoot, '.runs')).listRuns();
    let imported = 0;
    for (const run of runs) {
      const r = run.record;
      const prompt = sources.prompts.get(r.prompt.content_hash) ?? null;
      const dataset = sources.datasets.get(r.dataset.content_hash) ?? null;
      const judge = r.judge ? (sources.judges.get(r.judge.content_hash) ?? null) : null;
      const outcome = await store.importRun(r, { prompt, dataset, judge });
      if (outcome === 'imported') imported++;
      const missing = [!prompt && 'prompt', !dataset && 'dataset', r.judge && !judge && 'judge'].filter(Boolean);
      console.log(
        `  ${outcome === 'imported' ? '+' : '='} ${run.id}  ${r.results.length} cases` +
          (outcome === 'imported' && missing.length ? `  (${missing.join(', ')} body not in git: stored as hash only)` : ''),
      );
    }
    console.log(`runs: ${imported} imported, ${runs.length - imported} already there`);

    const cacheDir = resolve(repoRoot, '.cache/llm');
    const cache = new PgCache(db);
    let entries = 0;
    if (existsSync(cacheDir)) {
      for (const f of readdirSync(cacheDir).filter((f) => f.endsWith('.json'))) {
        const entry = JSON.parse(readFileSync(join(cacheDir, f), 'utf8')) as CacheEntry;
        // Entries written before schema violations were cached have no parseOk.
        await cache.set({ ...entry, parseOk: entry.parseOk ?? true, rawOutput: entry.rawOutput ?? '' });
        entries++;
      }
    }
    console.log(`llm cache: ${entries} entries copied (existing ones updated)`);

    await db.execute(sql`refresh materialized view run_scorecards`);
    console.log('local files are left as they are; with DATABASE_URL set, evalctl now reads and writes Postgres');
  } finally {
    await store.close();
  }
}

interface RecoveredArtifacts {
  prompts: Map<string, LoadedPrompt>;
  datasets: Map<string, LoadedDataset>;
  judges: Map<string, LoadedJudge>;
}

/**
 * Loads every version of every prompt, dataset and judge in the working tree
 * and in git history. Versions that no longer validate against today's
 * schemas (the earliest prompts predate `provider`) are skipped: their runs
 * are imported with the hash only.
 */
function recoverArtifactsFromGit(repoRoot: string): RecoveredArtifacts {
  const found: RecoveredArtifacts = { prompts: new Map(), datasets: new Map(), judges: new Map() };
  const tmp = mkdtempSync(join(tmpdir(), 'evalctl-import-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });

  const tryLoad = <T>(load: () => T, put: (x: T) => void) => {
    try {
      put(load());
    } catch {
      // Not loadable with today's schema: leave it out.
    }
  };
  const loadYamlVersions = (dir: string, load: (path: string) => void) => {
    const working = resolve(repoRoot, dir);
    if (existsSync(working)) {
      for (const f of readdirSync(working).filter((f) => f.endsWith('.yaml'))) load(join(working, f));
    }
    for (const sha of git('log', '--format=%H', '--', dir).split('\n').filter(Boolean)) {
      for (const path of git('ls-tree', '--name-only', `${sha}:${dir}`).split('\n').filter((f) => f.endsWith('.yaml'))) {
        const file = join(tmp, `${sha}-${path}`);
        writeFileSync(file, git('show', `${sha}:${dir}/${path}`));
        load(file);
      }
    }
  };

  try {
    loadYamlVersions('prompts/email-classifier', (p) =>
      tryLoad(() => loadPromptFile(p), (x) => found.prompts.set(x.contentHash, x)),
    );
    loadYamlVersions('judges/summary-relevance', (p) =>
      tryLoad(() => loadJudgeFile(p), (x) => found.judges.set(x.contentHash, x)),
    );

    tryLoad(() => loadDataset(resolve(repoRoot, 'datasets/support-emails')), (x) => found.datasets.set(x.datasetHash, x));
    for (const sha of git('log', '--format=%H', '--', 'datasets/support-emails').split('\n').filter(Boolean)) {
      const out = join(tmp, `ds-${sha}`);
      execFileSync('sh', ['-c', `mkdir -p "${out}" && git -C "${repoRoot}" archive ${sha} datasets/support-emails | tar -x -C "${out}"`]);
      tryLoad(() => loadDataset(join(out, 'datasets/support-emails')), (x) => found.datasets.set(x.datasetHash, x));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return found;
}
