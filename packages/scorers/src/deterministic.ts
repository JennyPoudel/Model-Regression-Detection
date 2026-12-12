/**
 * The two deterministic gating scorers (plan §12). They need no model and
 * no network, which is why the comparator can be built and tested on them
 * before the LLM judge exists.
 */
import type { EmailTriage } from '@regression-gate/core';
import type { Scorer } from './scorer.js';

/**
 * Did the model return output that matches the EmailTriage schema?
 * Threshold 1.0, and the gate config also requires a 100% pass rate:
 * a model that returns unusable output 2% of the time is broken, whatever
 * the other 98% look like (plan §6).
 */
export const schemaValid: Scorer<EmailTriage> = {
  name: 'schema_valid',
  version: '1.0.0',
  kind: 'deterministic',
  gating: true,
  threshold: 1,
  async score({ meta }) {
    return { value: meta.parseOk ? 1 : 0 };
  },
};

/**
 * Exact category match against the hand-written label. A schema failure
 * scores 0 here too: no category was produced, so it can't be correct.
 */
export const categoryExact: Scorer<EmailTriage> = {
  name: 'category_exact',
  version: '1.0.0',
  kind: 'deterministic',
  gating: true,
  threshold: 1,
  async score({ output, expected }) {
    if (output === null) {
      return { value: 0, rationale: 'no valid output to compare' };
    }
    const match = output.category === expected.category;
    return {
      value: match ? 1 : 0,
      rationale: match ? undefined : `expected ${expected.category}, got ${output.category}`,
    };
  },
};

export const DETERMINISTIC_SCORERS: Scorer<EmailTriage>[] = [schemaValid, categoryExact];
