/**
 * RunStore on Postgres (plan §5).
 *
 * Writes happen in three steps, so a crash is visible rather than silent:
 *
 *   startRun   mirror the prompt/dataset/judge versions by content hash
 *              (insert if new), then insert the eval_runs row as 'running',
 *              before a single model call is made
 *   finishRun  in one transaction: every case_result, every score, and the
 *              run's totals and status 'succeeded'
 *   failRun    status 'failed', with the error
 *
 * Reads rebuild the same RunRecord the file store holds, so the comparator
 * cannot tell which store it is reading.
 */
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import {
  contentHash,
  type CalibrationLabels,
  type LoadedDataset,
  type LoadedDatasetCase,
  type LoadedJudge,
  type LoadedPrompt,
} from '@regression-gate/core';
import type { ScoreRow } from '@regression-gate/scorers';
import type { Db } from './client.js';
import {
  caseResults,
  caseTransitions,
  comparisons,
  datasetCases,
  datasetVersions,
  evalRuns,
  humanLabels,
  judgeVersions,
  promptVersions,
  scores,
} from './schema.js';
import {
  pickRun,
  type LoadedRun,
  type RunContext,
  type RunHandle,
  type RunRecord,
  type RunStore,
  type SaveComparisonInput,
  type StoredCaseResult,
} from './records.js';

/** One version of each artifact as the database sees it: identity and hash, with the body when it is known. */
export interface ArtifactRefs {
  prompt: { slug: string; semver: string; contentHash: string; body: unknown | null };
  dataset: { name: string; contentHash: string; caseCount: number; cases: LoadedDatasetCase[] | null };
  judge: {
    slug: string;
    semver: string;
    contentHash: string;
    model: string;
    rubric: unknown | null;
    params: unknown;
  } | null;
  gitSha: string | null;
}

function refsFromContext(ctx: Pick<RunContext, 'prompt' | 'dataset' | 'judge' | 'gitSha'>): ArtifactRefs {
  return {
    prompt: {
      slug: ctx.prompt.config.slug,
      semver: ctx.prompt.config.semver,
      contentHash: ctx.prompt.contentHash,
      body: ctx.prompt.config,
    },
    dataset: {
      name: ctx.dataset.manifest.name,
      contentHash: ctx.dataset.datasetHash,
      caseCount: ctx.dataset.cases.length,
      cases: ctx.dataset.cases,
    },
    judge: ctx.judge ? judgeRow(ctx.judge) : null,
    gitSha: ctx.gitSha,
  };
}

/** Rows per INSERT: keeps every statement well under Postgres' parameter limit. */
const CHUNK = 200;

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

export class PgRunStore implements RunStore {
  readonly description: string;

  constructor(
    private readonly db: Db,
    private readonly closeConnection: () => Promise<void> = async () => {},
    where = 'Postgres',
  ) {
    this.description = where;
  }

  // -------------------------------------------------------------------------
  // artifact plane: mirror from git, by content hash
  // -------------------------------------------------------------------------

