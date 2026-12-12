/**
 * gate.config.yaml's shape. The thresholds live in config, read only by the
 * decision plane, so retuning them never needs a new model call (plan §1).
 */
import { z } from 'zod';

export const GateConfigSchema = z.object({
  /** A gating scorer dropping by at least this much (percentage points) is a warning... */
  warn_drop_pp: z.number().positive().default(3),
  /** ...and by at least this much, a failure, whatever the p-value. */
  fail_drop_pp: z.number().positive().default(8),
  /** A drop between the two bands fails instead of warning if McNemar's p is below this. */
  alpha: z.number().gt(0).lt(1).default(0.05),
  /** More excluded (errored) cases than this fraction means an infrastructure failure, not a verdict. */
  max_excluded_fraction: z.number().min(0).max(1).default(0.1),
  /** Scorers that must pass on every case. Any failure is a fail, statistics aside. */
  require_perfect: z.array(z.string()).default(['schema_valid']),
  /** Cases carrying this tag may never regress on a gating scorer. */
  must_pass_tag: z.string().default('must-pass'),
  /** Seed for the bootstrap, so a re-decided comparison gives identical intervals. */
  bootstrap_seed: z.number().int().default(7),
}).refine((c) => c.fail_drop_pp > c.warn_drop_pp, {
  message: 'fail_drop_pp must be larger than warn_drop_pp',
});
export type GateConfig = z.infer<typeof GateConfigSchema>;
