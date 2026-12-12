/**
 * The architectural rule, as a test (plan §12): packages/compare must have no
 * dependency on the runner or scorers, and no network or filesystem access.
 * That's what keeps the decision plane pure, so thresholds can be retuned
 * and history re-decided without spending a cent of API budget.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const ALLOWED = [/^\.\.?\//, /^zod$/];
const FORBIDDEN_CALLS = [/\bfetch\s*\(/, /\bprocess\.env\b/, /\bDate\.now\s*\(/, /\bMath\.random\s*\(/];

describe('packages/compare stays pure', () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));

  it.each(files)('%s imports only relative modules and zod', (file) => {
    const source = readFileSync(join(SRC, file), 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]!);
    for (const spec of specifiers) {
      expect(ALLOWED.some((re) => re.test(spec)), `${file} imports "${spec}"`).toBe(true);
    }
  });

  it.each(files)('%s makes no network, environment, clock or unseeded-random calls', (file) => {
    const source = readFileSync(join(SRC, file), 'utf8');
    for (const re of FORBIDDEN_CALLS) {
      expect(re.test(source), `${file} matches ${re}`).toBe(false);
    }
  });
});
