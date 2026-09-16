/**
 * Canonical content hashing (plan §4 / §5). A prompt or dataset case is
 * "the same" if its behavior-affecting content is the same, regardless of
 * key order or incidental formatting — so hashing goes through a canonical
 * JSON form first, never straight over the raw file text.
 */
import { createHash } from 'node:crypto';

/**
 * Deep-sorts object keys so that `{a,b}` and `{b,a}` canonicalize identically.
 * Array order is left untouched because array order is semantic (e.g. a
 * few-shot example list means something different reordered).
 */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const input = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      sorted[key] = sortKeysDeep(input[key]);
    }
    return sorted;
  }
  return value;
}

/** A stable JSON string: same content in, same string out, every time. */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** sha256 of the canonical form. This is the id that goes in the database. */
export function contentHash(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/** First 12 hex chars, for human-readable logs and Slack messages. */
export function shortHash(hash: string): string {
  return hash.slice(0, 12);
}
