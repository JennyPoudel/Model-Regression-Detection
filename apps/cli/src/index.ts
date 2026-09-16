#!/usr/bin/env tsx
/**
 * evalctl — the CLI surface for the regression gate (plan §12).
 * Day 1 implements `hash` only; the rest are named here as stubs so the
 * shape of the tool is visible from day one, even though the commands
 * don't exist yet.
 */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadDataset, loadPromptFile, shortHash } from '@regression-gate/core';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PROMPT_FILE = resolve(REPO_ROOT, 'prompts/email-classifier/v1.yaml');
const DATASET_DIR = resolve(REPO_ROOT, 'datasets/support-emails');

function cmdHash(): void {
  const prompt = loadPromptFile(PROMPT_FILE);
  const dataset = loadDataset(DATASET_DIR);

  console.log(
    `prompt   ${prompt.config.slug}@${prompt.config.semver}  sha256:${shortHash(prompt.contentHash)}  (${prompt.contentHash})`,
  );
  console.log(
    `dataset  ${dataset.manifest.name}  cases=${dataset.cases.length}  sha256:${shortHash(dataset.datasetHash)}  (${dataset.datasetHash})`,
  );

  const byDifficulty = new Map<string, number>();
  for (const { case: c } of dataset.cases) {
    byDifficulty.set(c.difficulty, (byDifficulty.get(c.difficulty) ?? 0) + 1);
  }
  const breakdown = [...byDifficulty.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([difficulty, count]) => `${difficulty}=${count}`)
    .join(' ');
  console.log(`         difficulty breakdown: ${breakdown}`);
}

const IMPLEMENTED: Record<string, () => void> = {
  hash: cmdHash,
};

// Named per the full CLI surface in the architecture plan (§12) — each
// lands on the day its underlying subsystem is built.
const PLANNED = new Set([
  'run', // Day 2-3: runner + gateway + cache
  'compare', // Day 6-7: baseline resolution + comparator + verdict
  'gate', // Day 6-7: exit 1 on `fail`, reads gate.config.yaml
  'promote', // Day 9: move the baseline pointer
  'rescore', // Day 6-7: re-score a baseline's stored outputs under a new judge
  'drift', // Day 10: EWMA + Page-Hinkley over run_scorecards
  'calibrate', // Day 4: judge kappa vs. calibration/human_labels.json
  'comment', // Day 8: sticky PR comment
]);

function main(): void {
  const command = process.argv[2];

  if (command && PLANNED.has(command)) {
    console.log(`evalctl ${command}: not built yet — see the build schedule (Days 2-12).`);
    return;
  }

  const handler = command ? IMPLEMENTED[command] : undefined;
  if (!handler) {
    console.error(
      [
        'usage: evalctl <command>',
        '',
        `available now: ${Object.keys(IMPLEMENTED).join(', ')}`,
        `planned:       ${[...PLANNED].join(', ')}`,
      ].join('\n'),
    );
    process.exitCode = 1;
    return;
  }

  handler();
}

main();
