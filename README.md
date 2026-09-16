# regression-gate

CI/CD-style regression testing for an LLM feature: every prompt or dataset
change gets re-run against a hand-labeled golden set, diffed against the
last known-good baseline, and blocked from merging if the difference is a
real regression rather than noise.

This README documents what exists today. See [Architecture &
rationale](#architecture--rationale) below for the full system design —
most of it isn't built yet; this repo currently covers **Day 1** of a
12-day build schedule.

## Status: Day 1 — contracts + first 15 golden cases

What's here:

- **The interface contract** (`packages/core/src/schemas.ts`) — Zod schemas
  for the feature under test (`EmailInput` → `EmailTriage`), the golden
  dataset case format, and the versioned prompt config format. Everything
  downstream in the plan consumes these types.
- **Canonical content hashing** (`packages/core/src/hash.ts`) — deep
  key-sorted JSON canonicalization + sha256. Reformatting a YAML/JSON file
  never changes its hash; changing a single word always does.
- **Loaders** (`packages/core/src/{prompt,dataset}.ts`) — load and validate
  a prompt version or a dataset directory, enforcing the invariants the rest
  of the system depends on (unique `case_key`s, no key both live and
  retired, manifest count matches files on disk).
- **`prompts/email-classifier/v1.yaml`** — the first prompt version: system
  prompt, pinned model snapshot, two few-shot examples.
- **`datasets/support-emails/`** — 15 hand-written golden cases across all
  four categories (billing, technical, account, general) and every
  difficulty tier, including the two edge cases the plan calls out by name:
  a sarcastic email that reads as positive sentiment, and a mixed
  Spanish/English account-closure request.
- **`evalctl hash`** — loads the prompt and dataset, prints their content
  hashes. Run it twice; the hashes don't move.
- 28 passing tests (`pnpm test`): hash determinism, schema rejection, and
  the dataset invariants (duplicate keys, retired/live collisions, manifest
  drift) against both real fixtures and the actual Day 1 dataset.

What's *not* here yet: the runner, the scorers, the judge, the comparator,
Postgres, CI wiring, alerting, drift detection. Those land on the days
named in the build schedule below.

## Setup

```bash
pnpm install
pnpm typecheck   # tsc --noEmit across every workspace package
pnpm test        # vitest — 28 tests
pnpm hash        # evalctl hash — prints stable prompt + dataset hashes
```

Requires Node 20.11+ and pnpm. No API key, no database, no network calls —
Day 1 is pure contracts and file loading.

## Repo layout

```
prompts/email-classifier/   versioned prompt YAML — one file per version, git is truth
datasets/support-emails/    golden dataset — one JSON file per case
  cases/*.json                 the 15 (soon 80) hand-labeled cases
  manifest.json                name, case_count, description
  retired.json                 tombstoned case_keys — a key is retired or live, never both
packages/core/               Zod contracts, canonical hashing, prompt/dataset loaders
apps/cli/                    evalctl — the CLI surface (only `hash` is implemented so far)
```

## Adding a golden case

1. Add one file to `datasets/support-emails/cases/<case_key>.json` following
   the shape of an existing case. `case_key` is a permanent, stable slug —
   it's the join key every future cross-run comparison hinges on, so never
   reuse or renumber one. If a case is no longer wanted, move its key to
   `retired.json` instead of deleting the file's key silently.
2. Bump `case_count` in `manifest.json`. `evalctl hash` (and the dataset
   loader) will refuse to load the set if the count doesn't match reality —
   that's deliberate, so a forgotten manifest bump fails loudly in CI
   instead of drifting unnoticed.
3. Fill in `notes`: one sentence on *why this case exists*. This is what
   keeps the dataset auditable as it grows past the point any one person
   remembers every case by heart.
4. Run `pnpm hash` and confirm the dataset hash changed. Send it as a normal
   pull request — a golden case is code, and changing "what counts as
   correct" should go through review like anything else.

## Why TypeScript, why Neon, why this shape

Covered in depth in the architecture plan (linked below); the short version
lives in `packages/core/src/*.ts` as doc comments next to the code they
justify — read `hash.ts` and `dataset.ts` first, they carry most of the
"why," not just the "what."

## Architecture & rationale

The full plan — database schema, the comparison engine and its statistics,
judge versioning, drift detection, CI/CD wiring, alternatives considered —
is written up separately:
<https://claude.ai/artifact/Bqv9j7Bi1HJVkQC5EPtiak> (private; ask the repo
owner for access). Sections most relevant to what's built so far: §4
(source of truth), §5 (database design — not yet implemented), §12 (repo
layout), §14 (build schedule).
