#!/usr/bin/env tsx
/**
 * evalctl — the CLI surface for the regression gate (plan §12).
 * `hash`, `run`, `compare` and `gate` are implemented; the rest are named
 * here as stubs so the shape of the tool is visible from day one.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { contentHash, loadDataset, loadJudgeFile, loadPromptFile, shortHash, type LoadedJudge } from '@regression-gate/core';
import {
  createRateLimiter,
  FileCache,
  PROVIDER_API_KEY_ENV,
  ProviderModelClient,
  runDataset,
  type CaseRunResult,
} from '@regression-gate/runner';
import {
  createSummaryRelevanceScorer,
  LOCAL_SCORERS,
  p95,
  scoreRun,
  suiteVersion,
  type ScoreRow,
  type Scorer,
} from '@regression-gate/scorers';
import type { EmailTriage } from '@regression-gate/core';
import type { DatasetCase } from '@regression-gate/core';
import { loadDotEnv } from './env.js';
import { DEFAULT_PATHS, printComparison, runComparison } from './compare-cmd.js';
import { cmdCalibrate } from './calibrate-cmd.js';
import { DEFAULT_JUDGE_FILE, describeCalibration, judgeCalibration, makeJudgeFn, type JudgeSpend } from './judging.js';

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
  /** Judge YAML to score summaries with. Default: judges/summary-relevance/v1.yaml. */
  judge?: string;
  /** Skip the judge: no summary_relevance scores, no judge calls. */
  noJudge: boolean;
}

