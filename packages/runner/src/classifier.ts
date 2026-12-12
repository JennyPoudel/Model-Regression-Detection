/**
 * The feature under test itself: "read one email, return a category and a
 * one-sentence summary" — Phase 1, step 1 of the original brief, wrapped
 * in a single function with the prompt as a configurable parameter, same
 * as asked, just in TypeScript instead of Python.
 *
 * Everything about HOW it decides lives in the PromptConfig (the YAML
 * file), not in this function. Swap in a different PromptConfig and the
 * classifier's behavior changes with zero code changes — which is exactly
 * what lets the eval pipeline test many prompt versions against the same
 * code path.
 */
import {
  EmailTriageSchema,
  type EmailInput,
  type EmailTriage,
  type PromptConfig,
} from '@regression-gate/core';
import { callModel, type GatewayCallResult, type GatewayOptions, type ModelMessage } from './gateway.js';

function emailToText(input: EmailInput): string {
  return `Subject: ${input.subject}\n\n${input.body}`;
}

/**
 * Turns a prompt's few-shot examples into worked-example messages — one
 * user turn (the example email) followed by one assistant turn (the
 * correct answer, as JSON) — so the model sees the pattern demonstrated
 * before it sees the real email it has to classify.
 */
export function buildMessages(prompt: PromptConfig, input: EmailInput): ModelMessage[] {
  const shotMessages: ModelMessage[] = prompt.few_shot.flatMap((shot) => [
    { role: 'user' as const, content: emailToText(shot.input) },
    { role: 'assistant' as const, content: JSON.stringify(shot.output) },
  ]);
  return [...shotMessages, { role: 'user' as const, content: emailToText(input) }];
}

export { emailToText };

export async function classifyEmail(
  prompt: PromptConfig,
  input: EmailInput,
  gatewayOptions: GatewayOptions,
): Promise<GatewayCallResult<EmailTriage>> {
  return callModel(
    {
      provider: prompt.model.provider,
      model: prompt.model.id,
      params: { temperature: prompt.model.temperature, seed: prompt.model.seed },
      system: prompt.system,
      messages: buildMessages(prompt, input),
      schema: EmailTriageSchema,
      schemaName: 'EmailTriage',
    },
    gatewayOptions,
  );
}
