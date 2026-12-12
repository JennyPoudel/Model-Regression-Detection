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
import { generateObject } from 'ai';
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
  promptTokens: number;
  completionTokens: number;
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
    const result = await generateObject({
      model: this.provider(args.model),
      schema: args.schema,
      schemaName: args.schemaName,
      instructions: args.system,
      messages: args.messages,
      temperature: args.temperature,
      seed: args.seed,
    });

    return {
      object: result.object,
      // The SDK marks these `| undefined` because some providers don't
      // report usage at all. We treat "unknown" as 0 rather than crash —
      // it just means cost accounting for that call is a rough estimate.
      promptTokens: result.usage.inputTokens ?? 0,
      completionTokens: result.usage.outputTokens ?? 0,
    };
  }
}
