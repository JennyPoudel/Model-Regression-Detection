/**
 * The interface contract for the whole system (Phase 1 of the plan).
 * Everything downstream — the runner, the scorers, the comparator — consumes
 * these types. Change one of them and every stage that touches it fails to
 * typecheck, which is the point: the contract is enforced by the compiler,
 * not by convention.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// The feature under test: category + one-sentence summary.
// ---------------------------------------------------------------------------

export const CATEGORIES = ['billing', 'technical', 'account', 'general'] as const;
export const CategorySchema = z.enum(CATEGORIES);
export type Category = z.infer<typeof CategorySchema>;

export const EmailInputSchema = z.object({
  subject: z.string().min(1, 'subject must not be empty'),
  body: z.string().min(1, 'body must not be empty'),
});
export type EmailInput = z.infer<typeof EmailInputSchema>;

export const EmailTriageSchema = z.object({
  category: CategorySchema,
  summary: z
    .string()
    .min(1, 'summary must not be empty')
    .max(280, 'summary must be a single sentence, not a paragraph'),
});
export type EmailTriage = z.infer<typeof EmailTriageSchema>;

// ---------------------------------------------------------------------------
// Golden dataset case format (Phase 2). One JSON file per case in
// datasets/<name>/cases/ — see packages/core/src/dataset.ts for the loader.
// ---------------------------------------------------------------------------

export const DIFFICULTIES = ['easy', 'medium', 'hard', 'ambiguous'] as const;
export const DifficultySchema = z.enum(DIFFICULTIES);
export type Difficulty = z.infer<typeof DifficultySchema>;

export const CASE_SOURCES = ['handwritten', 'production_failure'] as const;
export const CaseSourceSchema = z.enum(CASE_SOURCES);
export type CaseSource = z.infer<typeof CaseSourceSchema>;

/**
 * case_key is the join key every cross-run comparison hinges on. It must
 * be a stable kebab-case slug, never an index — renumbering a case makes a
 * real regression silently read as "removed" + "added".
 */
const CaseKeySchema = z
  .string()
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    'case_key must be a lowercase kebab-case slug (e.g. "billing-duplicate-charge-001")',
  );

const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected an ISO date, e.g. "2026-09-16"');

export const DatasetCaseSchema = z.object({
  case_key: CaseKeySchema,
  input: EmailInputSchema,
  expected: EmailTriageSchema,
  difficulty: DifficultySchema,
  tags: z.array(z.string()).default([]),
  notes: z
    .string()
    .min(1, 'every case must say why it exists — this is what keeps the dataset auditable'),
  added_in: IsoDateSchema,
  source: CaseSourceSchema,
});
export type DatasetCase = z.infer<typeof DatasetCaseSchema>;

export const DatasetManifestSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  case_count: z.number().int().positive(),
  updated_at: IsoDateSchema,
});
export type DatasetManifest = z.infer<typeof DatasetManifestSchema>;

export const RetiredCaseKeysSchema = z.object({
  retired_case_keys: z.array(CaseKeySchema).default([]),
});
export type RetiredCaseKeys = z.infer<typeof RetiredCaseKeysSchema>;

// ---------------------------------------------------------------------------
// Prompt version format (Phase 1, step 2). One YAML file per version in
// prompts/<slug>/ — see packages/core/src/prompt.ts for the loader.
// ---------------------------------------------------------------------------

const SemverSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'semver must look like "1.0.0" — it is a human label, not the hash');

/**
 * Which API serves the model. Required, with no default: the provider is
 * part of the prompt's behaviour (and its hash), so it should be stated in
 * the YAML, not assumed by code.
 */
export const PROVIDERS = ['openai', 'google'] as const;
export const ProviderSchema = z.enum(PROVIDERS);
export type Provider = z.infer<typeof ProviderSchema>;

export const PromptModelSchema = z.object({
  provider: ProviderSchema,
  /** A pinned snapshot id, never a floating alias like "gpt-4o" — see plan §7. */
  id: z.string().min(1),
  temperature: z.number().min(0).max(2),
  seed: z.number().int().optional(),
});
export type PromptModel = z.infer<typeof PromptModelSchema>;

export const FewShotExampleSchema = z.object({
  input: EmailInputSchema,
  output: EmailTriageSchema,
});
export type FewShotExample = z.infer<typeof FewShotExampleSchema>;

