/**
 * `evalctl calibrate`: is the judge measuring what a human means by a good
 * summary? (plan §7, the calibration gate)
 *
 *   evalctl calibrate --init [--run RUN] [--size N] [--force]
 *       Pick N model summaries from a stored run, spread across categories,
 *       and write them to calibration/human_labels.json, unscored.
 *
 *   evalctl calibrate --label [--all]
 *       Score them yourself, one at a time, on the judge's 1..5 rubric. The
 *       file is saved after every answer, so you can stop and come back.
 *
 *   evalctl calibrate [--judge FILE] [--rpm N] [--replay]
 *       Have the judge score the same summaries, compute quadratic-weighted
 *       Cohen's kappa against yours, and write the result to
 *       calibration/results/. kappa >= 0.6 on at least 25 labels lets this
 *       judge version gate merges; otherwise its scores are advisory only.
 *
 * The human scores first and never sees the judge's answer, so the labels
 * can't be anchored on it.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  CATEGORIES,
  KAPPA_THRESHOLD,
  labelsHash,
  loadCalibrationLabels,
  loadDataset,
  loadJudgeFile,
  sha256Hex,
  shortHash,
  writeCalibrationLabels,
  writeCalibrationResult,
  type CalibrationItem,
  type CalibrationLabels,
  type DatasetCase,
  type EmailTriage,
} from '@regression-gate/core';
import {
  createRateLimiter,
  emailToText,
  PROVIDER_API_KEY_ENV,
  ProviderModelClient,
} from '@regression-gate/runner';
import { quadraticWeightedKappa, ScoreUnavailableError } from '@regression-gate/scorers';
import { loadDotEnv } from './env.js';
import { CALIBRATION_PATHS, DEFAULT_JUDGE_FILE, makeJudgeFn, type JudgeSpend } from './judging.js';
import { openStorage } from './storage.js';

/** The calibration slice the plan asks for. Fewer labels can't let a judge gate. */
export const MIN_CALIBRATION_LABELS = 25;

interface Flags {
  init: boolean;
  label: boolean;
  all: boolean;
  force: boolean;
  run?: string;
  size: number;
  judge?: string;
  rpm?: number;
  replay: boolean;
}

function parseFlags(argv: string[]): Flags {
  const flags: Flags = { init: false, label: false, all: false, force: false, size: 18, replay: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--init': flags.init = true; break;
      case '--label': flags.label = true; break;
      case '--all': flags.all = true; break;
      case '--force': flags.force = true; break;
      case '--replay': flags.replay = true; break;
      case '--run': flags.run = argv[++i]; break;
      case '--size': flags.size = Number(argv[++i]); break;
      case '--judge': flags.judge = argv[++i]; break;
      case '--rpm': flags.rpm = Number(argv[++i]); break;
      default: throw new Error(`evalctl calibrate: unknown flag "${arg}"`);
    }
  }
  return flags;
}

export async function cmdCalibrate(argv: string[], repoRoot: string): Promise<void> {
  const flags = parseFlags(argv);
  if (flags.init) return initLabels(flags, repoRoot);
  if (flags.label) return labelInteractively(flags, repoRoot);
  return computeKappa(flags, repoRoot);
}

// ---------------------------------------------------------------------------
// --init
// ---------------------------------------------------------------------------

