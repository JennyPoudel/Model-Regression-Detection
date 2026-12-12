import { describe, expect, it } from 'vitest';
import type { PromptConfig } from '@regression-gate/core';
import { buildMessages, classifyEmail, emailToText } from '../src/classifier.js';
import { InMemoryCache } from '../src/cache.js';
import { FakeModelClient, instantSleep } from './fakes.js';

const PROMPT: PromptConfig = {
  slug: 'email-classifier',
  semver: '1.0.0',
  model: { provider: 'openai', id: 'gpt-4o-mini-2024-07-18', temperature: 0, seed: 7 },
  output_schema: 'EmailTriage',
  system: 'classify the email',
  few_shot: [
    {
      input: { subject: 'Double charged', body: 'billed twice' },
      output: { category: 'billing', summary: 'billed twice, wants a refund' },
    },
  ],
};

describe('emailToText', () => {
  it('formats subject and body on separate lines', () => {
    expect(emailToText({ subject: 'Hi', body: 'help me' })).toBe('Subject: Hi\n\nhelp me');
  });
});

describe('buildMessages', () => {
  it('turns each few-shot example into a user/assistant pair, then appends the real input', () => {
    const messages = buildMessages(PROMPT, { subject: 'App broken', body: 'wont open' });

    expect(messages).toHaveLength(3); // 1 few-shot example (2 messages) + 1 real input
    expect(messages[0]).toEqual({ role: 'user', content: 'Subject: Double charged\n\nbilled twice' });
    expect(messages[1]).toEqual({
      role: 'assistant',
      content: JSON.stringify({ category: 'billing', summary: 'billed twice, wants a refund' }),
    });
    expect(messages[2]).toEqual({ role: 'user', content: 'Subject: App broken\n\nwont open' });
  });

  it('with no few-shot examples, sends only the real input', () => {
    const promptNoShots: PromptConfig = { ...PROMPT, few_shot: [] };
    const messages = buildMessages(promptNoShots, { subject: 'x', body: 'y' });
    expect(messages).toHaveLength(1);
  });
});

describe('classifyEmail', () => {
  it('returns a typed EmailTriage from the gateway', async () => {
    const cache = new InMemoryCache();
    const client = new FakeModelClient(() => ({
      object: { category: 'account', summary: 'locked out, wants access restored' },
    }));

    const result = await classifyEmail(
      PROMPT,
      { subject: 'Locked out', body: 'cant log in' },
      { cache, client, sleep: instantSleep },
    );

    expect(result.data).toEqual({ category: 'account', summary: 'locked out, wants access restored' });
    expect(result.cacheHit).toBe(false);
  });
});
