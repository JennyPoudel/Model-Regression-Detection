/**
 * `evalctl compare` and `evalctl gate`: resolve a baseline, hand both runs'
 * stored evidence to the pure comparator, print the result.
 *
 * Everything here reads files. No model is ever called, so this can be
 * re-run as often as you like for free (plan §1).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { contentHash, loadDataset, shortHash, type DatasetCase } from '@regression-gate/core';
import {
  compareRuns,
  GateConfigSchema,
  type BaselineConfidence,
  type Comparison,
  type GateConfig,
} from '@regression-gate/compare';
import {
  errorFraction,
  findRun,
  isSample,
  judgeOf,
  listRuns,
  toEvidence,
  type LoadedRun,
} from './run-records.js';

interface CompareFlags {
  baseline?: string;
  current?: string;
}

function parseCompareFlags(command: string, argv: string[]): CompareFlags {
  const flags: CompareFlags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--baseline') flags.baseline = argv[++i];
    else if (arg === '--current') flags.current = argv[++i];
    else throw new Error(`evalctl ${command}: unknown flag "${arg}"`);
  }
  return flags;
}

export function loadGateConfig(path: string): GateConfig {
  return GateConfigSchema.parse(parseYaml(readFileSync(path, 'utf8')) ?? {});
}

const modelKey = (run: LoadedRun) => contentHash(run.record.model);
const describeJudge = (run: LoadedRun) =>
  run.record.judge ? `${run.record.judge.slug}@${run.record.judge.semver} #${shortHash(run.record.judge.content_hash).slice(0, 7)}` : 'none';
const describeModel = (run: LoadedRun) =>
  `${run.record.model.provider ?? 'openai'}/${run.record.model.id}`;

/** What differs between the runs besides the prompt (plan §6). */
function configDrift(baseline: LoadedRun, current: LoadedRun): Comparison['config_drift'] {
  const drift: Comparison['config_drift'] = {};
  if (modelKey(baseline) !== modelKey(current)) {
    drift.model = { baseline: baseline.record.model, current: current.record.model };
  }
  if (baseline.record.dataset.content_hash !== current.record.dataset.content_hash) {
    drift.dataset = {
      baseline: shortHash(baseline.record.dataset.content_hash),
      current: shortHash(current.record.dataset.content_hash),
    };
  }
  // Local scorers are recomputed for both runs from stored outputs, so
  // only the judge can make two runs' scores incomparable.
  if (judgeOf(baseline) !== judgeOf(current)) {
    drift.judge = { baseline: describeJudge(baseline), current: describeJudge(current) };
  }
  return drift;
}

/**
 * How many cases two runs share whose golden content is unchanged, and
 * whether "unchanged" could actually be checked.
 */
function overlap(baseline: LoadedRun, current: LoadedRun): { shared: number; checked: boolean } {
  const sameDataset = baseline.record.dataset.content_hash === current.record.dataset.content_hash;
  const baseHashes = baseline.record.case_hashes;
  const currHashes = current.record.case_hashes;
  const currKeys = new Set(current.record.results.map((r) => r.case_key));
  const sharedKeys = baseline.record.results.map((r) => r.case_key).filter((k) => currKeys.has(k));
  if (sameDataset) return { shared: sharedKeys.length, checked: true };
  if (!baseHashes || !currHashes) return { shared: sharedKeys.length, checked: false };
  return { shared: sharedKeys.filter((k) => baseHashes[k] && baseHashes[k] === currHashes[k]).length, checked: true };
}

/**
 * Baseline resolution is a policy, not a query (plan §6). Until Postgres and
 * a `baselines` table exist, "main" is approximated by "earlier run records".
 * Newest first, the first match wins:
 *
 *   1. --baseline <run>                                       → exact
 *   2. same model and judge, and every shared case's content
 *      provably unchanged (same dataset, or per-case hashes)  → exact
 *   3. same model and judge, but the dataset changed and the
 *      baseline predates per-case hashes                      → degraded
 *   4. differs in model or judge                              → degraded
 *   5. no earlier run shares a case                           → none
 *
 * Datasets may differ: only the intersection of unchanged cases is compared
 * (plan §6). Added, removed and edited cases are reported on their own line
 * and never count as regressions, so growing the golden set doesn't reset
 * the gate.
 *
 * Runs that were mostly errors, aborted on the cost cap, or were only a
 * --limit sample are never baselines.
 */