async function initLabels(flags: Flags, repoRoot: string): Promise<void> {
  const { labelsPath } = CALIBRATION_PATHS(repoRoot);
  if (existsSync(labelsPath) && !flags.force) {
    throw new Error(`${labelsPath} already exists. Pass --force to replace it (any scores in it are lost).`);
  }
  const { store } = openStorage(repoRoot);
  let run;
  try {
    const runs = await store.listRuns();
    run = flags.run ? await store.findRun(flags.run) : runs[runs.length - 1];
  } finally {
    await store.close();
  }
  if (!run) throw new Error('no runs yet — run `evalctl run` first, then pick summaries from it');

  const dataset = loadDataset(resolve(repoRoot, 'datasets/support-emails'));
  const golden = new Map(dataset.cases.map((c) => [c.case.case_key, c.case]));

  // A fixed pseudo-random order (hash of the case_key), then round-robin
  // over the four categories, so the slice is spread out and the same run
  // always gives the same slice.
  const candidates = run.record.results
    .filter((r) => !r.error && (r.parse_ok ?? r.output != null) && golden.has(r.case_key))
    .map((r) => ({ case_key: r.case_key, summary: (r.output as EmailTriage).summary }))
    .sort((a, b) => sha256Hex(a.case_key).localeCompare(sha256Hex(b.case_key)));
  const byCategory = new Map<string, typeof candidates>(CATEGORIES.map((c) => [c, []]));
  for (const c of candidates) byCategory.get(golden.get(c.case_key)!.expected.category)!.push(c);

  const picked: typeof candidates = [];
  while (picked.length < flags.size && [...byCategory.values()].some((list) => list.length)) {
    for (const list of byCategory.values()) {
      const next = list.shift();
      if (next && picked.length < flags.size) picked.push(next);
    }
  }

  const labels: CalibrationLabels = {
    scorer: 'summary_relevance',
    labeler: null,
    items: picked.map((p) => ({
      case_key: p.case_key,
      candidate_summary: p.summary,
      origin: `run:${run.id}`,
      human_score: null,
    })),
  };
  writeCalibrationLabels(labelsPath, labels);
  console.log(`wrote ${picked.length} unscored summaries from run ${run.id} to ${labelsPath}`);
  console.log('');
  console.log('Model summaries tend to be good, so most will score 4-5. Kappa needs');
  console.log('disagreement to be possible: add some weaker summaries by hand');
  console.log('(origin "handwritten-contrast") so the slice covers the whole scale,');
  console.log(`for at least ${MIN_CALIBRATION_LABELS} items. Then: pnpm evalctl calibrate --label`);
}

// ---------------------------------------------------------------------------
// --label
// ---------------------------------------------------------------------------

async function labelInteractively(flags: Flags, repoRoot: string): Promise<void> {
  const { labelsPath } = CALIBRATION_PATHS(repoRoot);
  const labels = loadCalibrationLabels(labelsPath);
  const judge = loadJudgeFile(flags.judge ? resolve(flags.judge) : DEFAULT_JUDGE_FILE(repoRoot));
  const golden = goldenCases(repoRoot);

  // Read lines through one buffered iterator rather than rl.question():
  // question() drops lines that arrive before it is called, which loses
  // answers when they are pasted or piped in.
  const rl = createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (text: string): Promise<string | null> => {
    process.stdout.write(text);
    const next = await lines.next();
    return next.done ? null : String(next.value);
  };
  try {
    if (!labels.labeler) {
      const who = (await ask('Your name or handle (recorded as the labeller): '))?.trim();
      if (!who) return;
      labels.labeler = who;
      writeCalibrationLabels(labelsPath, labels);
    }

    const todo = labels.items.filter((item) => flags.all || item.human_score === null);
    const scale = [...judge.config.rubric]
      .sort((a, b) => b.score - a.score)
      .map((a) => `  ${a.score} ${a.label}: ${a.definition}`)
      .join('\n');

    console.log(`\n${todo.length} to score. Read the rubric once:\n\n${scale}\n`);
    console.log('Answer 1-5, s to skip, q to save and stop. Grade against the REFERENCE.\n');

    for (const [i, item] of todo.entries()) {
      const g = golden.get(item.case_key);
      if (!g) throw new Error(`calibration item ${item.case_key} is not in the dataset`);
      console.log('─'.repeat(72));
      console.log(`[${i + 1}/${todo.length}] ${item.case_key}${item.human_score ? `  (currently ${item.human_score})` : ''}\n`);
      console.log(emailToText(g.input));
      console.log(`\nREFERENCE  ${g.expected.summary}`);
      console.log(`CANDIDATE  ${item.candidate_summary}\n`);

      const answer = await askScore(ask);
      if (answer === 'quit') break;
      if (answer === 'skip') continue;
      item.human_score = answer;
      writeCalibrationLabels(labelsPath, labels);
    }
  } finally {
    rl.close();
  }

  const done = labels.items.filter((i) => i.human_score !== null).length;
  console.log(`\n${done}/${labels.items.length} scored, saved to ${labelsPath}`);
  if (done >= MIN_CALIBRATION_LABELS) console.log('next: pnpm evalctl calibrate --rpm 10');
}