function parseRunFlags(argv: string[]): RunFlags {
  const flags: RunFlags = { replay: false, noJudge: false };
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
      case '--judge':
        flags.judge = argv[++i];
        break;
      case '--no-judge':
        flags.noJudge = true;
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
  const judge: LoadedJudge | null = flags.noJudge
    ? null
    : loadJudgeFile(flags.judge ? resolve(flags.judge) : DEFAULT_JUDGE_FILE(REPO_ROOT));
  const providers = [prompt.config.model.provider, ...(judge ? [judge.config.model.provider] : [])];
  const missingKey = providers.map((p) => [p, PROVIDER_API_KEY_ENV[p]] as const).find(([, env]) => !process.env[env]);

  if (!flags.replay && missingKey) {
    const [provider, keyEnv] = missingKey;
    console.error(
      [
        `evalctl run: ${keyEnv} is not set (provider "${provider}" is used by the ${provider === prompt.config.model.provider ? 'prompt' : 'judge'}).`,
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
  const calibration = judge ? judgeCalibration(REPO_ROOT, judge) : null;
  const judgeGating = calibration?.state === 'calibrated';
  if (judge && calibration) {
    console.log(
      `judge    ${judge.config.slug}@${judge.config.semver}  sha256:${shortHash(judge.contentHash)}  ${judge.config.model.provider}/${judge.config.model.id}`,
    );
    console.log(`         ${describeCalibration(calibration)}`);
  } else {
    console.log('judge    none (--no-judge): summaries are not scored');
  }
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
  // One limiter for the whole run: classifier and judge calls share the
  // provider's requests-per-minute allowance.
  const beforeNetworkCall = flags.rpm ? createRateLimiter(flags.rpm) : undefined;
  const startedAt = Date.now();

  const summary = await runDataset(prompt.config, cases, {
    cache,
    client,
    replay: flags.replay,
    concurrency: flags.concurrency,
    maxCostUsd: flags.maxCost,
    beforeNetworkCall,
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

  // Score from the stored outputs. Local scorers are free and instant; the
  // judge makes one model call per valid summary, through the same cache,
  // rate limiter and cost cap as the classifier.
  const casesByKey = new Map<string, DatasetCase>(dataset.cases.map((c) => [c.case.case_key, c.case]));
  const spend: JudgeSpend = { costUsd: 0, calls: 0, cacheHits: 0 };
  const scorers: Scorer<EmailTriage>[] = [...LOCAL_SCORERS];
  if (judge) {
    const judgeFn = makeJudgeFn(
      judge,
      { cache, client, replay: flags.replay, beforeNetworkCall },
      spend,
      { maxCostUsd: flags.maxCost ?? Number.POSITIVE_INFINITY, spentBeforeUsd: summary.totalCostUsd },
    );
    scorers.push(createSummaryRelevanceScorer({ judge: judgeFn, judgeHash: judge.contentHash, gating: judgeGating }));
  }
  const suite = suiteVersion(scorers);

  const unavailable: { case_key: string; scorer: string; reason: string }[] = [];
  if (judge) {
    console.log('');
    console.log(`judging ${summary.results.filter((r) => !r.error && r.parse_ok).length} summaries...`);
  }
  let judged = 0;
  const scores: ScoreRow[] = await scoreRun(summary.results, casesByKey, scorers, {
    concurrency: flags.concurrency ?? 8,
    onUnavailable: (case_key, scorer, reason) => {
      unavailable.push({ case_key, scorer, reason });
      if (scorer !== 'latency') console.log(`  ⚠ ${case_key}  ${scorer} unavailable: ${reason}`);
    },
    onCaseScored: (caseKey, rows) => {
      const row = rows.find((r) => r.scorer === 'summary_relevance');
      if (!row || row.raw_value === null) return;
      judged++;
      const mark = row.passed ? '✓' : '✗';
      console.log(`  [${judged}] ${mark} ${caseKey}  ${row.raw_value}/5  ${row.rationale ?? ''}`);
    },
  });

  console.log('');
  for (const scorer of scorers) {
    const rows = scores.filter((r) => r.scorer === scorer.name);
    const passed = rows.filter((r) => r.passed).length;
    const rate = rows.length ? ((passed / rows.length) * 100).toFixed(1) + '%' : '—';
    let extra = '';
    if (scorer.name === 'summary_relevance' && rows.length) {
      const mean = rows.reduce((sum, r) => sum + (r.raw_value ?? 1), 0) / rows.length;
      extra = `  mean ${mean.toFixed(2)}/5`;
    }
    if (scorer.name === 'latency') {
      const measured = p95(summary.results.filter((r) => !r.error && !r.cacheHit).map((r) => r.latencyMs));
      extra = measured === null ? '  (all cached: nothing measured)' : `  p95 ${measured}ms`;
    }
    const tag = scorer.gating ? '  [gating]' : scorer.kind === 'llm_judge' ? '  [advisory: judge not calibrated]' : '';
    console.log(`${scorer.name.padEnd(18)}${passed}/${rows.length} passed (${rate})${extra}${tag}`);
  }
  if (judge) {
    console.log(
      `judge calls:      ${spend.calls} (${spend.cacheHits} from cache)  cost $${spend.costUsd.toFixed(6)}`,
    );
  }
  const judgeUnavailable = unavailable.filter((u) => u.scorer === 'summary_relevance').length;

  // run_key per plan §5: sha256(prompt | dataset | model | params | judge | suite).
  const runKey = contentHash({
    prompt: prompt.contentHash,
    dataset: dataset.datasetHash,
    model: prompt.config.model,
    judge: judge?.contentHash ?? null,
    suite,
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
        dataset: { name: dataset.manifest.name, content_hash: dataset.datasetHash, case_count: dataset.cases.length },
        case_hashes: Object.fromEntries(cases.map((c) => [c.case.case_key, c.contentHash])),
        model: prompt.config.model,
        suite_version: suite,
        judge: judge
          ? {
              slug: judge.config.slug,
              semver: judge.config.semver,
              content_hash: judge.contentHash,
              model: `${judge.config.model.provider}/${judge.config.model.id}`,
              gating: judgeGating,
              calibration: describeCalibration(calibration!),
            }
          : undefined,
        replay: flags.replay,
        started_at: new Date(startedAt).toISOString(),
        elapsed_ms: elapsedMs,
        summary: {
          case_count: summary.results.length,
          cache_hit_rate: summary.cacheHitRate,
          total_cost_usd: summary.totalCostUsd + spend.costUsd,
          judge_cost_usd: spend.costUsd,
          error_count: summary.errorCount,
          parse_failure_count: summary.parseFailureCount,
          aborted_on_cost_cap: summary.abortedOnCostCap,
        },
        results: summary.results,
        scores,
        unavailable,
      },
      null,
      2,
    ),
  );

  console.log('');
  console.log(`run record: ${recordPath}`);
  console.log('  (stand-in for the eval_runs/case_results/scores tables Postgres owns from Day 5)');
  console.log('  next: `pnpm evalctl compare` to diff it against the previous comparable run');

  // Judge failures leave summary_relevance blind on those cases. Past the
  // same 10% line as case errors, call it an infrastructure problem.
  const judgeable = summary.results.filter((r) => !r.error && r.parse_ok).length;
  if (judge && judgeable > 0 && judgeUnavailable / judgeable > 0.1) {
    console.log(`⚠ the judge could not score ${judgeUnavailable} of ${judgeable} summaries; rerun before trusting summary_relevance`);
    process.exitCode = 1;
  }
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
  calibrate: (argv) => cmdCalibrate(argv, REPO_ROOT),
  compare: cmdCompare,
  gate: cmdGate,
};

// Named per the full CLI surface in the architecture plan (§12) — each
// lands on the day its underlying subsystem is built.
const PLANNED = new Set([
  'promote', // Day 9: move the baseline pointer
  'rescore', // Day 6-7: re-score a baseline's stored outputs under a new judge
  'drift', // Day 10: EWMA + Page-Hinkley over run_scorecards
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
        'evalctl run [--prompt FILE] [--judge FILE | --no-judge] [--limit N] [--max-cost USD] [--concurrency N] [--rpm N] [--replay]',
        'evalctl calibrate --init [--run RUN] [--size N]   # pick model summaries for you to score',
        'evalctl calibrate --label                         # score them, one at a time',
        'evalctl calibrate [--judge FILE] [--rpm N] [--replay]  # judge them too; kappa decides if the judge may gate',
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
