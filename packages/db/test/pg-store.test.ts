/**
 * The Postgres store against a real Postgres: PGlite runs in-process, the
 * real migrations are applied, and nothing touches the network.
 */
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { sql, type SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { compareRuns, GateConfigSchema } from '@regression-gate/compare';
import { loadDataset, loadJudgeFile, loadPromptFile } from '@regression-gate/core';
import type { Db } from '../src/client.js';
import { MIGRATIONS_FOLDER } from '../src/client.js';
import { PgCache } from '../src/pg-cache.js';
import { PgRunStore } from '../src/pg-store.js';
import type { RunContext, RunRecord } from '../src/records.js';
import * as schema from '../src/schema.js';

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const prompt = loadPromptFile(root('prompts/email-classifier/v1.yaml'));
const dataset = loadDataset(root('datasets/support-emails'));
const judge = loadJudgeFile(root('judges/summary-relevance/v1.yaml'));
const [first, second] = dataset.cases;

let db: Db;
let store: PgRunStore;

/** Raw SQL rows, for checking what actually landed in the tables. */
async function query(q: SQL): Promise<Record<string, unknown>[]> {
  // Both drivers return { rows }; the shared Db type only knows "a result".
  return ((await db.execute(q)) as unknown as { rows: Record<string, unknown>[] }).rows;
}

beforeEach(async () => {
  const client = new PGlite();
  db = drizzle({ client, schema }) as unknown as Db;
  await migrate(drizzle({ client, schema }), { migrationsFolder: MIGRATIONS_FOLDER });
  store = new PgRunStore(db, () => client.close(), 'pglite');
});

const ctx: RunContext = {
  prompt,
  dataset,
  judge,
  trigger: 'manual',
  gitSha: 'a'.repeat(40),
  branch: 'main',
  prNumber: null,
  actor: null,
};

function record(runKey: string, categoryOk: boolean): RunRecord {
  const keys = [first!.case.case_key, second!.case.case_key];
  return {
    run_key: runKey,
    prompt: { slug: prompt.config.slug, semver: prompt.config.semver, content_hash: prompt.contentHash },
    dataset: { name: dataset.manifest.name, content_hash: dataset.datasetHash, case_count: dataset.cases.length },
    case_hashes: { [keys[0]!]: first!.contentHash, [keys[1]!]: second!.contentHash },
    model: prompt.config.model,
    suite_version: 'suite-1',
    judge: { slug: 'summary-relevance', semver: '1.0.0', content_hash: judge.contentHash, model: 'google/x', gating: false, calibration: 'not calibrated' },
    unavailable: [{ case_key: keys[1]!, scorer: 'latency', reason: 'cache hit' }],
    replay: false,
    started_at: '2026-12-13T00:00:00.000Z',
    elapsed_ms: 1500,
    summary: { case_count: 2, error_count: 1, aborted_on_cost_cap: false, cache_hit_rate: 0.5, total_cost_usd: 0.0012 },
    results: [
      { case_key: keys[0]!, output: { category: 'billing', summary: 's' }, raw_output: '{}', parse_ok: true, cacheHit: false, latencyMs: 900, promptTokens: 400, completionTokens: 30, costUsd: 0.0012, retries: 1 },
      { case_key: keys[1]!, output: null, raw_output: null, parse_ok: false, cacheHit: false, latencyMs: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, retries: 3, error: '503' },
    ],
    scores: [
      { case_key: keys[0]!, scorer: 'category_exact', scorer_version: '1.0.0', value: categoryOk ? 1 : 0, raw_value: null, passed: categoryOk, gating: true, rationale: null },
      { case_key: keys[0]!, scorer: 'summary_relevance', scorer_version: '1.0.0+judge.x', value: 0.75, raw_value: 4, passed: true, gating: false, rationale: 'Loses a detail.' },
    ],
  };
}

describe('PgRunStore', () => {
  it('round-trips a run: what is read back is what was written', async () => {
    const handle = await store.startRun(ctx, 'k'.repeat(64), new Date('2026-12-13T00:00:00Z'));
    const written = record('k'.repeat(64), true);
    await store.finishRun(handle, written);

    const [read] = await store.listRuns();
    expect(read!.id).toBe(handle.id);
    expect(read!.record.results).toEqual(written.results);
    expect(read!.record.scores).toEqual(written.scores);
    expect(read!.record.case_hashes).toEqual(written.case_hashes);
    expect(read!.record.prompt).toEqual(written.prompt);
    expect(read!.record.dataset).toEqual(written.dataset);
    expect(read!.record.model).toEqual(written.model);
    expect(read!.record.judge?.content_hash).toBe(judge.contentHash);
    expect(read!.record.unavailable).toEqual(written.unavailable);
    expect(read!.record.elapsed_ms).toBe(1500);
    expect(read!.record.summary).toMatchObject({ case_count: 2, error_count: 1, total_cost_usd: 0.0012 });
  });

  it('mirrors each artifact version once, with the whole dataset', async () => {
    await store.startRun(ctx, 'a'.repeat(64), new Date());
    await store.startRun(ctx, 'b'.repeat(64), new Date());
    const count = async (table: string) =>
      Number((await query(sql.raw(`select count(*)::int as n from ${table}`)))[0]!.n);
    expect(await count('prompt_versions')).toBe(1);
    expect(await count('dataset_versions')).toBe(1);
    expect(await count('judge_versions')).toBe(1);
    expect(await count('dataset_cases')).toBe(dataset.cases.length);
  });

  it('numbers repeat runs of the same run_key as attempts', async () => {
    const a = await store.startRun(ctx, 'r'.repeat(64), new Date());
    const b = await store.startRun(ctx, 'r'.repeat(64), new Date());
    expect([a.attempt, b.attempt]).toEqual([1, 2]);
  });

  it('keeps a crashed run as failed, and lists only completed runs', async () => {
    const handle = await store.startRun(ctx, 'f'.repeat(64), new Date());
    await store.failRun(handle, 'boom');
    expect(await store.listRuns()).toEqual([]);
    const rows = await query(sql`select status, error from eval_runs`);
    expect(rows).toEqual([{ status: 'failed', error: 'boom' }]);
  });

  it('finds a run by id prefix or run_key prefix', async () => {
    const handle = await store.startRun(ctx, 'abc'.padEnd(64, '0'), new Date());
    await store.finishRun(handle, record('abc'.padEnd(64, '0'), true));
    expect((await store.findRun(handle.id.slice(0, 8))).id).toBe(handle.id);
    expect((await store.findRun('abc')).id).toBe(handle.id);
  });

  it('records a comparison once per (run, baseline, gate config), with its transitions', async () => {
    const h1 = await store.startRun(ctx, '1'.repeat(64), new Date('2026-12-13T00:00:00Z'));
    await store.finishRun(h1, record('1'.repeat(64), true));
    const h2 = await store.startRun(ctx, '2'.repeat(64), new Date('2026-12-13T01:00:00Z'));
    await store.finishRun(h2, record('2'.repeat(64), false));

    const config = GateConfigSchema.parse({});
    const evidence = (id: string, r: RunRecord) => ({
      run_id: id,
      // No exclusions here: half the fixture's cases errored, which the
      // comparator would rightly call an infrastructure failure.
      cases: r.results.map((x) => ({ case_key: x.case_key, excluded: false })),
      scores: r.scores!,
    });
    const comparison = compareRuns(evidence(h1.id, record('', true)), evidence(h2.id, record('', false)), {
      config,
      mustPassKeys: new Set(),
      confidence: 'exact',
    });

    const first = await store.saveComparison({ comparison, gateConfig: config, baselineHow: 'test' });
    const again = await store.saveComparison({ comparison, gateConfig: config, baselineHow: 'test' });
    expect(again).toContain('already recorded');
    expect(again).toContain(first.split(' ')[2]);

    // New thresholds: a new decision, the old one kept.
    const retuned = GateConfigSchema.parse({ warn_drop_pp: 2, fail_drop_pp: 20 });
    await store.saveComparison({ comparison, gateConfig: retuned, baselineHow: 'test' });
    const n = (await query(sql`select count(*)::int as n from comparisons`))[0]!.n;
    expect(n).toBe(2);

    const kinds = await query(sql`select kind from case_transitions where scorer = 'category_exact' order by case_key`);
    expect(kinds.map((k) => k.kind)).toContain('regression');
  });

  it('allows one no-baseline decision per run and config', async () => {
    const h = await store.startRun(ctx, 'n'.repeat(64), new Date());
    await store.finishRun(h, record('n'.repeat(64), true));
    const config = GateConfigSchema.parse({});
    const comparison = compareRuns(null, { run_id: h.id, cases: [], scores: [] }, {
      config,
      mustPassKeys: new Set(),
      confidence: 'none',
    });
    await store.saveComparison({ comparison, gateConfig: config, baselineHow: 'none' });
    expect(await store.saveComparison({ comparison, gateConfig: config, baselineHow: 'none' })).toContain('already recorded');
  });

  it('refreshes the run_scorecards view after a run', async () => {
    const h = await store.startRun(ctx, 's'.repeat(64), new Date());
    await store.finishRun(h, record('s'.repeat(64), true));
    const rows = await query(sql`select scorer, pass_rate, n from run_scorecards order by scorer`);
    expect(rows).toEqual([
      { scorer: 'category_exact', pass_rate: 1, n: 1 },
      { scorer: 'summary_relevance', pass_rate: 1, n: 1 },
    ]);
  });
});

describe('PgCache', () => {
  it('returns nothing on a miss, the entry on a hit, and counts hits', async () => {
    const cache = new PgCache(db);
    expect(await cache.get('h'.repeat(64))).toBeUndefined();
    await cache.set({
      requestHash: 'h'.repeat(64),
      provider: 'google',
      model: 'm',
      response: { category: 'billing', summary: 's' },
      rawOutput: '{"category":"billing"}',
      parseOk: true,
      promptTokens: 10,
      completionTokens: 2,
      createdAt: '2026-12-13T00:00:00.000Z',
      hits: 0,
    });
    const hit = await cache.get('h'.repeat(64));
    expect(hit).toMatchObject({ response: { category: 'billing', summary: 's' }, parseOk: true, hits: 1 });
    expect((await cache.get('h'.repeat(64)))!.hits).toBe(2);
  });

  it('stores a schema violation too, with a null response', async () => {
    const cache = new PgCache(db);
    await cache.set({
      requestHash: 'v'.repeat(64),
      provider: 'google',
      model: 'm',
      response: null,
      rawOutput: 'not json',
      parseOk: false,
      promptTokens: 1,
      completionTokens: 1,
      createdAt: '2026-12-13T00:00:00.000Z',
      hits: 0,
    });
    expect(await cache.get('v'.repeat(64))).toMatchObject({ response: null, parseOk: false, rawOutput: 'not json' });
  });
});
