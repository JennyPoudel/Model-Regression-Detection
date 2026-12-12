/**
 * A tiny, dependency-free .env loader. Reads KEY=VALUE lines from a file
 * and sets them on process.env — but ONLY if that key isn't already set,
 * so a real environment variable (like one GitHub Actions injects from a
 * secret) always wins over whatever is sitting in a local .env file.
 */
import { existsSync, readFileSync } from 'node:fs';

export function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;

  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const equalsIndex = trimmed.indexOf('=');
    if (equalsIndex === -1) continue;

    const key = trimmed.slice(0, equalsIndex).trim();
    let value = trimmed.slice(equalsIndex + 1).trim();
    // Strip a single layer of surrounding quotes, e.g. KEY="value with spaces"
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
