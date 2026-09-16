/**
 * Loads a versioned prompt YAML file and computes its content hash.
 *
 * The hash deliberately excludes `semver`: semver is a human label for
 * changelog/Slack messages, not behavior. Two files with different semvers
 * but byte-identical system/model/few_shot content hash the same — which is
 * exactly what you want when someone bumps the version number as a no-op
 * release marker.
 */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { PromptConfigSchema, type PromptConfig } from './schemas.js';
import { contentHash } from './hash.js';

export interface LoadedPrompt {
  config: PromptConfig;
  /** Hash of the behavior-affecting fields only (model, system, few_shot, output_schema). */
  contentHash: string;
  filePath: string;
}

export function loadPromptFile(filePath: string): LoadedPrompt {
  const raw = readFileSync(filePath, 'utf8');

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (cause) {
    throw new Error(`failed to parse ${filePath} as YAML`, { cause });
  }

  const result = PromptConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${filePath} does not match the PromptConfig schema:\n${result.error.issues
        .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
        .join('\n')}`,
    );
  }
  const config = result.data;

  const behavioral = {
    slug: config.slug,
    model: config.model,
    output_schema: config.output_schema,
    system: config.system,
    few_shot: config.few_shot,
  };

  return { config, contentHash: contentHash(behavioral), filePath };
}