function resolveBaseline(
  runs: LoadedRun[],
  current: LoadedRun,
  explicit: string | undefined,
  runsDir: string,
  config: GateConfig,
): { baseline: LoadedRun | null; confidence: BaselineConfidence; how: string } {
  if (explicit) {
    return { baseline: findRun(runsDir, explicit), confidence: 'exact', how: 'chosen with --baseline' };
  }

  const usable = runs
    .filter((r) => r.id !== current.id && r.record.started_at < current.record.started_at)
    .filter((r) => !r.record.summary.aborted_on_cost_cap && errorFraction(r) <= config.max_excluded_fraction)
    .filter((r) => !isSample(r, runs))
    .map((r) => ({ run: r, ...overlap(r, current) }))
    .filter((c) => c.shared > 0)
    .reverse(); // newest first

  const sameConfig = (r: LoadedRun) => modelKey(r) === modelKey(current) && judgeOf(r) === judgeOf(current);
  const sameDataset = (r: LoadedRun) => r.record.dataset.content_hash === current.record.dataset.content_hash;
  const shared = (n: number) => `${n} shared case${n === 1 ? '' : 's'}`;

  const exact = usable.find((c) => sameConfig(c.run) && c.checked);
  if (exact) {
    const how = sameDataset(exact.run)
      ? 'latest earlier run, same dataset, model and judge'
      : `latest earlier run with the same model and judge; dataset changed, compared on ${shared(exact.shared)} with unchanged content`;
    return { baseline: exact.run, confidence: 'exact', how };
  }

  const unchecked = usable.find((c) => sameConfig(c.run));
  if (unchecked) {
    return {
      baseline: unchecked.run,
      confidence: 'degraded',
      how: `latest earlier run with the same model and judge, but it predates per-case hashes, so edited cases among the ${shared(unchecked.shared)} can't be detected`,
    };
  }

  if (usable[0]) {
    return { baseline: usable[0].run, confidence: 'degraded', how: 'latest earlier run, but it differs in model or judge' };
  }
  return { baseline: null, confidence: 'none', how: 'no earlier run shares a case with this one' };
}

export async function runComparison(
  command: 'compare' | 'gate',
  argv: string[],
  paths: { runsDir: string; datasetDir: string; gateConfig: string },
): Promise<{ comparison: Comparison; current: LoadedRun; baseline: LoadedRun | null; how: string }> {
  const flags = parseCompareFlags(command, argv);
  const config = loadGateConfig(paths.gateConfig);
  const runs = listRuns(paths.runsDir);
  if (runs.length === 0) throw new Error(`no run records in ${paths.runsDir} — run \`evalctl run\` first`);

  const current = flags.current ? findRun(paths.runsDir, flags.current) : runs[runs.length - 1]!;
  const { baseline, confidence, how } = resolveBaseline(runs, current, flags.baseline, paths.runsDir, config);

  // The dataset in git is the truth for labels and tags (plan §4).
  const dataset = loadDataset(paths.datasetDir);
  const casesByKey = new Map<string, DatasetCase>(dataset.cases.map((c) => [c.case.case_key, c.case]));
  const mustPassKeys = new Set(
    dataset.cases.filter((c) => c.case.tags.includes(config.must_pass_tag)).map((c) => c.case.case_key),
  );

  const comparison = compareRuns(
    baseline ? await toEvidence(baseline, casesByKey) : null,
    await toEvidence(current, casesByKey),
    { config, mustPassKeys, confidence, configDrift: baseline ? configDrift(baseline, current) : {} },
  );

  // Materialised on purpose (plan §5): the verdict actually enforced is kept
  // even if the thresholds are retuned later. Re-deciding writes a new file.
  const outDir = join(paths.runsDir, 'comparisons');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(
    join(outDir, `${stamp}-${shortHash(contentHash([current.id, baseline?.id ?? null]))}.json`),
    JSON.stringify({ gate_config: config, baseline_how: how, ...comparison }, null, 2),
  );

  return { comparison, current, baseline, how };
}

// ---------------------------------------------------------------------------
// printing
// ---------------------------------------------------------------------------

const BADGE = { pass: '✅ PASS', warn: '🟡 WARN', fail: '🔴 FAIL' } as const;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const signed = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}`;

function describeRun(run: LoadedRun): string {
  const r = run.record;
  return `${run.id}  ${r.prompt.slug}@${r.prompt.semver} #${shortHash(r.prompt.content_hash).slice(0, 7)}  ${describeModel(run)}  judge=${describeJudge(run)}  cases=${r.results.length}`;
}

