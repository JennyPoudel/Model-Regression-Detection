# summary-relevance judge changelog

A judge is a measuring instrument. Any change below other than `semver`
changes its content hash, which makes every baseline scored by the old
version incomparable (plan Decision 04) and voids its calibration until
`evalctl calibrate` is run again.

## 1.0.0 — 2026-12-12
First version. Grades the classifier's one-sentence summary against the
golden reference summary on an anchored 1–5 scale: each point has a
one-sentence definition and a worked example, all five graded against the
same example email so they differ only in quality. Absolute scoring against
the reference, never pairwise. The judge never sees the category label.
Runs on gemini-3.5-flash, temperature 0, seed 7: a larger model than the
classifier (gemini-3.5-flash-lite), though the same family, so some
self-preference is possible. Re-check that once calibration has run.
