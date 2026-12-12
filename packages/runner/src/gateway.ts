/**
 * The LLM gateway (plan's execution-plane diagram, §1 / §9). This is the
 * one place in the system that decides whether a call needs to hit the
 * network at all. Everything above it — the classifier today, the judge on
 * Day 4 — asks the gateway for a typed answer and never touches a
 * ModelClient directly.
 *
 * Every call goes through four steps, in order:
 *
 *   1. CACHE LOOKUP. Hash the request. If we've made this exact call
 *      before, hand back the stored answer — no network, no cost, no
 *      retry logic even runs.
 *
 *   2. IN-FLIGHT COALESCING. The runner fires up to `concurrency` cases at
 *      once. If two of those cases render to the exact same request (rare,
 *      but it happens — e.g. two dataset cases with identical input), both
 *      can see a cache miss before either has finished writing. Without
 *      this step they'd both hit the network for the same answer. With it,
 *      the second one just waits for the first one's in-flight promise —
 *      one real call, no matter how many callers asked for it at once.
 *
 *   3. RETRY WITH BACKOFF. A genuine cache miss means we have to call the
 *      model. If the call fails with a "try again" kind of error (rate
 *      limited, the provider is briefly overloaded), we wait and try again
 *      — up to 3 times by default — instead of failing the whole case over
 *      one blip. Each wait is longer than the last, and randomized a bit
 *      ("jitter") so that if 8 requests all failed at once, they don't all
 *      retry at the exact same moment and cause a second pile-up.
 *
 *   4. COST ACCOUNTING. A successful call reports its token usage and
 *      estimated cost so the runner can enforce a hard per-run budget.
 */
import { contentHash, type Provider } from '@regression-gate/core';
import { zodSchema } from 'ai';
import type { z } from 'zod';
import type { Cache } from './cache.js';
import { SchemaViolationError, type ModelClient, type ModelMessage } from './model-client.js';
import { estimateCostUsd } from './pricing.js';

export type { ModelMessage } from './model-client.js';

export interface GatewayModelParams {
  temperature: number;
  seed?: number;
}

export interface GatewayCallRequest<TSchema extends z.ZodTypeAny> {
  provider: Provider;
  model: string;
  params: GatewayModelParams;
  system: string;
  messages: ModelMessage[];
  schema: TSchema;
  /** Shown to the model as the name of the thing it's filling in — helps it reason about the shape. */
  schemaName: string;
}

export interface GatewayCallResult<T> {
  /** The validated answer. null when parseOk is false or the call errored. */
  data: T | null;
  /** What the model produced, as text. null only when there was no answer at all (an error). */
  rawOutput: string | null;
  /**
   * false with no `error` means the model answered but violated the schema.
   * That's a scoreable quality failure, not an infrastructure error.
   */
  parseOk: boolean;
  cacheHit: boolean;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  retries: number;
  error?: string;
}