  /**
   * Insert the prompt/dataset/judge versions if they are new; return their
   * ids. Bodies are optional only for runs imported from before Postgres,
   * whose exact prompt or judge file may no longer exist anywhere.
   */
  async mirror(refs: ArtifactRefs) {
    return this.db.transaction(async (tx) => {
      const { prompt, dataset, judge } = refs;
      const unavailable = { unavailable: 'imported from a pre-Postgres run record; this version could not be recovered from git' };

      await tx
        .insert(promptVersions)
        .values({
          slug: prompt.slug,
          contentHash: prompt.contentHash,
          semver: prompt.semver,
          body: prompt.body ?? unavailable,
          gitSha: refs.gitSha,
        })
        .onConflictDoNothing();
      const [p] = await tx
        .select({ id: promptVersions.id })
        .from(promptVersions)
        .where(and(eq(promptVersions.slug, prompt.slug), eq(promptVersions.contentHash, prompt.contentHash)));

      const inserted = await tx
        .insert(datasetVersions)
        .values({ name: dataset.name, contentHash: dataset.contentHash, caseCount: dataset.caseCount, gitSha: refs.gitSha })
        .onConflictDoNothing()
        .returning({ id: datasetVersions.id });
      const [d] = await tx
        .select({ id: datasetVersions.id })
        .from(datasetVersions)
        .where(and(eq(datasetVersions.name, dataset.name), eq(datasetVersions.contentHash, dataset.contentHash)));
      // A dataset version is immutable: its cases are written once, with it.
      if (inserted.length > 0 && dataset.cases) {
        for (const batch of chunks(dataset.cases)) {
          await tx.insert(datasetCases).values(
            batch.map(({ case: c, contentHash: hash }) => ({
              datasetVersionId: d!.id,
              caseKey: c.case_key,
              input: c.input,
              expected: c.expected,
              difficulty: c.difficulty,
              tags: c.tags,
              notes: c.notes,
              contentHash: hash,
            })),
          );
        }
      }

      let judgeVersionId: string | null = null;
      if (judge) {
        await tx
          .insert(judgeVersions)
          .values({ ...judge, rubric: judge.rubric ?? unavailable })
          .onConflictDoNothing();
        const [j] = await tx
          .select({ id: judgeVersions.id })
          .from(judgeVersions)
          .where(eq(judgeVersions.contentHash, judge.contentHash));
        judgeVersionId = j!.id;
      }

      return { promptVersionId: p!.id, datasetVersionId: d!.id, judgeVersionId };
    });
  }

  /** Insert a judge version if new, outside a run (calibration can come first). */
  async mirrorJudge(judge: LoadedJudge): Promise<void> {
    await this.db
      .insert(judgeVersions)
      .values(judgeRow(judge))
      .onConflictDoNothing();
  }

  /** Record a judge version's calibration result (plan §7: store the κ on the row). */
  async setJudgeKappa(judgeHash: string, kappa: number | null): Promise<void> {
    await this.db.update(judgeVersions).set({ kappa }).where(eq(judgeVersions.contentHash, judgeHash));
  }

  /** Mirror the scored calibration labels. Git's file stays the truth; a re-score overwrites. */
  async saveHumanLabels(labels: CalibrationLabels): Promise<void> {
    const scored = labels.items.filter((i) => i.human_score !== null);
    if (!labels.labeler || scored.length === 0) return;
    for (const batch of chunks(scored)) {
      await this.db
        .insert(humanLabels)
        .values(
          batch.map((i) => ({
            caseKey: i.case_key,
            scorer: labels.scorer,
            labeler: labels.labeler!,
            candidateSummary: i.candidate_summary,
            humanValue: i.human_score!,
          })),
        )
        .onConflictDoUpdate({
          target: [humanLabels.caseKey, humanLabels.scorer, humanLabels.labeler, humanLabels.candidateSummary],
          set: { humanValue: sql`excluded.human_value`, labeledAt: sql`now()` },
        });
    }
  }

  // -------------------------------------------------------------------------
  // execution plane
  // -------------------------------------------------------------------------

  async startRun(ctx: RunContext, runKey: string, startedAt: Date): Promise<RunHandle> {
    const ids = await this.mirror(refsFromContext(ctx));
    const model = ctx.prompt.config.model;
    return this.insertRun(ids, {
      runKey,
      trigger: ctx.trigger,
      model: model.id,
      modelParams: model,
      gitSha: ctx.gitSha,
      branch: ctx.branch,
      prNumber: ctx.prNumber,
      actor: ctx.actor,
      startedAt,
    });
  }

  private async insertRun(
    ids: { promptVersionId: string; datasetVersionId: string; judgeVersionId: string | null },
    run: {
      runKey: string;
      trigger: RunContext['trigger'];
      model: string;
      modelParams: unknown;
      gitSha: string | null;
      branch: string | null;
      prNumber: number | null;
      actor: string | null;
      startedAt: Date;
    },
  ): Promise<RunHandle> {
    return this.db.transaction(async (tx) => {
      // Same run_key again (a retry, or the same config re-run): next attempt.
      const [prev] = await tx
        .select({ attempt: max(evalRuns.attempt) })
        .from(evalRuns)
        .where(eq(evalRuns.runKey, run.runKey));
      const attempt = (prev?.attempt ?? 0) + 1;

      const [row] = await tx
        .insert(evalRuns)
        .values({ ...ids, ...run, attempt, status: 'running', suiteVersion: 'pending' })
        .returning({ id: evalRuns.id });
      return { id: row!.id, runKey: run.runKey, startedAt: run.startedAt, attempt };
    });
  }