async function askScore(ask: (text: string) => Promise<string | null>): Promise<number | 'skip' | 'quit'> {
  for (;;) {
    const line = await ask('score> ');
    if (line === null) return 'quit'; // input ended
    const raw = line.trim().toLowerCase();
    if (raw === 'q') return 'quit';
    if (raw === 's') return 'skip';
    if (/^[1-5]$/.test(raw)) return Number(raw);
    console.log('  type 1, 2, 3, 4 or 5 (or s / q)');
  }
}

// ---------------------------------------------------------------------------
// compute
// ---------------------------------------------------------------------------

async function computeKappa(flags: Flags, repoRoot: string): Promise<void> {
  loadDotEnv(resolve(repoRoot, '.env'));
  const { labelsPath, resultsDir } = CALIBRATION_PATHS(repoRoot);
  if (!existsSync(labelsPath)) {
    throw new Error(`no ${labelsPath} yet — start with \`evalctl calibrate --init\``);
  }
  const labels = loadCalibrationLabels(labelsPath);
  const judge = loadJudgeFile(flags.judge ? resolve(flags.judge) : DEFAULT_JUDGE_FILE(repoRoot));
  const golden = goldenCases(repoRoot);

  const labelled = labels.items.filter((i): i is CalibrationItem & { human_score: number } => i.human_score !== null);
  const unlabelled = labels.items.length - labelled.length;
  console.log(`judge    ${judge.config.slug}@${judge.config.semver}  sha256:${shortHash(judge.contentHash)}  ${judge.config.model.provider}/${judge.config.model.id}`);
  console.log(`labels   ${labelled.length} scored by ${labels.labeler ?? '(unknown)'}${unlabelled ? `, ${unlabelled} not yet scored` : ''}`);
  if (labelled.length === 0) {
    console.log('\nnothing to compare yet — score the summaries first: pnpm evalctl calibrate --label');
    process.exitCode = 1;
    return;
  }

  const keyEnv = PROVIDER_API_KEY_ENV[judge.config.model.provider];
  if (!flags.replay && !process.env[keyEnv]) {
    throw new Error(`${keyEnv} is not set (the judge uses provider "${judge.config.model.provider}"); or pass --replay`);
  }

  const spend: JudgeSpend = { costUsd: 0, calls: 0, cacheHits: 0 };
  const storage = openStorage(repoRoot);
  const judgeFn = makeJudgeFn(
    judge,
    {
      cache: storage.cache,
      client: new ProviderModelClient({ openai: process.env.OPENAI_API_KEY, google: process.env.GOOGLE_GENERATIVE_AI_API_KEY }),
      replay: flags.replay,
      beforeNetworkCall: flags.rpm ? createRateLimiter(flags.rpm) : undefined,
    },
    spend,
    { maxCostUsd: Number.POSITIVE_INFINITY, spentBeforeUsd: 0 },
  );

  console.log('');
  let graded;
  try {
    graded = await Promise.all(
      labelled.map(async (item) => {
        const g = golden.get(item.case_key);
        if (!g) throw new Error(`calibration item ${item.case_key} is not in the dataset`);
        try {
          const verdict = await judgeFn({ input: g.input, reference: g.expected.summary, candidate: item.candidate_summary });
          return { item, verdict };
        } catch (error) {
          if (error instanceof ScoreUnavailableError) return { item, error: error.message };
          throw error;
        }
      }),
    );
  } catch (error) {
    await storage.store.close();
    throw error;
  }

  const failed = graded.filter((g) => 'error' in g);
  if (failed.length) {
    for (const f of failed) console.log(`  ⚠ ${f.item.case_key}: ${'error' in f ? f.error : ''}`);
    console.log(`\nthe judge could not score ${failed.length} item(s); kappa needs every item. Rerun (cached ones are free).`);
    process.exitCode = 1;
    await storage.store.close();
    return;
  }

  const rows = graded.map((g) => ({
    case_key: g.item.case_key,
    candidate_summary: g.item.candidate_summary,
    human_score: g.item.human_score,
    judge_score: 'verdict' in g ? g.verdict!.score : 0,
    rationale: 'verdict' in g ? g.verdict!.rationale : '',
  }));
  const k = quadraticWeightedKappa(rows.map((r) => [r.human_score, r.judge_score] as const));
  const enough = k.n >= MIN_CALIBRATION_LABELS;
  const passed = enough && k.kappa !== null && k.kappa >= KAPPA_THRESHOLD;

  // Disagreements first, largest first: that's where the rubric or the
  // labels need a second look.
  const sorted = [...rows].sort(
    (a, b) => Math.abs(b.human_score - b.judge_score) - Math.abs(a.human_score - a.judge_score),
  );
  console.log('  human  judge  case');
  for (const r of sorted) {
    const gap = Math.abs(r.human_score - r.judge_score);
    console.log(`    ${r.human_score}      ${r.judge_score}${gap >= 2 ? '  ⚠' : gap === 1 ? '  ·' : '   '}  ${r.case_key}`);
    if (gap >= 2) console.log(`                judge: ${r.rationale}`);
  }

  const resultPath = writeCalibrationResult(resultsDir, {
    judge: {
      slug: judge.config.slug,
      semver: judge.config.semver,
      content_hash: judge.contentHash,
      model: `${judge.config.model.provider}/${judge.config.model.id}`,
    },
    labels_hash: labelsHash(labels),
    labeler: labels.labeler,
    n: k.n,
    kappa: k.kappa,
    threshold: KAPPA_THRESHOLD,
    passed,
    exact_agreement: k.exactAgreement,
    mean_abs_diff: k.meanAbsDiff,
    computed_at: new Date().toISOString(),
    items: rows,
  });

  // Git keeps the labels and the result; Postgres gets a mirror, so κ sits
  // on the judge_versions row and labels can be joined to runs (plan §5).
  if (storage.pg) {
    try {
      await storage.pg.mirrorJudge(judge);
      await storage.pg.setJudgeKappa(judge.contentHash, k.kappa);
      await storage.pg.saveHumanLabels(labels);
    } finally {
      await storage.store.close();
    }
  } else {
    await storage.store.close();
  }

  console.log('');
  console.log(`κ (quadratic-weighted)  ${k.kappa === null ? 'undefined: every score was the same, so agreement says nothing' : k.kappa.toFixed(3)}`);
  console.log(`exact agreement         ${(k.exactAgreement * 100).toFixed(0)}%   mean |human − judge| ${k.meanAbsDiff.toFixed(2)}`);
  console.log(`judge calls             ${spend.calls} (${spend.cacheHits} from cache)`);
  console.log(`result                  ${resultPath}`);
  console.log('');
  if (passed) {
    console.log(`✅ calibrated: κ ≥ ${KAPPA_THRESHOLD}. summary_relevance from this judge version now gates merges.`);
    console.log('   Commit calibration/ so CI sees it.');
  } else {
    const why = !enough
      ? `only ${k.n} labels; at least ${MIN_CALIBRATION_LABELS} are needed`
      : `κ is below ${KAPPA_THRESHOLD}`;
    console.log(`🟡 not calibrated (${why}). summary_relevance stays advisory: it is scored and reported, but cannot block a merge.`);
    console.log('   Look at the ⚠ rows: either the rubric needs sharper anchors (a new judge version) or a label needs another look.');
    process.exitCode = 1;
  }
}

function goldenCases(repoRoot: string): Map<string, DatasetCase> {
  const dataset = loadDataset(resolve(repoRoot, 'datasets/support-emails'));
  return new Map(dataset.cases.map((c) => [c.case.case_key, c.case]));
}
