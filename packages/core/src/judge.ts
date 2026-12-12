/**
 * Loads a versioned judge YAML file and computes its content hash (plan §7).
 *
 * The judge is a measuring instrument. If its model, instructions or rubric
 * change, every score it produced before is on a different scale, so the
 * hash covers all of them. Like a prompt, `semver` is a human label and is
 * left out of the hash.
 */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { JudgeConfigSchema, type JudgeConfig } from './schemas.js';
import { contentHash } from './hash.js';

export interface LoadedJudge {
  config: JudgeConfig;
  /** Hash of everything that changes how the judge scores. This is judge_version. */
  contentHash: string;
  filePath: string;
}

export function loadJudgeFile(filePath: string): LoadedJudge {
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(filePath, 'utf8'));
  } catch (cause) {
    throw new Error(`failed to parse ${filePath} as YAML`, { cause });
  }

  const result = JudgeConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${filePath} does not match the JudgeConfig schema:\n${result.error.issues
        .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
        .join('\n')}`,
    );
  }
  const config = result.data;
  const { semver: _label, ...behavioral } = config;
  return { config, contentHash: contentHash(behavioral), filePath };
}