  /**
   * Bring a run recorded before Postgres (a .runs/ file) into the database,
   * with whatever artifact bodies could be recovered. Idempotent: a run with
   * the same run_key and start time is already there.
   */
  async importRun(
    record: RunRecord,
    sources: { prompt: LoadedPrompt | null; dataset: LoadedDataset | null; judge: LoadedJudge | null },
  ): Promise<'imported' | 'exists'> {
    const startedAt = new Date(record.started_at);
    const [existing] = await this.db
      .select({ id: evalRuns.id })
      .from(evalRuns)
      .where(and(eq(evalRuns.runKey, record.run_key), eq(evalRuns.startedAt, startedAt)));
    if (existing) return 'exists';

    const ids = await this.mirror({
      prompt: {
        slug: record.prompt.slug,
        semver: record.prompt.semver,
        contentHash: record.prompt.content_hash,
        body: sources.prompt?.config ?? null,
      },
      dataset: {
        name: record.dataset.name,
        contentHash: record.dataset.content_hash,
        caseCount: sources.dataset?.cases.length ?? record.dataset.case_count ?? record.results.length,
        cases: sources.dataset?.cases ?? null,
      },
      judge: record.judge
        ? sources.judge
          ? judgeRow(sources.judge)
          : {
              slug: record.judge.slug,
              semver: record.judge.semver,
              contentHash: record.judge.content_hash,
              model: record.judge.model,
              rubric: null,
              params: {},
            }
        : null,
      gitSha: null,
    });
    const handle = await this.insertRun(ids, {
      runKey: record.run_key,
      trigger: record.replay ? 'replay' : 'manual',
      model: record.model.id,
      modelParams: record.model,
      gitSha: null,
      branch: null,
      prNumber: null,
      actor: null,
      startedAt,
    });
    await this.finishRun(handle, record);
    return 'imported';
  }

  async finishRun(handle: RunHandle, record: RunRecord): Promise<LoadedRun> {
    await this.db.transaction(async (tx) => {
      const resultIds = new Map<string, string>();
      for (const batch of chunks(record.results)) {
        const rows = await tx
          .insert(caseResults)
          .values(
            batch.map((r) => ({
              runId: handle.id,
              caseKey: r.case_key,
              caseContentHash: record.case_hashes?.[r.case_key] ?? null,
              rawOutput: r.raw_output ?? null,
              parsedOutput: r.output ?? null,
              parseOk: r.parse_ok ?? r.output != null,
              latencyMs: r.latencyMs,
              promptTokens: r.promptTokens,
              completionTokens: r.completionTokens,
              costUsd: r.costUsd,
              cacheHit: r.cacheHit,
              retries: r.retries,
              error: r.error ?? null,
            })),
          )
          .returning({ id: caseResults.id, caseKey: caseResults.caseKey });
        for (const row of rows) resultIds.set(row.caseKey, row.id);
      }

      for (const batch of chunks(record.scores ?? [])) {
        await tx.insert(scores).values(
          batch.map((s) => ({
            caseResultId: resultIds.get(s.case_key)!,
            runId: handle.id,
            caseKey: s.case_key,
            scorer: s.scorer,
            scorerVersion: s.scorer_version,
            value: s.value,
            rawValue: s.raw_value,
            passed: s.passed,
            gating: s.gating,
            rationale: s.rationale,
          })),
        );
      }

      await tx
        .update(evalRuns)
        .set({
          status: 'succeeded',
          suiteVersion: record.suite_version ?? 'unknown',
          judgeGating: record.judge?.gating ?? false,
          judgeCalibration: record.judge?.calibration ?? null,
          replay: record.replay,
          finishedAt: new Date(handle.startedAt.getTime() + record.elapsed_ms),
          costUsd: record.summary.total_cost_usd ?? 0,
          judgeCostUsd: record.summary.judge_cost_usd ?? 0,
          cacheHitRate: record.summary.cache_hit_rate ?? null,
          abortedOnCostCap: record.summary.aborted_on_cost_cap,
          unavailable: record.unavailable ?? [],
        })
        .where(eq(evalRuns.id, handle.id));
    });

    // The trend surface reads this view; refresh it after every run (plan §5).
    await this.db.execute(sql`refresh materialized view run_scorecards`);
    return { id: handle.id, location: `postgres eval_runs ${handle.id}`, record };
  }

