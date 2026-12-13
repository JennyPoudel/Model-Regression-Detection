# regression-gate

CI/CD-style regression testing for an LLM feature: every prompt or dataset
change gets re-run against a hand-labeled golden set, diffed against the
last known-good baseline, and blocked from merging if the difference is a
real regression rather than noise.

This README documents what exists today. See [Architecture &
rationale](#architecture--rationale) below for the full system design.
The build follows a 12-day schedule; this repo is through **Day 4**, with
most of the Day 6–7 comparator pulled forward.

## Status

Built:

- **Day 1: contracts.** Zod schemas for the feature under test
  (`EmailInput` → `EmailTriage`), golden cases, prompt and judge configs;
  canonical content hashing; loaders that enforce the dataset invariants.
- **Days 2–3: runner.** `evalctl run` sends every golden case through the
  classifier via one gateway: content-addressed cache, retries with
  jittered backoff, a requests-per-minute limiter, a hard `--max-cost` cap,
  and `--replay` (cache only, no network).
- **Day 4: scorers and the judge.**
  - `schema_valid`, `category_exact` (deterministic, gating) and `latency`
    (operational, non-gating; p95 printed per run).
  - `summary_relevance`: an LLM judge (`judges/summary-relevance/v1.yaml`)
    that grades the summary against the reference on an anchored 1–5
    rubric. It never sees the category. It is a versioned artifact: its
    content hash goes into every run, and runs judged by different judge
    versions are never treated as an exact comparison.
  - The calibration gate: `evalctl calibrate`. A judge version gates merges
    only once its scores agree with a human's on at least 25 summaries
    (quadratic-weighted Cohen's κ ≥ 0.6). Until then its scores are
    reported as advisory.
  - 80 golden cases.
- **Days 6–7 (early): comparator.** `evalctl compare` / `evalctl gate`:
  baseline resolution, per-case transitions, McNemar exact, Wilson and
  paired-bootstrap intervals, the verdict matrix from `gate.config.yaml`.
  Runs on different dataset versions compare on the cases they share with
  unchanged content (each run records a hash per case); added, removed and
  edited cases are reported separately and never count as regressions, so
  growing the golden set doesn't reset the gate.

Not built yet: Postgres (runs are JSON files in `.runs/` until Day 5),
`evalctl rescore` for judge changes, the HTML report, Slack, CI wiring and
drift detection.

## Setup

```bash
pnpm install
cp .env.example .env      # add GOOGLE_GENERATIVE_AI_API_KEY (free tier works)
pnpm typecheck
pnpm test                 # vitest, no network, no key
pnpm hash                 # stable prompt + dataset hashes
pnpm evalctl run --rpm 10 # classify + judge every case; writes .runs/<id>.json
pnpm evalctl compare      # diff the latest run against its baseline
```

Requires Node 20.11+ and pnpm. Tests never touch the network.

## Calibrating the judge

The judge is a measuring instrument, so before it can block a merge you
check it against your own judgement:

```bash
pnpm evalctl calibrate --label     # score each summary 1–5 yourself, against the reference
pnpm evalctl calibrate --rpm 10    # the judge scores the same summaries; κ is computed
```

`calibration/human_labels.json` holds the summaries and your scores; it
already contains 25 items (18 real model summaries and 7 deliberately weak
ones, so the slice covers the whole scale). The result goes to
`calibration/results/<judge>@<hash>.json`. Commit both: CI reads them to
decide whether `summary_relevance` is gating. Editing a label, or any change
to the judge file, makes the old κ stop counting until you rerun
`calibrate`.

## Repo layout

```
prompts/email-classifier/   versioned prompt YAML — one file per version, git is truth
judges/summary-relevance/   versioned judge YAML: model, instructions, anchored 1–5 rubric
datasets/support-emails/    golden dataset — one JSON file per case
  cases/*.json                 the 80 hand-labeled cases
  manifest.json                name, case_count, description
  retired.json                 tombstoned case_keys — a key is retired or live, never both
calibration/                human scores for the judge, and each judge version's κ
gate.config.yaml            gate thresholds, read only by packages/compare
packages/core/              Zod contracts, canonical hashing, prompt/dataset/judge/calibration loaders
packages/runner/            classifier, judge, gateway, cache, rate limit, concurrency
packages/scorers/           scorer interface, deterministic + latency + judge scorers, kappa
packages/compare/           pure decision plane: transitions, statistics, verdict
apps/cli/                   evalctl: hash, run, calibrate, compare, gate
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
