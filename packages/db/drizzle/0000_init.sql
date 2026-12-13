CREATE TYPE "public"."run_status" AS ENUM('queued', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."run_trigger" AS ENUM('pull_request', 'push', 'manual', 'schedule', 'canary', 'replay');--> statement-breakpoint
CREATE TYPE "public"."transition" AS ENUM('regression', 'improvement', 'stable_pass', 'stable_fail', 'added', 'removed', 'edited', 'excluded');--> statement-breakpoint
CREATE TYPE "public"."verdict" AS ENUM('pass', 'warn', 'fail');--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"comparison_id" uuid,
	"channel" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"status" text NOT NULL,
	"payload" jsonb NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "alerts_channel_dedupe_key_unique" UNIQUE("channel","dedupe_key")
);
--> statement-breakpoint
CREATE TABLE "baselines" (
	"name" text PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"promoted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"promoted_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"case_key" text NOT NULL,
	"case_content_hash" char(64),
	"raw_output" text,
	"parsed_output" jsonb,
	"parse_ok" boolean DEFAULT false NOT NULL,
	"latency_ms" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cost_usd" numeric(10, 6) DEFAULT 0 NOT NULL,
	"cache_hit" boolean DEFAULT false NOT NULL,
	"retries" smallint DEFAULT 0 NOT NULL,
	"error" text,
	CONSTRAINT "case_results_run_id_case_key_unique" UNIQUE("run_id","case_key")
);
--> statement-breakpoint
CREATE TABLE "case_transitions" (
	"comparison_id" uuid NOT NULL,
	"case_key" text NOT NULL,
	"scorer" text NOT NULL,
	"kind" "transition" NOT NULL,
	"before_value" real,
	"after_value" real,
	CONSTRAINT "case_transitions_comparison_id_case_key_scorer_pk" PRIMARY KEY("comparison_id","case_key","scorer")
);
--> statement-breakpoint
CREATE TABLE "comparisons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"baseline_run_id" uuid,
	"status" text NOT NULL,
	"verdict" "verdict",
	"confidence" text NOT NULL,
	"baseline_how" text,
	"comparable_cases" integer NOT NULL,
	"reason" text NOT NULL,
	"stats" jsonb NOT NULL,
	"findings" jsonb NOT NULL,
	"counts" jsonb NOT NULL,
	"config_drift" jsonb NOT NULL,
	"gate_config" jsonb NOT NULL,
	"gate_config_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "comparisons_run_id_baseline_run_id_gate_config_hash_unique" UNIQUE NULLS NOT DISTINCT("run_id","baseline_run_id","gate_config_hash")
);
--> statement-breakpoint
CREATE TABLE "dataset_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dataset_version_id" uuid NOT NULL,
	"case_key" text NOT NULL,
	"input" jsonb NOT NULL,
	"expected" jsonb NOT NULL,
	"difficulty" text NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"notes" text,
	"content_hash" char(64) NOT NULL,
	CONSTRAINT "dataset_cases_dataset_version_id_case_key_unique" UNIQUE("dataset_version_id","case_key"),
	CONSTRAINT "dataset_cases_difficulty_check" CHECK ("dataset_cases"."difficulty" in ('easy', 'medium', 'hard', 'ambiguous'))
);
--> statement-breakpoint
CREATE TABLE "dataset_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"content_hash" char(64) NOT NULL,
	"case_count" integer NOT NULL,
	"git_sha" char(40),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dataset_versions_name_content_hash_unique" UNIQUE("name","content_hash")
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_key" char(64) NOT NULL,
	"attempt" smallint DEFAULT 1 NOT NULL,
	"trigger" "run_trigger" NOT NULL,
	"status" "run_status" DEFAULT 'queued' NOT NULL,
	"prompt_version_id" uuid NOT NULL,
	"dataset_version_id" uuid NOT NULL,
	"judge_version_id" uuid,
	"model" text NOT NULL,
	"model_params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"suite_version" text NOT NULL,
	"judge_gating" boolean DEFAULT false NOT NULL,
	"judge_calibration" text,
	"replay" boolean DEFAULT false NOT NULL,
	"git_sha" char(40),
	"branch" text,
	"pr_number" integer,
	"actor" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"cost_usd" numeric(10, 4) DEFAULT 0 NOT NULL,
	"judge_cost_usd" numeric(10, 4) DEFAULT 0 NOT NULL,
	"cache_hit_rate" real,
	"aborted_on_cost_cap" boolean DEFAULT false NOT NULL,
	"unavailable" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	CONSTRAINT "eval_runs_run_key_attempt_unique" UNIQUE("run_key","attempt")
);
--> statement-breakpoint
CREATE TABLE "human_labels" (
	"case_key" text NOT NULL,
	"scorer" text NOT NULL,
	"labeler" text NOT NULL,
	"candidate_summary" text NOT NULL,
	"human_value" real NOT NULL,
	"labeled_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "human_labels_case_key_scorer_labeler_candidate_summary_pk" PRIMARY KEY("case_key","scorer","labeler","candidate_summary")
);
--> statement-breakpoint
CREATE TABLE "judge_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"semver" text,
	"content_hash" char(64) NOT NULL,
	"model" text NOT NULL,
	"rubric" jsonb NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"kappa" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "judge_versions_content_hash_unique" UNIQUE("content_hash")
);
--> statement-breakpoint
CREATE TABLE "llm_cache" (
	"request_hash" char(64) PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"response" jsonb,
	"raw_output" text DEFAULT '' NOT NULL,
	"parse_ok" boolean DEFAULT true NOT NULL,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"hits" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prompt_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"content_hash" char(64) NOT NULL,
	"semver" text,
	"body" jsonb NOT NULL,
	"git_sha" char(40),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompt_versions_slug_content_hash_unique" UNIQUE("slug","content_hash")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"case_result_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"case_key" text NOT NULL,
	"scorer" text NOT NULL,
	"scorer_version" text NOT NULL,
	"value" real NOT NULL,
	"raw_value" real,
	"passed" boolean NOT NULL,
	"gating" boolean NOT NULL,
	"rationale" text,
	"judge_tokens" integer,
	CONSTRAINT "scores_case_result_id_scorer_unique" UNIQUE("case_result_id","scorer")
);
--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_comparison_id_comparisons_id_fk" FOREIGN KEY ("comparison_id") REFERENCES "public"."comparisons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "baselines" ADD CONSTRAINT "baselines_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_results" ADD CONSTRAINT "case_results_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_transitions" ADD CONSTRAINT "case_transitions_comparison_id_comparisons_id_fk" FOREIGN KEY ("comparison_id") REFERENCES "public"."comparisons"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comparisons" ADD CONSTRAINT "comparisons_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comparisons" ADD CONSTRAINT "comparisons_baseline_run_id_eval_runs_id_fk" FOREIGN KEY ("baseline_run_id") REFERENCES "public"."eval_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataset_cases" ADD CONSTRAINT "dataset_cases_dataset_version_id_dataset_versions_id_fk" FOREIGN KEY ("dataset_version_id") REFERENCES "public"."dataset_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_prompt_version_id_prompt_versions_id_fk" FOREIGN KEY ("prompt_version_id") REFERENCES "public"."prompt_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_dataset_version_id_dataset_versions_id_fk" FOREIGN KEY ("dataset_version_id") REFERENCES "public"."dataset_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_judge_version_id_judge_versions_id_fk" FOREIGN KEY ("judge_version_id") REFERENCES "public"."judge_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_case_result_id_case_results_id_fk" FOREIGN KEY ("case_result_id") REFERENCES "public"."case_results"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_run_id_eval_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."eval_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "case_results_case_key_run_id_index" ON "case_results" USING btree ("case_key","run_id");--> statement-breakpoint
CREATE INDEX "case_transitions_comparison_id_kind_index" ON "case_transitions" USING btree ("comparison_id","kind");--> statement-breakpoint
CREATE INDEX "comparisons_run_id_index" ON "comparisons" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "dataset_cases_case_key_index" ON "dataset_cases" USING btree ("case_key");--> statement-breakpoint
CREATE INDEX "eval_runs_branch_finished_idx" ON "eval_runs" USING btree ("branch","finished_at" DESC NULLS LAST) WHERE "eval_runs"."status" = 'succeeded';--> statement-breakpoint
CREATE INDEX "eval_runs_pr_number_index" ON "eval_runs" USING btree ("pr_number");--> statement-breakpoint
CREATE INDEX "eval_runs_started_at_index" ON "eval_runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "scores_run_id_scorer_index" ON "scores" USING btree ("run_id","scorer");--> statement-breakpoint
CREATE INDEX "scores_case_key_scorer_run_id_index" ON "scores" USING btree ("case_key","scorer","run_id");--> statement-breakpoint
CREATE MATERIALIZED VIEW "public"."run_scorecards" AS (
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
);