  async failRun(handle: RunHandle, error: string): Promise<void> {
    await this.db
      .update(evalRuns)
      .set({ status: 'failed', error, finishedAt: new Date() })
      .where(eq(evalRuns.id, handle.id));
  }

  // -------------------------------------------------------------------------
  // reading runs back as RunRecords
  // -------------------------------------------------------------------------

  async listRuns(): Promise<LoadedRun[]> {
    const runs = await this.db
      .select({
        run: evalRuns,
        prompt: { slug: promptVersions.slug, semver: promptVersions.semver, hash: promptVersions.contentHash },
        dataset: { name: datasetVersions.name, hash: datasetVersions.contentHash, count: datasetVersions.caseCount },
        judge: {
          slug: judgeVersions.slug,
          semver: judgeVersions.semver,
          hash: judgeVersions.contentHash,
          model: judgeVersions.model,
        },
      })
      .from(evalRuns)
      .innerJoin(promptVersions, eq(promptVersions.id, evalRuns.promptVersionId))
      .innerJoin(datasetVersions, eq(datasetVersions.id, evalRuns.datasetVersionId))
      .leftJoin(judgeVersions, eq(judgeVersions.id, evalRuns.judgeVersionId))
      .where(eq(evalRuns.status, 'succeeded'))
      .orderBy(asc(evalRuns.startedAt), asc(evalRuns.id));
    if (runs.length === 0) return [];

    const runIds = runs.map((r) => r.run.id);
    const results = await this.db
      .select()
      .from(caseResults)
      .where(inArray(caseResults.runId, runIds))
      .orderBy(asc(caseResults.caseKey));
    const scoreRows = await this.db
      .select()
      .from(scores)
      .where(inArray(scores.runId, runIds))
      .orderBy(asc(scores.id));

    const resultsByRun = groupBy(results, (r) => r.runId);
    const scoresByRun = groupBy(scoreRows, (s) => s.runId);

    return runs.map(({ run, prompt, dataset, judge }) => {
      const rs = resultsByRun.get(run.id) ?? [];
      const record: RunRecord = {
        run_key: run.runKey,
        prompt: { slug: prompt.slug, semver: prompt.semver ?? '', content_hash: prompt.hash },
        dataset: { name: dataset.name, content_hash: dataset.hash, case_count: dataset.count },
        case_hashes: Object.fromEntries(
          rs.filter((r) => r.caseContentHash).map((r) => [r.caseKey, r.caseContentHash!]),
        ),
        model: run.modelParams as RunRecord['model'],
        suite_version: run.suiteVersion,
        judge: judge
          ? {
              slug: judge.slug,
              semver: judge.semver ?? '',
              content_hash: judge.hash,
              model: judge.model,
              gating: run.judgeGating,
              calibration: run.judgeCalibration ?? '',
            }
          : undefined,
        unavailable: run.unavailable as RunRecord['unavailable'],
        replay: run.replay,
        started_at: run.startedAt!.toISOString(),
        elapsed_ms: run.finishedAt && run.startedAt ? run.finishedAt.getTime() - run.startedAt.getTime() : 0,
        summary: {
          case_count: rs.length,
          error_count: rs.filter((r) => r.error).length,
          aborted_on_cost_cap: run.abortedOnCostCap,
          cache_hit_rate: run.cacheHitRate ?? undefined,
          total_cost_usd: run.costUsd,
          judge_cost_usd: run.judgeCostUsd,
          parse_failure_count: rs.filter((r) => !r.error && !r.parseOk).length,
        },
        results: rs.map(
          (r): StoredCaseResult => ({
            case_key: r.caseKey,
            output: r.parsedOutput ?? null,
            raw_output: r.rawOutput,
            parse_ok: r.parseOk,
            cacheHit: r.cacheHit,
            latencyMs: r.latencyMs ?? 0,
            promptTokens: r.promptTokens ?? 0,
            completionTokens: r.completionTokens ?? 0,
            costUsd: r.costUsd,
            retries: r.retries,
            ...(r.error ? { error: r.error } : {}),
          }),
        ),
        scores: (scoresByRun.get(run.id) ?? []).map(
          (s): ScoreRow => ({
            case_key: s.caseKey,
            scorer: s.scorer,
            scorer_version: s.scorerVersion,
            value: s.value,
            raw_value: s.rawValue,
            passed: s.passed,
            gating: s.gating,
            rationale: s.rationale,
          }),
        ),
      };
      return { id: run.id, location: `postgres eval_runs ${run.id}`, record };
    });
  }