/**
 * The only output_schema this repo currently knows how to run. Adding a
 * second feature under test means adding a literal here (and a matching
 * Zod schema) rather than accepting an arbitrary string — an unresolvable
 * output_schema should fail at load time, not three stages downstream.
 */
export const OutputSchemaNameSchema = z.literal('EmailTriage');

export const PromptConfigSchema = z.object({
  slug: z.string().min(1),
  semver: SemverSchema,
  model: PromptModelSchema,
  output_schema: OutputSchemaNameSchema,
  system: z.string().min(1),
  few_shot: z.array(FewShotExampleSchema).default([]),
});
export type PromptConfig = z.infer<typeof PromptConfigSchema>;

// ---------------------------------------------------------------------------
// The LLM judge (plan §7). A judge is a measuring instrument, so it is a
// versioned artifact exactly like a prompt: one YAML file per version in
// judges/<slug>/, hashed, and pinned to a model snapshot.
// ---------------------------------------------------------------------------

/** What the judge returns for one summary. Sent to the model as its output schema. */
export const JudgeScoreSchema = z.object({
  score: z.number().int().min(1).max(5),
  /** One or two sentences naming the specific difference from the reference. Shown in the diff report. */
  rationale: z.string().min(1),
  /** Short labels from the rubric's violation list; empty when there are none. */
  violations: z.array(z.string()),
});
export type JudgeScore = z.infer<typeof JudgeScoreSchema>;

/** A worked example for one point on the scale, all graded against the same reference. */
const RubricExampleSchema = z.object({
  candidate: z.string().min(1),
  why: z.string().min(1),
});

export const RubricAnchorSchema = z.object({
  score: z.number().int().min(1).max(5),
  label: z.string().min(1),
  /** One sentence: what a summary at this point is. */
  definition: z.string().min(1),
  example: RubricExampleSchema,
});
export type RubricAnchor = z.infer<typeof RubricAnchorSchema>;

/** The only judged scorer today. A new one gets its own literal, like OutputSchemaNameSchema. */
export const JudgedScorerNameSchema = z.literal('summary_relevance');

export const JudgeConfigSchema = z
  .object({
    slug: z.string().min(1),
    semver: SemverSchema,
    scorer: JudgedScorerNameSchema,
    model: PromptModelSchema,
    instructions: z.string().min(1),
    /** The email every rubric example is graded on, so the five anchors differ only in the candidate. */
    rubric_example_email: EmailInputSchema,
    rubric_example_reference: z.string().min(1),
    /** Exactly one anchor per point on the 1..5 scale. An unanchored scale produces noise (plan §7). */
    rubric: z.array(RubricAnchorSchema).length(5),
    /** The labels the judge may put in `violations`. */
    violations: z.array(z.string().regex(/^[a-z_]+$/)).min(1),
  })
  .refine(
    (judge) => [1, 2, 3, 4, 5].every((s) => judge.rubric.some((anchor) => anchor.score === s)),
    { message: 'rubric must anchor every score from 1 to 5 exactly once', path: ['rubric'] },
  );
export type JudgeConfig = z.infer<typeof JudgeConfigSchema>;

// ---------------------------------------------------------------------------
// Judge calibration (plan §7). A human scores a slice of summaries on the
// same 1..5 scale; a judge version is trusted to gate merges only once it
// agrees with those labels (quadratic-weighted Cohen's kappa >= 0.6).
// ---------------------------------------------------------------------------

export const CalibrationItemSchema = z.object({
  case_key: CaseKeySchema,
  /** The exact summary text the human scored. The judge scores the same text. */
  candidate_summary: z.string().min(1),
  /** Where the text came from: "run:<run id>" for a model output, "handwritten-contrast" for a deliberately weak one. */
  origin: z.string().min(1),
  /** The human's 1..5 score. null until labelled. */
  human_score: z.number().int().min(1).max(5).nullable(),
  note: z.string().optional(),
});
export type CalibrationItem = z.infer<typeof CalibrationItemSchema>;

export const CalibrationLabelsSchema = z
  .object({
    scorer: JudgedScorerNameSchema,
    /** Who scored the items. One labeller per file. */
    labeler: z.string().nullable(),
    items: z.array(CalibrationItemSchema).min(1),
  })
  .refine(
    (file) =>
      new Set(file.items.map((i) => `${i.case_key}\u0000${i.candidate_summary}`)).size === file.items.length,
    { message: 'each (case_key, candidate_summary) pair may appear only once', path: ['items'] },
  );
export type CalibrationLabels = z.infer<typeof CalibrationLabelsSchema>;
