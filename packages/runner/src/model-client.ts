/**
 * The one file in this package that actually talks to OpenAI.
 *
 * Everything else in `runner` — the gateway, the classifier, the test
 * runner — depends only on the small `ModelClient` interface below, not on
 * the `ai` package directly. That's what makes the gateway's cache and
 * retry logic testable without an API key: tests inject a fake client that
 * returns canned answers instead of calling the network (see
 * test/fakes.ts). If you ever swap OpenAI for Anthropic or Gemini, this is
 * the only file that changes.
 */
import { generateObject, NoObjectGeneratedError } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import type { z } from 'zod';

export interface ModelMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface GenerateArgs<TSchema extends z.ZodTypeAny> {
  model: string;
  schema: TSchema;
  schemaName: string;
  system: string;
  messages: ModelMessage[];
  temperature: number;
  seed?: number;
}

export interface GenerateResult<T> {
  object: T;
  /**
   * What the model produced, as text. Stored as case_results.raw_output so a
   * future judge can re-score it without a new generation call (plan
   * Decision 04).
   */
  rawText: string;
  promptTokens: number;
  completionTokens: number;
}

/**
 * The model answered, but its answer did not parse or did not match the
 * schema. This is a fact about the prompt's quality, not about the
 * provider's health. The gateway records it as a scoreable failure
 * (parse_ok = false) instead of an error. Errored cases are EXCLUDED from
 * comparison (plan §6), so treating this as an error would hide exactly
 * the regression the schema_valid scorer exists to catch.
 *
 * Every ModelClient must throw this, and only this, for that situation.
 */
export class SchemaViolationError extends Error {
  readonly rawText: string;
  readonly promptTokens: number;
  readonly completionTokens: number;

  constructor(args: { message: string; rawText: string; promptTokens: number; completionTokens: number }) {
    super(args.message);
    this.name = 'SchemaViolationError';
    this.rawText = args.rawText;
    this.promptTokens = args.promptTokens;
    this.completionTokens = args.completionTokens;
  }
}

export interface ModelClient {
  generate<TSchema extends z.ZodTypeAny>(
    args: GenerateArgs<TSchema>,
  ): Promise<GenerateResult<z.infer<TSchema>>>;
}

export class OpenAIModelClient implements ModelClient {
  private readonly provider: ReturnType<typeof createOpenAI>;

  constructor(apiKey: string | undefined) {
    this.provider = createOpenAI({ apiKey });
  }

  async generate<TSchema extends z.ZodTypeAny>(
    args: GenerateArgs<TSchema>,
  ): Promise<GenerateResult<z.infer<TSchema>>> {
    let result;
    try {
      result = await generateObject({
        model: this.provider(args.model),
        schema: args.schema,
        schemaName: args.schemaName,
        instructions: args.system,
        messages: args.messages,
        temperature: args.temperature,
        seed: args.seed,
      });
    } catch (error) {
      // The SDK throws NoObjectGeneratedError when the model replied but the
      // reply wasn't valid JSON or didn't match the schema. Network and HTTP
      // errors are different classes and fall through to the gateway's
      // retry logic unchanged.
      if (NoObjectGeneratedError.isInstance(error)) {
        throw new SchemaViolationError({
          message: error.message,
          rawText: error.text ?? '',
          promptTokens: error.usage?.inputTokens ?? 0,
          completionTokens: error.usage?.outputTokens ?? 0,
        });
      }
      throw error;
    }

    return {
      object: result.object,
      // generateObject doesn't expose the response text when parsing
      // succeeds. The validated object, serialised again, carries the same
      // content and is what a re-scoring judge needs.
      rawText: JSON.stringify(result.object),
      // The SDK marks these `| undefined` because some providers don't
      // report usage at all. We treat "unknown" as 0 rather than crash —
      // it just means cost accounting for that call is a rough estimate.
      promptTokens: result.usage.inputTokens ?? 0,
      completionTokens: result.usage.outputTokens ?? 0,
    };
  }
}
