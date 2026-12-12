# email-classifier prompt changelog

## 1.1.0 — 2026-12-12
Model moved from OpenAI gpt-4o-mini-2024-07-18 to Google
gemini-3.5-flash-lite (free tier). System prompt and few-shot examples are
unchanged. The model is part of the prompt's hash, so this is a new prompt
version: no run from 1.0.0 is a valid baseline for it. Nothing ran
successfully on 1.0.0, so no baseline is lost.

## 1.0.0 — 2026-09-16
Initial version. System prompt defines the four categories, resolves
category-boundary cases by the customer's underlying request rather than
keyword matching, and instructs a factual, non-tone-mirrored one-sentence
summary. Two few-shot examples: one billing, one technical.