  async findRun(ref: string): Promise<LoadedRun> {
    const runs = await this.listRuns();
    // Also accept a run_key prefix, the id a human is most likely to have seen.
    const byKey = runs.filter((r) => r.record.run_key.startsWith(ref));
    if (byKey.length > 0) return byKey[byKey.length - 1]!;
    return pickRun(runs, ref, 'Postgres');
  }

  // -------------------------------------------------------------------------
  // decision plane
  // -------------------------------------------------------------------------

  async saveComparison({ comparison: c, gateConfig, baselineHow }: SaveComparisonInput): Promise<string> {
    return this.db.transaction(async (tx) => {
      const gateConfigHash = contentHash(gateConfig);
      const [row] = await tx
        .insert(comparisons)
        .values({
          runId: c.current_run_id,
          baselineRunId: c.baseline_run_id,
          status: c.status,
          verdict: c.verdict,
          confidence: c.confidence,
          baselineHow,
          comparableCases: c.comparable_cases,
          reason: c.reason,
          stats: c.scorers,
          findings: c.findings,
          counts: c.counts,
          configDrift: c.config_drift,
          gateConfig,
          gateConfigHash,
        })
        // The same decision (same runs, same thresholds) was already made:
        // the comparator is deterministic, so the stored row is identical.
        .onConflictDoNothing()
        .returning({ id: comparisons.id });

      if (!row) {
        const [existing] = await tx
          .select({ id: comparisons.id })
          .from(comparisons)
          .where(
            and(
              eq(comparisons.runId, c.current_run_id),
              c.baseline_run_id === null
                ? sql`${comparisons.baselineRunId} is null`
                : eq(comparisons.baselineRunId, c.baseline_run_id),
              eq(comparisons.gateConfigHash, gateConfigHash),
            ),
          );
        return `postgres comparisons ${existing!.id} (already recorded)`;
      }

      for (const batch of chunks(c.transitions)) {
        await tx.insert(caseTransitions).values(
          batch.map((t) => ({
            comparisonId: row.id,
            caseKey: t.case_key,
            scorer: t.scorer,
            kind: t.kind,
            beforeValue: t.before_value,
            afterValue: t.after_value,
          })),
        );
      }
      return `postgres comparisons ${row.id}`;
    });
  }

  async close(): Promise<void> {
    await this.closeConnection();
  }
}

function judgeRow(judge: LoadedJudge) {
  return {
    slug: judge.config.slug,
    semver: judge.config.semver,
    contentHash: judge.contentHash,
    model: `${judge.config.model.provider}/${judge.config.model.id}`,
    rubric: judge.config,
    params: { temperature: judge.config.model.temperature, seed: judge.config.model.seed ?? null },
  };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    let list = map.get(k);
    if (!list) map.set(k, (list = []));
    list.push(item);
  }
  return map;
}
