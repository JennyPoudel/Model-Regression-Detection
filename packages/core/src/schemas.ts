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
