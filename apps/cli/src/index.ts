#!/usr/bin/env tsx
/**
 * evalctl — the CLI surface for the regression gate (plan §12).
 * `hash`, `run`, `compare` and `gate` are implemented; the rest are named
 * here as stubs so the shape of the tool is visible from day one.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { contentHash, loadDataset, loadPromptFile, shortHash } from '@regression-gate/core';
import {
  createRateLimiter,
  FileCache,
  PROVIDER_API_KEY_ENV,
  ProviderModelClient,
  runDataset,
  type CaseRunResult,
} from '@regression-gate/runner';
import { DETERMINISTIC_SCORERS, scoreRun } from '@regression-gate/scorers';
import type { DatasetCase } from '@regression-gate/core';
import { loadDotEnv } from './env.js';
import { DEFAULT_PATHS, printComparison, runComparison } from './compare-cmd.js';
import { CURRENT_SUITE_VERSION } from './run-records.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_PROMPT_FILE = resolve(REPO_ROOT, 'prompts/email-classifier/v1.yaml');
const DATASET_DIR = resolve(REPO_ROOT, 'datasets/support-emails');

// ---------------------------------------------------------------------------
// hash (Day 1)
// ---------------------------------------------------------------------------

function cmdHash(): void {
  const prompt = loadPromptFile(DEFAULT_PROMPT_FILE);
  const dataset = loadDataset(DATASET_DIR);

  console.log(
    `prompt   ${prompt.config.slug}@${prompt.config.semver}  sha256:${shortHash(prompt.contentHash)}  (${prompt.contentHash})`,
  );
  console.log(
    `dataset  ${dataset.manifest.name}  cases=${dataset.cases.length}  sha256:${shortHash(dataset.datasetHash)}  (${dataset.datasetHash})`,
  );

  const byDifficulty = new Map<string, number>();
  for (const { case: c } of dataset.cases) {
    byDifficulty.set(c.difficulty, (byDifficulty.get(c.difficulty) ?? 0) + 1);
  }
  const breakdown = [...byDifficulty.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([difficulty, count]) => `${difficulty}=${count}`)
    .join(' ');
  console.log(`         difficulty breakdown: ${breakdown}`);
}

// ---------------------------------------------------------------------------
// run (Day 2-3)
// ---------------------------------------------------------------------------

interface RunFlags {
  prompt?: string;
  /** Requests per minute to the provider; cache hits don't count. */
  rpm?: number;
  limit?: number;
  maxCost?: number;
  concurrency?: number;
  replay: boolean;
}

function parseRunFlags(argv: string[]): RunFlags {
  const flags: RunFlags = { replay: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--prompt':
        flags.prompt = argv[++i];
        break;
      case '--rpm':
        flags.rpm = Number(argv[++i]);
        break;
      case '--limit':
        flags.limit = Number(argv[++i]);
        break;
      case '--max-cost':
        flags.maxCost = Number(argv[++i]);
        break;
      case '--concurrency':
        flags.concurrency = Number(argv[++i]);
        break;
      case '--replay':
        flags.replay = true;
        break;
      default:
        throw new Error(`evalctl run: unknown flag "${arg}"`);
    }
  }
  return flags;
}

function formatProgressLine(result: CaseRunResult, index: number, total: number): string {
  const n = `[${index + 1}/${total}]`;
  if (result.error) {
    return `${n} ✗ ${result.case_key}  ${result.error}`;
  }
  const via = result.cacheHit ? 'cache' : 'api  ';
  if (!result.parse_ok) {
    return `${n} ⚠ ${result.case_key}  (${via}) schema violation: the model's answer didn't match EmailTriage`;
  }
  const cost = result.cacheHit ? '' : `  $${result.costUsd.toFixed(6)}`;
  return `${n} ✓ ${result.case_key}  (${via}) ${String(result.latencyMs).padStart(5)}ms${cost}`;
}