export interface GatewayOptions {
  cache: Cache;
  client: ModelClient;
  /** In replay mode, a cache miss is an error instead of a network call (plan §9) — used for fast, free, deterministic tests later on. */
  replay?: boolean;
  maxRetries?: number;
  /** Overridable so tests don't have to actually wait out a real backoff. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Shared across every call in one run so concurrent requests for the
   * same content hash coalesce into a single network call (step 2 above).
   * The runner creates one fresh map per run and passes it to every case —
   * pass your own, or omit it to disable coalescing entirely.
   */
  inFlight?: Map<string, Promise<GatewayCallResult<unknown>>>;
  /**
   * Awaited before every network attempt, retries included, and never on a
   * cache hit. Pass a createRateLimiter() to stay under a provider's
   * requests-per-minute cap.
   */
  beforeNetworkCall?: () => Promise<void>;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with FULL jitter: a random wait between 0 and 2^attempt * 500ms, capped at 20s. */
function backoffDelayMs(attempt: number): number {
  const capMs = 20_000;
  const baseMs = 500;
  const maxDelay = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.random() * maxDelay;
}

function isRetryable(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status =
    (error as { statusCode?: number }).statusCode ?? (error as { status?: number }).status;
  return typeof status === 'number' && RETRYABLE_STATUS.has(status);
}

export async function callModel<TSchema extends z.ZodTypeAny>(
  request: GatewayCallRequest<TSchema>,
  options: GatewayOptions,
): Promise<GatewayCallResult<z.infer<TSchema>>> {
  // The cache key covers everything that could change the answer: model,
  // its settings, the full prompt, the conversation, and the output schema
  // (plan §9). The schema is sent to the model as JSON Schema, so tightening
  // it, e.g. a shorter summary limit, is a different question and must not
  // get an old cached answer. The key deliberately does NOT include a
  // timestamp or a request id: those aren't part of "the question".
  const requestHash = contentHash({
    provider: request.provider,
    model: request.model,
    params: request.params,
    system: request.system,
    messages: request.messages,
    schemaName: request.schemaName,
    outputSchema: await zodSchema(request.schema).jsonSchema,
  });

  const cached = await options.cache.get(requestHash);
  if (cached) {
    const hit = {
      cacheHit: true,
      latencyMs: 0,
      promptTokens: cached.promptTokens,
      completionTokens: cached.completionTokens,
      costUsd: 0, // a cache hit costs nothing — that IS the point of the cache
      retries: 0,
    };
    if (!cached.parseOk) {
      return { ...hit, data: null, rawOutput: cached.rawOutput, parseOk: false };
    }
    // Re-validate instead of trusting a cast. The schema is in the key, so
    // a mismatch means a corrupt or hand-edited entry. Treat it as a miss
    // rather than pass bad data on as validated output.
    const parsed = request.schema.safeParse(cached.response);
    if (parsed.success) {
      return { ...hit, data: parsed.data, rawOutput: cached.rawOutput, parseOk: true };
    }
  }

  if (options.replay) {
    throw new Error(
      `replay mode: cache miss for request ${requestHash.slice(0, 12)} — ` +
        'no network calls are allowed in replay mode, and this exact call was never cached',
    );
  }

  // Someone else's call for this exact request is already in flight —
  // wait for their answer instead of starting a second, redundant one.
  const alreadyInFlight = options.inFlight?.get(requestHash);
  if (alreadyInFlight) {
    return alreadyInFlight as Promise<GatewayCallResult<z.infer<TSchema>>>;
  }

  const sleep = options.sleep ?? realSleep;
  const maxRetries = options.maxRetries ?? 3;
  const startedAt = Date.now();
  // Time spent queueing for a rate-limit slot is not the model's latency.
  // It's subtracted, so latency_ms means the same thing with or without --rpm.
  let queuedMs = 0;
  const elapsed = () => Date.now() - startedAt - queuedMs;

  const promise = (async (): Promise<GatewayCallResult<z.infer<TSchema>>> => {
    for (let attempt = 0; ; attempt++) {
      try {
        if (options.beforeNetworkCall) {
          const queuedAt = Date.now();
          await options.beforeNetworkCall();
          queuedMs += Date.now() - queuedAt;
        }
        const result = await options.client.generate({
          provider: request.provider,
          model: request.model,
          schema: request.schema,
          schemaName: request.schemaName,
          system: request.system,
          messages: request.messages,
          temperature: request.params.temperature,
          seed: request.params.seed,
        });

        const costUsd = estimateCostUsd(
          request.model,
          result.promptTokens,
          result.completionTokens,
        );

        await options.cache.set({
          requestHash,
          provider: request.provider,
          model: request.model,
          response: result.object,
          rawOutput: result.rawText,
          parseOk: true,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          createdAt: new Date().toISOString(),
          hits: 0,
        });

        return {
          data: result.object,
          rawOutput: result.rawText,
          parseOk: true,
          cacheHit: false,
          latencyMs: elapsed(),
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          costUsd,
          retries: attempt,
        };
      } catch (error) {
        // The model answered, but badly. That's a quality result: no retry
        // (a retry would hide flaky formatting), billed like any other call,
        // and cached so replay mode reproduces it.
        if (error instanceof SchemaViolationError) {
          await options.cache.set({
            requestHash,
            provider: request.provider,
            model: request.model,
            response: null,
            rawOutput: error.rawText,
            parseOk: false,
            promptTokens: error.promptTokens,
            completionTokens: error.completionTokens,
            createdAt: new Date().toISOString(),
            hits: 0,
          });
          return {
            data: null,
            rawOutput: error.rawText,
            parseOk: false,
            cacheHit: false,
            latencyMs: elapsed(),
            promptTokens: error.promptTokens,
            completionTokens: error.completionTokens,
            costUsd: estimateCostUsd(request.model, error.promptTokens, error.completionTokens),
            retries: attempt,
          };
        }

        if (attempt < maxRetries && isRetryable(error)) {
          await sleep(backoffDelayMs(attempt));
          continue;
        }

        return {
          data: null,
          rawOutput: null,
          parseOk: false,
          cacheHit: false,
          latencyMs: elapsed(),
          promptTokens: 0,
          completionTokens: 0,
          costUsd: 0,
          retries: attempt,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  })();

  // Register before awaiting, so a concurrent caller that checks
  // `inFlight` while this call is still running finds it (see step 2 in
  // the file header). Clean up once settled so the map doesn't grow
  // forever across a long run.
  if (options.inFlight) {
    options.inFlight.set(requestHash, promise as Promise<GatewayCallResult<unknown>>);
    void promise.finally(() => options.inFlight?.delete(requestHash));
  }

  return promise;
}
