/**
 * The Postgres schema (plan §5), in three planes:
 *
 *   ARTIFACT PLANE   prompt/dataset/judge versions, mirrored from git by
 *                    content hash. Git stays the source of truth (plan
 *                    Decision 02); these rows exist so every result can be
 *                    joined to exactly what produced it.
 *   EXECUTION PLANE  runs, per-case results, scores, the LLM cache.
 *                    Append-only evidence.
 *   DECISION PLANE   baselines, comparisons, transitions, alerts. Derived
 *                    from evidence, materialised so the verdict that was
 *                    enforced is kept even after thresholds are retuned.
 *
 * Differences from the plan's sketch, each forced by how the system grew:
 *   - case_results.case_content_hash: which version of the golden case a
 *     run answered, so runs on different dataset versions compare only on
 *     unchanged cases.
 *   - comparisons.baseline_run_id is nullable: "no baseline; this run
 *     becomes one" is a decision worth recording too.
 *   - comparisons are unique per (run, baseline, gate config), not per
 *     (run, baseline): re-deciding under new thresholds adds a row and
 *     never rewrites the old one; re-running the same decision is a no-op.
 *   - transition kinds include removed, edited and excluded.
 *   - judge_versions carry slug and semver, and human_labels carry the
 *     exact summary text that was scored.
 */
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  char,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgMaterializedView,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

// ---------------------------------------------------------------------------
// ARTIFACT PLANE — mirrored from git, never mutated
// ---------------------------------------------------------------------------

export const promptVersions = pgTable(
  'prompt_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    /** sha256 of the canonicalised behaviour (model, system, few_shot, output_schema). */
    contentHash: char('content_hash', { length: 64 }).notNull(),
    semver: text('semver'),
    /** The full prompt config. */
    body: jsonb('body').notNull(),
    gitSha: char('git_sha', { length: 40 }),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.slug, t.contentHash)],
);

export const datasetVersions = pgTable(
  'dataset_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** sha256 over every case_key:case hash, sorted. */
    contentHash: char('content_hash', { length: 64 }).notNull(),
    caseCount: integer('case_count').notNull(),
    gitSha: char('git_sha', { length: 40 }),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.name, t.contentHash)],
);

export const datasetCases = pgTable(
  'dataset_cases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    datasetVersionId: uuid('dataset_version_id')
      .notNull()
      .references(() => datasetVersions.id, { onDelete: 'cascade' }),
    /** Stable across versions: the join key for every cross-run comparison. */
    caseKey: text('case_key').notNull(),
    input: jsonb('input').notNull(),
    expected: jsonb('expected').notNull(),
    difficulty: text('difficulty').notNull(),
    tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
    notes: text('notes'),
    contentHash: char('content_hash', { length: 64 }).notNull(),
  },
  (t) => [
    unique().on(t.datasetVersionId, t.caseKey),
    index().on(t.caseKey),
    check('dataset_cases_difficulty_check', sql`${t.difficulty} in ('easy', 'medium', 'hard', 'ambiguous')`),
  ],
);