async function cmdRun(argv: string[]): Promise<void> {
  loadDotEnv(resolve(REPO_ROOT, '.env'));
  const flags = parseRunFlags(argv);

  // The prompt names its provider, so load it first: that decides which
  // API key this run needs.
  const prompt = loadPromptFile(flags.prompt ? resolve(flags.prompt) : DEFAULT_PROMPT_FILE);
  const keyEnv = PROVIDER_API_KEY_ENV[prompt.config.model.provider];

  if (!flags.replay && !process.env[keyEnv]) {
    console.error(
      [
        `evalctl run: ${keyEnv} is not set (the prompt uses provider "${prompt.config.model.provider}").`,
        '',
        'Copy .env.example to .env at the repo root and fill in your key, or export',
        `${keyEnv} in your shell.`,
        '',
        'Or run with --replay to serve only cases already in .cache/llm — no network',
        'call, no key needed. On an empty cache, --replay fails loudly on the first',
        'case instead of silently doing nothing, which is deliberate.',
      ].join('\n'),
    );
    process.exitCode = 1;
    return;
  }

  const dataset = loadDataset(DATASET_DIR);
  const cases = typeof flags.limit === 'number' ? dataset.cases.slice(0, flags.limit) : dataset.cases;

  console.log(
    `prompt   ${prompt.config.slug}@${prompt.config.semver}  sha256:${shortHash(prompt.contentHash)}`,
  );
  console.log(`dataset  ${dataset.manifest.name}  cases=${cases.length}/${dataset.cases.length}`);
  console.log(
    `model    ${prompt.config.model.provider}/${prompt.config.model.id}  temperature=${prompt.config.model.temperature}` +
      (prompt.config.model.seed !== undefined ? `  seed=${prompt.config.model.seed}` : ''),
  );
  console.log(
    `mode     ${flags.replay ? 'replay (cache only, no network calls)' : 'live'}` +
      (flags.rpm ? `  rate limit ${flags.rpm} requests/min` : ''),
  );
  console.log('');

  const cache = new FileCache(resolve(REPO_ROOT, '.cache/llm'));
  const client = new ProviderModelClient({
    openai: process.env.OPENAI_API_KEY,
    google: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
  });
  const startedAt = Date.now();

  const summary = await runDataset(prompt.config, cases, {
    cache,
    client,
    replay: flags.replay,
    concurrency: flags.concurrency,
    maxCostUsd: flags.maxCost,
    beforeNetworkCall: flags.rpm ? createRateLimiter(flags.rpm) : undefined,
    onProgress: (result, index, total) => console.log(formatProgressLine(result, index, total)),
  });

  const elapsedMs = Date.now() - startedAt;

  console.log('');
  console.log(`ran ${summary.results.length} cases in ${elapsedMs}ms`);
  console.log(`cache hit rate: ${(summary.cacheHitRate * 100).toFixed(0)}%`);
  console.log(`total cost:     $${summary.totalCostUsd.toFixed(6)}`);
  console.log(`errors:         ${summary.errorCount}  (infrastructure, excluded from comparison)`);
  console.log(`schema fails:   ${summary.parseFailureCount}  (model output, scored as failures)`);
  if (summary.abortedOnCostCap) {
    console.log('⚠ aborted early: running cost exceeded --max-cost — remaining cases were skipped');
  }

  // Score from the stored outputs. Deterministic scorers are free and
  // instant; the LLM judge will join them here.
  const casesByKey = new Map<string, DatasetCase>(dataset.cases.map((c) => [c.case.case_key, c.case]));
  const scores = await scoreRun(summary.results, casesByKey, DETERMINISTIC_SCORERS);
  console.log('');
  for (const scorer of DETERMINISTIC_SCORERS) {
    const rows = scores.filter((r) => r.scorer === scorer.name);
    const passed = rows.filter((r) => r.passed).length;
    const rate = rows.length ? ((passed / rows.length) * 100).toFixed(1) : '—';
    console.log(`${scorer.name.padEnd(16)}${passed}/${rows.length} passed (${rate}%)${scorer.gating ? '  [gating]' : ''}`);
  }

  // run_key per plan §5: sha256(prompt | dataset | model | params | judge | suite).
  // The judge joins it when it exists.
  const runKey = contentHash({
    prompt: prompt.contentHash,
    dataset: dataset.datasetHash,
    model: prompt.config.model,
    suite: CURRENT_SUITE_VERSION,
  });

  const runsDir = resolve(REPO_ROOT, '.runs');
  mkdirSync(runsDir, { recursive: true });
  const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
  const recordPath = join(runsDir, `${stamp}-${shortHash(runKey)}.json`);

  writeFileSync(
    recordPath,
    JSON.stringify(
      {
        run_key: runKey,
        prompt: {
          slug: prompt.config.slug,
          semver: prompt.config.semver,
          content_hash: prompt.contentHash,
        },
        dataset: { name: dataset.manifest.name, content_hash: dataset.datasetHash },
        model: prompt.config.model,
        suite_version: CURRENT_SUITE_VERSION,
        replay: flags.replay,
        started_at: new Date(startedAt).toISOString(),
        elapsed_ms: elapsedMs,
        summary: {
          case_count: summary.results.length,
          cache_hit_rate: summary.cacheHitRate,
          total_cost_usd: summary.totalCostUsd,
          error_count: summary.errorCount,
          parse_failure_count: summary.parseFailureCount,
          aborted_on_cost_cap: summary.abortedOnCostCap,
        },
        results: summary.results,
        scores,
      },
      null,
      2,
    ),
  );

  console.log('');
  console.log(`run record: ${recordPath}`);
  console.log('  (stand-in for the eval_runs/case_results/scores tables Postgres owns from Day 5)');
  console.log('  next: `pnpm evalctl compare` to diff it against the previous comparable run');

  if (summary.errorCount > 0 || summary.abortedOnCostCap) {
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// compare / gate (Days 6-7, moved ahead of the judge)
// ---------------------------------------------------------------------------

async function cmdCompare(argv: string[]): Promise<void> {
  const paths = DEFAULT_PATHS(REPO_ROOT);
  printComparison(await runComparison('compare', argv, paths), paths.datasetDir);
}

/** compare, then exit 1 on a fail verdict or an infrastructure failure, so a required CI check goes red. */
async function cmdGate(argv: string[]): Promise<void> {
  const paths = DEFAULT_PATHS(REPO_ROOT);
  const result = await runComparison('gate', argv, paths);
  printComparison(result, paths.datasetDir);
  const { comparison } = result;
  if (comparison.status === 'infra_failed' || comparison.verdict === 'fail') {
    console.log('');
    console.log('gate: blocking (exit 1)');
    process.exitCode = 1;
  }
}

const IMPLEMENTED: Record<string, (argv: string[]) => void | Promise<void>> = {
  hash: cmdHash,
  run: cmdRun,
  compare: cmdCompare,
  gate: cmdGate,
};

// Named per the full CLI surface in the architecture plan (§12) — each
// lands on the day its underlying subsystem is built.
const PLANNED = new Set([
  'promote', // Day 9: move the baseline pointer
  'rescore', // Day 6-7: re-score a baseline's stored outputs under a new judge
  'drift', // Day 10: EWMA + Page-Hinkley over run_scorecards
  'calibrate', // Day 4: judge kappa vs. calibration/human_labels.json
  'comment', // Day 8: sticky PR comment
]);

async function main(): Promise<void> {
  const command = process.argv[2];
  const argv = process.argv.slice(3);

  if (command && PLANNED.has(command)) {
    console.log(`evalctl ${command}: not built yet — see the build schedule (Days 4-12).`);
    return;
  }

  const handler = command ? IMPLEMENTED[command] : undefined;
  if (!handler) {
    console.error(
      [
        'usage: evalctl <command>',
        '',
        `available now: ${Object.keys(IMPLEMENTED).join(', ')}`,
        `planned:       ${[...PLANNED].join(', ')}`,
        '',
        'evalctl run [--prompt FILE] [--limit N] [--max-cost USD] [--concurrency N] [--rpm N] [--replay]',
        'evalctl compare [--current RUN] [--baseline RUN]',
        'evalctl gate    [--current RUN] [--baseline RUN]   # exit 1 on fail',
      ].join('\n'),
    );
    process.exitCode = 1;
    return;
  }

  await handler(argv);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