export function printComparison(
  result: Awaited<ReturnType<typeof runComparison>>,
  datasetDir: string,
): void {
  const { comparison: c, current, baseline, how } = result;

  const badge = c.status === 'infra_failed' ? '⚫ INFRA FAILURE' : BADGE[c.verdict!];
  console.log(`verdict   ${badge}`);
  console.log(`reason    ${c.reason}`);
  console.log(`current   ${describeRun(current)}`);
  console.log(`baseline  ${baseline ? describeRun(baseline) : '(none)'}`);
  console.log(`          ${how}; confidence: ${c.confidence}`);
  if (c.status === 'infra_failed' || !baseline) return;

  console.log('');
  const header = ['scorer', 'gating', 'baseline', 'current', 'Δ pp', '95% CI Δ', 'p', 'n'];
  const rows = c.scorers.map((s) => [
    s.scorer,
    s.gating ? 'yes' : 'no',
    pct(s.baseline_pass_rate),
    pct(s.current_pass_rate),
    signed(s.delta_pp),
    `[${signed(s.delta_ci_pp[0])}, ${signed(s.delta_ci_pp[1])}]`,
    s.p_value.toFixed(2),
    String(s.n),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  for (const row of [header, ...rows]) console.log('  ' + row.map((cell, i) => cell.padEnd(widths[i]!)).join('  '));

  // Regressions first: the only part anyone reads under pressure (plan §11).
  const golden = new Map(loadDataset(datasetDir).cases.map((x) => [x.case.case_key, x.case]));
  const outputOf = (run: LoadedRun, key: string) => run.record.results.find((r) => r.case_key === key);
  const regressions = c.transitions.filter((t) => t.kind === 'regression');
  console.log('');
  console.log(`regressions (${regressions.length})`);
  for (const t of regressions) {
    const g = golden.get(t.case_key);
    const before = outputOf(baseline, t.case_key)?.output as { category?: string; summary?: string } | null;
    const after = outputOf(current, t.case_key)?.output as { category?: string; summary?: string } | null;
    const mustPass = g?.tags.includes('must-pass') ? '  [must-pass]' : '';
    console.log(`  ✗ ${t.case_key}  (${t.scorer})${mustPass}`);
    console.log(`      expected  ${g?.expected.category}  ${g?.expected.summary}`);
    console.log(`      baseline  ${before?.category ?? '(no valid output)'}  ${before?.summary ?? ''}`);
    console.log(`      current   ${after?.category ?? '(no valid output)'}  ${after?.summary ?? ''}`);
    if (t.scorer === 'summary_relevance') {
      // The judge's reasoning is what makes a summary regression debuggable (plan §7).
      const judged = (run: LoadedRun) =>
        run.record.scores?.find((row) => row.case_key === t.case_key && row.scorer === 'summary_relevance');
      const b = judged(baseline);
      const a = judged(current);
      console.log(`      judge     ${b?.raw_value ?? '?'}/5 → ${a?.raw_value ?? '?'}/5  ${a?.rationale ?? ''}`);
    }
  }

  const improved = [...new Set(c.transitions.filter((t) => t.kind === 'improvement').map((t) => t.case_key))];
  console.log(`improvements (${improved.length})${improved.length ? ': ' + improved.join(', ') : ''}`);

  const stableFail = [
    ...new Set(c.transitions.filter((t) => t.kind === 'stable_fail' && t.scorer === 'category_exact').map((t) => t.case_key)),
  ];
  if (stableFail.length) console.log(`failing on both runs (${stableFail.length}): ${stableFail.join(', ')}`);

  console.log(
    `added ${c.counts.added} · removed ${c.counts.removed} · edited ${c.counts.edited} · excluded ${c.counts.excluded} · comparable ${c.comparable_cases}` +
      (c.counts.added || c.counts.removed || c.counts.edited ? '  (only the comparable cases decide the verdict)' : ''),
  );
  const drift = Object.keys(c.config_drift);
  console.log(`config drift: ${drift.length ? drift.join(', ') : 'none — only the prompt differs (the good case)'}`);
}

export const DEFAULT_PATHS = (repoRoot: string) => ({
  runsDir: resolve(repoRoot, '.runs'),
  datasetDir: resolve(repoRoot, 'datasets/support-emails'),
  gateConfig: resolve(repoRoot, 'gate.config.yaml'),
});
