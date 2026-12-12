/**
 * A fake ModelClient for tests. Instead of calling OpenAI, it runs a
 * script you hand it: "on the Nth call, return this object" or "on the
 * Nth call, throw this error." That's what lets gateway.test.ts prove the
 * retry logic actually retries, and runner.test.ts prove the concurrency
 * limit actually limits — deterministically, in milliseconds, for $0.
 */
import type { z } from 'zod';
import {
  SchemaViolationError,
  type GenerateArgs,
  type GenerateResult,
  type ModelClient,
} from '../src/model-client.js';

export type FakeOutcome<T> =
  | { object: T; promptTokens?: number; completionTokens?: number }
  | { error: { message: string; statusCode?: number } }
  /** The model answered, but its answer doesn't match the schema. */
  | { schemaViolation: { rawText: string } };

export class FakeModelClient implements ModelClient {
  calls = 0;
  concurrentCalls = 0;
  maxConcurrentCalls = 0;
  /** Every request this client was sent, in order, so tests can check what a model was shown. */
  requests: GenerateArgs<z.ZodTypeAny>[] = [];

  constructor(private readonly script: (callIndex: number) => FakeOutcome<unknown>) {}

  async generate<TSchema extends z.ZodTypeAny>(
    args: GenerateArgs<TSchema>,
  ): Promise<GenerateResult<z.infer<TSchema>>> {
    this.requests.push(args);
    const index = this.calls++;
    this.concurrentCalls++;
    this.maxConcurrentCalls = Math.max(this.maxConcurrentCalls, this.concurrentCalls);

    try {
      // A tiny real delay so calls genuinely overlap in time — otherwise a
      // concurrency limit of 1 vs 8 would be indistinguishable in a test.
      await new Promise((resolve) => setTimeout(resolve, 5));

      const outcome = this.script(index);
      if ('error' in outcome) {
        const err = new Error(outcome.error.message) as Error & { statusCode?: number };
        err.statusCode = outcome.error.statusCode;
        throw err;
      }
      if ('schemaViolation' in outcome) {
        throw new SchemaViolationError({
          message: 'No object generated: response did not match schema.',
          rawText: outcome.schemaViolation.rawText,
          promptTokens: 100,
          completionTokens: 20,
        });
      }
      return {
        object: outcome.object as z.infer<TSchema>,
        rawText: JSON.stringify(outcome.object),
        promptTokens: outcome.promptTokens ?? 100,
        completionTokens: outcome.completionTokens ?? 20,
      };
    } finally {
      this.concurrentCalls--;
    }
  }
}

/** A no-op sleep for gateway tests — proves retry logic without waiting out real backoff delays. */
export async function instantSleep(_ms: number): Promise<void> {}
