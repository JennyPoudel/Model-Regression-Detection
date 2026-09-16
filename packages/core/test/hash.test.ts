import { describe, expect, it } from 'vitest';
import { canonicalize, contentHash } from '../src/hash.js';

describe('canonicalize', () => {
  it('is stable across key order', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe(canonicalize({ a: 2, b: 1 }));
  });

  it('sorts keys at every nesting level', () => {
    const a = canonicalize({ z: { y: 1, x: 2 }, a: 1 });
    const b = canonicalize({ a: 1, z: { x: 2, y: 1 } });
    expect(a).toBe(b);
  });

  it('preserves array order, because array order is semantic', () => {
    const a = canonicalize({ items: [1, 2, 3] });
    const b = canonicalize({ items: [3, 2, 1] });
    expect(a).not.toBe(b);
  });
});

describe('contentHash', () => {
  it('is deterministic for the same value', () => {
    const value = { system: 'be helpful', model: { id: 'gpt-4o-mini', temperature: 0 } };
    expect(contentHash(value)).toBe(contentHash(value));
  });

  it('is unaffected by key order', () => {
    const a = { system: 'be helpful', model: { temperature: 0, id: 'gpt-4o-mini' } };
    const b = { model: { id: 'gpt-4o-mini', temperature: 0 }, system: 'be helpful' };
    expect(contentHash(a)).toBe(contentHash(b));
  });

  it('changes when a single word changes', () => {
    const a = contentHash({ system: 'Classify the email.' });
    const b = contentHash({ system: 'Classify the emails.' });
    expect(a).not.toBe(b);
  });

  it('produces a 64-character hex sha256 digest', () => {
    expect(contentHash({ x: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
