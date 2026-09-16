/**
 * Loads a golden dataset directory: one JSON file per case, plus a manifest
 * and a retired-keys tombstone file (plan §4 / §12). Validates every case
 * against the Zod contract and enforces the invariants the rest of the
 * system depends on:
 *
 *   - every case_key is unique across the live case files
 *   - no case_key exists in both a live file and retired.json at once
 *     (a key is retired OR live, never both — that's how case_keys are
 *     guaranteed to never silently vanish or get reused)
 *   - manifest.case_count matches the number of case files actually found,
 *     so a forgotten manifest bump fails loudly instead of drifting
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  DatasetCaseSchema,
  DatasetManifestSchema,
  RetiredCaseKeysSchema,
  type DatasetCase,
  type DatasetManifest,
} from './schemas.js';
import { contentHash, sha256Hex } from './hash.js';

export interface LoadedDatasetCase {
  case: DatasetCase;
  /** Content hash of this single case (input + expected + difficulty + tags + notes). */
  contentHash: string;
  file: string;
}

export interface LoadedDataset {
  manifest: DatasetManifest;
  cases: LoadedDatasetCase[];
  retiredCaseKeys: string[];
  /** sha256 over every "case_key:contentHash" pair, sorted by case_key. */
  datasetHash: string;
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (cause) {
    throw new Error(`failed to parse ${filePath} as JSON`, { cause });
  }
}

export function loadDataset(dir: string): LoadedDataset {
  const manifest = DatasetManifestSchema.parse(readJson(join(dir, 'manifest.json')));
  const retired = RetiredCaseKeysSchema.parse(readJson(join(dir, 'retired.json')));
  const retiredSet = new Set(retired.retired_case_keys);

  const casesDir = join(dir, 'cases');
  const files = readdirSync(casesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  const seenKeys = new Set<string>();
  const cases: LoadedDatasetCase[] = files.map((file) => {
    const filePath = join(casesDir, file);
    const result = DatasetCaseSchema.safeParse(readJson(filePath));
    if (!result.success) {
      throw new Error(
        `${filePath} does not match the DatasetCase schema:\n${result.error.issues
          .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
          .join('\n')}`,
      );
    }
    const parsedCase = result.data;

    if (seenKeys.has(parsedCase.case_key)) {
      throw new Error(`duplicate case_key "${parsedCase.case_key}" (found again in ${file})`);
    }
    seenKeys.add(parsedCase.case_key);

    if (retiredSet.has(parsedCase.case_key)) {
      throw new Error(
        `case_key "${parsedCase.case_key}" is listed in retired.json but ${file} still uses it — ` +
          `a key is retired or live, never both`,
      );
    }

    return { case: parsedCase, contentHash: contentHash(parsedCase), file };
  });

  if (cases.length !== manifest.case_count) {
    throw new Error(
      `manifest.json says case_count=${manifest.case_count} but ${cases.length} case files were found in ${casesDir} — update the manifest`,
    );
  }

  const datasetHash = sha256Hex(
    [...cases]
      .sort((a, b) => a.case.case_key.localeCompare(b.case.case_key))
      .map((c) => `${c.case.case_key}:${c.contentHash}`)
      .join('\n'),
  );

  return { manifest, cases, retiredCaseKeys: retired.retired_case_keys, datasetHash };
}
