/**
 * Rough per-token USD pricing, keyed by pinned model snapshot id (plan §9).
 *
 * These numbers WILL go stale — check the provider's current pricing page
 * before trusting a figure for a real budget decision. They exist so the
 * runner can enforce a --max-cost safety cap and print a "roughly how much
 * did that cost" number, not to be an exact invoice.
 */
export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

const PRICING: Record<string, ModelPricing> = {
  'gpt-4o-mini-2024-07-18': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gpt-4o-2024-08-06': { inputPerMillion: 2.5, outputPerMillion: 10 },
};

export function estimateCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const pricing = PRICING[model];
  // Unknown model: don't guess a number and pass it off as real — 0 makes
  // the gap visible instead of quietly polluting a cost total.
  if (!pricing) return 0;
  return (
    (promptTokens / 1_000_000) * pricing.inputPerMillion +
    (completionTokens / 1_000_000) * pricing.outputPerMillion
  );
}