export const judgeVersions = pgTable('judge_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull(),
  semver: text('semver'),
  contentHash: char('content_hash', { length: 64 }).notNull().unique(),
  /** provider/model, a pinned snapshot. */
  model: text('model').notNull(),
  /** The full judge config: instructions, anchored rubric, violation labels. */
  rubric: jsonb('rubric').notNull(),
  params: jsonb('params').notNull().default(sql`'{}'::jsonb`),
  /** Agreement with human labels; set once `evalctl calibrate` has run. */
  kappa: real('kappa'),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------
// EXECUTION PLANE — append-only evidence
// ---------------------------------------------------------------------------

export const runStatus = pgEnum('run_status', ['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export const runTrigger = pgEnum('run_trigger', ['pull_request', 'push', 'manual', 'schedule', 'canary', 'replay']);

export const evalRuns = pgTable(
  'eval_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** sha256(prompt | dataset | model | judge | suite). */
    runKey: char('run_key', { length: 64 }).notNull(),
    attempt: smallint('attempt').notNull().default(1),
    trigger: runTrigger('trigger').notNull(),
    status: runStatus('status').notNull().default('queued'),
    promptVersionId: uuid('prompt_version_id')
      .notNull()
      .references(() => promptVersions.id),
    datasetVersionId: uuid('dataset_version_id')
      .notNull()
      .references(() => datasetVersions.id),
    judgeVersionId: uuid('judge_version_id').references(() => judgeVersions.id),
    /** Pinned model id, for querying. */
    model: text('model').notNull(),
    /** The full model block: provider, id, temperature, seed. */
    modelParams: jsonb('model_params').notNull().default(sql`'{}'::jsonb`),
    /** Hash of the scorer names and versions. */
    suiteVersion: text('suite_version').notNull(),
    /** Whether summary_relevance was allowed to gate in this run (calibrated judge). */
    judgeGating: boolean('judge_gating').notNull().default(false),
    judgeCalibration: text('judge_calibration'),
    /** Served from cache only, no network calls. */
    replay: boolean('replay').notNull().default(false),
    gitSha: char('git_sha', { length: 40 }),
    branch: text('branch'),
    prNumber: integer('pr_number'),
    actor: text('actor'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    costUsd: numeric('cost_usd', { precision: 10, scale: 4, mode: 'number' }).notNull().default(0),
    judgeCostUsd: numeric('judge_cost_usd', { precision: 10, scale: 4, mode: 'number' }).notNull().default(0),
    cacheHitRate: real('cache_hit_rate'),
    abortedOnCostCap: boolean('aborted_on_cost_cap').notNull().default(false),
    /** Cases a scorer could not score, with why: [{case_key, scorer, reason}]. */
    unavailable: jsonb('unavailable').notNull().default(sql`'[]'::jsonb`),
    error: text('error'),
  },
  (t) => [
    unique().on(t.runKey, t.attempt),
    index('eval_runs_branch_finished_idx').on(t.branch, t.finishedAt.desc()).where(sql`${t.status} = 'succeeded'`),
    index().on(t.prNumber),
    index().on(t.startedAt),
  ],
);

export const caseResults = pgTable(
  'case_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => evalRuns.id, { onDelete: 'cascade' }),
    caseKey: text('case_key').notNull(),
    /** Which version of the golden case this answer was to. */
    caseContentHash: char('case_content_hash', { length: 64 }),
    rawOutput: text('raw_output'),
    parsedOutput: jsonb('parsed_output'),
    parseOk: boolean('parse_ok').notNull().default(false),
    latencyMs: integer('latency_ms'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    costUsd: numeric('cost_usd', { precision: 10, scale: 6, mode: 'number' }).notNull().default(0),
    cacheHit: boolean('cache_hit').notNull().default(false),
    retries: smallint('retries').notNull().default(0),
    /** Non-null ⇒ EXCLUDED from comparison, not failed. */
    error: text('error'),
  },
  (t) => [unique().on(t.runId, t.caseKey), index().on(t.caseKey, t.runId)],
);

export const scores = pgTable(
  'scores',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    caseResultId: uuid('case_result_id')
      .notNull()
      .references(() => caseResults.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => evalRuns.id, { onDelete: 'cascade' }),
    caseKey: text('case_key').notNull(),
    scorer: text('scorer').notNull(),
    scorerVersion: text('scorer_version').notNull(),
    /** Every scorer normalises to 0..1. */
    value: real('value').notNull(),
    /** The scorer's own unit: the 1..5 rating, the ms. */
    rawValue: real('raw_value'),
    passed: boolean('passed').notNull(),
    gating: boolean('gating').notNull(),
    /** The judge's reasoning, shown in the diff report. */
    rationale: text('rationale'),
    judgeTokens: integer('judge_tokens'),
  },
  (t) => [
    unique().on(t.caseResultId, t.scorer),
    index().on(t.runId, t.scorer),
    index().on(t.caseKey, t.scorer, t.runId),
  ],
);

/** Content-addressed LLM cache: same request hash, same answer, no network. */
export const llmCache = pgTable('llm_cache', {
  requestHash: char('request_hash', { length: 64 }).primaryKey(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  /** The validated answer; null when the model's answer violated the schema. */
  response: jsonb('response'),
  rawOutput: text('raw_output').notNull().default(''),
  parseOk: boolean('parse_ok').notNull().default(true),
  promptTokens: integer('prompt_tokens'),
  completionTokens: integer('completion_tokens'),
  hits: integer('hits').notNull().default(0),
  createdAt: createdAt(),
});

/** The judge's ground truth: a human's score for one exact summary text. */
export const humanLabels = pgTable(
  'human_labels',
  {
    caseKey: text('case_key').notNull(),
    scorer: text('scorer').notNull(),
    labeler: text('labeler').notNull(),
    candidateSummary: text('candidate_summary').notNull(),
    humanValue: real('human_value').notNull(),
    labeledAt: timestamp('labeled_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.caseKey, t.scorer, t.labeler, t.candidateSummary] })],
);

// ---------------------------------------------------------------------------
// DECISION PLANE — derived, disposable, recomputable
// ---------------------------------------------------------------------------

export const verdict = pgEnum('verdict', ['pass', 'warn', 'fail']);
export const transition = pgEnum('transition', [
  'regression',
  'improvement',
  'stable_pass',
  'stable_fail',
  'added',
  'removed',
  'edited',
  'excluded',
]);

/** Explicit, promotable pointers: 'main', 'release'. */
export const baselines = pgTable('baselines', {
  name: text('name').primaryKey(),
  runId: uuid('run_id')
    .notNull()
    .references(() => evalRuns.id),
  promotedAt: timestamp('promoted_at', { withTimezone: true }).notNull().defaultNow(),
  promotedBy: text('promoted_by').notNull(),
});

export const comparisons = pgTable(
  'comparisons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => evalRuns.id, { onDelete: 'cascade' }),
    baselineRunId: uuid('baseline_run_id').references(() => evalRuns.id),
    /** decided | infra_failed */
    status: text('status').notNull(),
    /** null when status is infra_failed: no quality verdict at all. */
    verdict: verdict('verdict'),
    /** exact | degraded | none */
    confidence: text('confidence').notNull(),
    /** How the baseline was chosen, in words. */
    baselineHow: text('baseline_how'),
    comparableCases: integer('comparable_cases').notNull(),
    /** The sentence that goes into Slack. */
    reason: text('reason').notNull(),
    /** Per scorer: delta, CI, p, test used. */
    stats: jsonb('stats').notNull(),
    findings: jsonb('findings').notNull(),
    counts: jsonb('counts').notNull(),
    /** What differed BESIDES the prompt. */
    configDrift: jsonb('config_drift').notNull(),
    gateConfig: jsonb('gate_config').notNull(),
    gateConfigHash: char('gate_config_hash', { length: 64 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.runId, t.baselineRunId, t.gateConfigHash).nullsNotDistinct(), index().on(t.runId)],
);

export const caseTransitions = pgTable(
  'case_transitions',
  {
    comparisonId: uuid('comparison_id')
      .notNull()
      .references(() => comparisons.id, { onDelete: 'cascade' }),
    caseKey: text('case_key').notNull(),
    scorer: text('scorer').notNull(),
    kind: transition('kind').notNull(),
    beforeValue: real('before_value'),
    afterValue: real('after_value'),
  },
  (t) => [primaryKey({ columns: [t.comparisonId, t.caseKey, t.scorer] }), index().on(t.comparisonId, t.kind)],
);

export const alerts = pgTable(
  'alerts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    comparisonId: uuid('comparison_id').references(() => comparisons.id, { onDelete: 'cascade' }),
    /** 'slack' | 'github_pr' */
    channel: text('channel').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    /** 'sent' | 'failed' | 'suppressed' */
    status: text('status').notNull(),
    payload: jsonb('payload').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
  },
  (t) => [unique().on(t.channel, t.dedupeKey)],
);

// ---------------------------------------------------------------------------
// TREND SURFACE — one view the dashboard, the report sparkline and the drift
// monitor all read, so they can never disagree (plan §5).
// ---------------------------------------------------------------------------

export const runScorecards = pgMaterializedView('run_scorecards', {
  runId: uuid('run_id').notNull(),
  branch: text('branch'),
  trigger: runTrigger('trigger').notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  promptSemver: text('prompt_semver'),
  scorer: text('scorer').notNull(),
  meanValue: real('mean_value').notNull(),
  passRate: real('pass_rate').notNull(),
  n: integer('n').notNull(),
}).as(sql`
  select r.id as run_id, r.branch, r.trigger, r.finished_at,
         pv.semver as prompt_semver, s.scorer,
         avg(s.value)::real as mean_value,
         avg(case when s.passed then 1 else 0 end)::real as pass_rate,
         count(*)::int as n
  from eval_runs r
  join scores s on s.run_id = r.id
  join prompt_versions pv on pv.id = r.prompt_version_id
  where r.status = 'succeeded'
  group by 1, 2, 3, 4, 5, 6
`);
