import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadPromptFile } from '../src/prompt.js';

const PROMPT_FILE = fileURLToPath(
  new URL('../../../prompts/email-classifier/v1.yaml', import.meta.url),
);

describe('loadPromptFile (the real Day 1 prompt)', () => {
  it('parses and validates v1.yaml', () => {
    const prompt = loadPromptFile(PROMPT_FILE);
    expect(prompt.config.slug).toBe('email-classifier');
    expect(prompt.config.output_schema).toBe('EmailTriage');
    expect(prompt.config.model.temperature).toBe(0);
  });

  it('produces a stable content hash across repeated loads', () => {
    const first = loadPromptFile(PROMPT_FILE).contentHash;
    const second = loadPromptFile(PROMPT_FILE).contentHash;
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is unaffected by semver, since semver is a human label, not behavior', () => {
    const prompt = loadPromptFile(PROMPT_FILE);
    // The hash must be derived from model/system/few_shot/output_schema only.
    expect(prompt.contentHash).not.toContain(prompt.config.semver);
  });
});
